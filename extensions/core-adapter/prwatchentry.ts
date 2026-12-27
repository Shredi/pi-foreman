// The persisted watch entry and its versioned readers.
import type { PrKey } from "./prhost.ts";
import type { CheckConclusion, WatchState } from "./prwatch.ts";

/** The windows of reported run and comment ids: 100 GitHub comments + 8 sources x 40, GitHub contexts + 8 sources x 50 checks, with room. */
export const MAX_IDS = 800;
export const CHECKS_MAX = 100;
export const SETTLED_CONCLUSIONS: readonly string[] = ["pass", "fail", "cancelled"];

export const PRWATCH_ENTRY = "pi-foreman-prwatch";

/** One persisted watch (record v2, a custom session entry). */
export interface WatchRecord {
  key: PrKey;
  cwd: string;
  startedAt: number;
  state: WatchState;
  /** pr_create armed this watch in this session (a PR opened as a draft under draft handling); absent: not owned (pr_watch, pr_follow). */
  owned?: boolean;
  /** pr_create opened this PR with `holdDraft`: the watch reports CI and comments but never changes the draft state and sets no ready label. Absent: not held. */
  holdDraft?: boolean;
  /** pr_create opened this PR in this session: the watch keeps the `## Reviews` line of the PR body current (prbody.ts), whether or not it handles the draft state. Absent: pr_watch, pr_follow. */
  opened?: boolean;
  /** The session opened this PR (pr_create) or watched it by an explicit number (pr_watch with `number`): the close reply may name its merge. Absent: a bare pr_watch (an older record with `opened` counts as own). */
  own?: boolean;
  /** The session opened this PR with pr_create (never reset, unlike `opened`); the close names the merged PR it opened, not one watched by number. Absent: not created here (an older record with `opened` counts as created). */
  created?: boolean;
  /** The (head, run id) pair of the review line last written into the body (by pr_create or by the watch); absent: none. */
  bodyMark?: { head: string; run: string };
}
export interface WatchEntry {
  v: 2;
  piSessionId: string;
  watches: WatchRecord[];
  /** The watched PRs this session saw merged (absent: none). */
  merged?: PrKey[];
  /** The subset of `merged` the session opened or watched by number (absent: none; an older entry counts as not own). */
  mergedOwn?: PrKey[];
  /** The subset of `mergedOwn` the session opened with pr_create (absent: none; an older entry has none). */
  mergedCreated?: PrKey[];
  /** PRs opened here, even if the watch ended. Absent: none apart from the legacy watch/merged facts. */
  createdPrs?: PrKey[];
}
export type WatchRestore = { status: "none" } | { status: "other_session" } | { status: "malformed" } | { status: "ok"; watches: WatchRecord[]; bad: number; merged?: PrKey[]; mergedOwn?: PrKey[]; mergedCreated?: PrKey[]; createdPrs?: PrKey[] };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((c) => typeof c === "string");

function parseKey(v: unknown): PrKey | null {
  const k = v as Record<string, unknown> | null;
  if (!k || typeof k !== "object" || typeof k.host !== "string" || typeof k.repo !== "string" || !finite(k.n) || !Number.isInteger(k.n) || k.n < 1) return null;
  return { host: k.host, repo: k.repo, n: k.n };
}

function parseState(v: unknown): WatchState | null {
  const s = v as Record<string, unknown> | null;
  if (!s || typeof s !== "object") return null;
  if (typeof s.head !== "string" || !strings(s.failedIds) || typeof s.ci !== "string" || !strings(s.commentIds) || typeof s.updatedAt !== "string") return null;
  if (s.mergeable !== "" && s.mergeable !== "mergeable" && s.mergeable !== "conflicting") return null;
  if (!finite(s.noCi) || typeof s.noCiHead !== "string" || typeof s.readyHead !== "string" || typeof s.last !== "string") return null;
  const ps = s.passSince as Record<string, unknown> | null | undefined;
  const passSince = ps && typeof ps === "object" && typeof ps.head === "string" && typeof ps.sig === "string" && finite(ps.at) ? { passSince: { head: ps.head, sig: ps.sig, at: ps.at } } : {};
  const review = { ...(typeof s.reviewedHead === "string" && s.reviewedHead ? { reviewedHead: s.reviewedHead } : {}), ...(typeof s.unreviewedHead === "string" && s.unreviewedHead ? { unreviewedHead: s.unreviewedHead } : {}) };
  const da = s.draftAsk as Record<string, unknown> | null | undefined;
  const draft = {
    ...(da && typeof da === "object" && typeof da.head === "string" && typeof da.draft === "boolean" && finite(da.okAt) ? { draftAsk: { head: da.head, draft: da.draft, okAt: da.okAt } } : {}),
    ...(typeof s.draftSeen === "boolean" ? { draftSeen: s.draftSeen } : {}),
  };
  const lb = s.label as Record<string, unknown> | null | undefined;
  const label = lb && typeof lb === "object" && typeof lb.name === "string" && lb.name && typeof lb.own === "boolean" && typeof lb.onHead === "string" && typeof lb.selfOff === "string" ? { label: { name: lb.name, own: lb.own, onHead: lb.onHead, selfOff: lb.selfOff } } : {};
  const overdue = { ...(typeof s.overdueHead === "string" && s.overdueHead ? { overdueHead: s.overdueHead } : {}), ...(typeof s.overdueDraft === "boolean" && typeof s.overdueHead === "string" && s.overdueHead ? { overdueDraft: s.overdueDraft } : {}) };
  const rerunIds = strings(s.rerunIds) && s.rerunIds.length > 0 ? { rerunIds: s.rerunIds.slice(-MAX_IDS) } : {};
  const ck = s.checks as Record<string, unknown> | null | undefined;
  const items = ck && typeof ck === "object" && Array.isArray(ck.items) ? ck.items : undefined;
  const checks =
    ck && typeof ck.head === "string" && ck.head && items && items.length <= CHECKS_MAX && items.every((i) => !!i && typeof i === "object" && typeof (i as Record<string, unknown>).name === "string" && typeof (i as Record<string, unknown>).runId === "string" && SETTLED_CONCLUSIONS.includes(String((i as Record<string, unknown>).conclusion)))
      ? { checks: { head: ck.head, items: items.map((i) => ({ name: (i as { name: string }).name, conclusion: (i as { conclusion: CheckConclusion }).conclusion, runId: (i as { runId: string }).runId })) } }
      : {};
  return { head: s.head, failedIds: s.failedIds, ...rerunIds, ...checks, ci: s.ci, mergeable: s.mergeable, commentIds: s.commentIds, updatedAt: s.updatedAt, noCi: s.noCi, noCiHead: s.noCiHead, readyHead: s.readyHead, ...draft, ...label, ...overdue, ...(typeof s.draftHead === "string" && s.draftHead ? { draftHead: s.draftHead } : {}), ...(typeof s.notReadyKey === "string" && s.notReadyKey ? { notReadyKey: s.notReadyKey } : {}), ...passSince, ...review, ...(typeof s.waitingHead === "string" && s.waitingHead ? { waitingHead: s.waitingHead } : {}), ...(typeof s.waitingReportHead === "string" && s.waitingReportHead ? { waitingReportHead: s.waitingReportHead } : {}), ...(typeof s.gateCi === "string" && s.gateCi ? { gateCi: s.gateCi } : {}), ...(typeof s.gateReportHead === "string" && s.gateReportHead ? { gateReportHead: s.gateReportHead } : {}), ...(typeof s.createdHead === "string" && s.createdHead ? { createdHead: s.createdHead } : {}), ...(typeof s.threadKey === "string" && s.threadKey ? { threadKey: s.threadKey.slice(0, 1000) } : {}), last: s.last };
}

/** One stored record (v2, or a v1 one converted: its seen comment ids kept, an empty check baseline), or null when it is unreadable. */
export function parseWatchRecord(v: unknown): WatchRecord | null {
  const r = v as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || typeof r.cwd !== "string" || !finite(r.startedAt)) return null;
  if ("key" in r) {
    const key = parseKey(r.key);
    const state = parseState(r.state);
    const bm = r.bodyMark as Record<string, unknown> | null | undefined;
    const bodyMark = bm && typeof bm === "object" && typeof bm.head === "string" && bm.head && typeof bm.run === "string" ? { bodyMark: { head: bm.head, run: bm.run } } : {};
    return key && state ? { key, cwd: r.cwd, startedAt: r.startedAt, state, ...(r.owned === true ? { owned: true } : {}), ...(r.holdDraft === true ? { holdDraft: true } : {}), ...(r.opened === true ? { opened: true } : {}), ...(r.own === true ? { own: true } : {}), ...(r.created === true ? { created: true } : {}), ...bodyMark } : null;
  }
  if (!finite(r.n) || !Number.isInteger(r.n) || r.n < 1 || !strings(r.commentIds)) return null;
  const state: WatchState = { head: "", failedIds: [], ci: "", mergeable: "", commentIds: r.commentIds, updatedAt: "", noCi: 0, noCiHead: "", readyHead: "", last: "watching" };
  return { key: { host: "", repo: "", n: r.n }, cwd: r.cwd, startedAt: r.startedAt, state };
}

/** What the latest `pi-foreman-prwatch` entry of the branch says for this Pi session id. Pure. */
export function latestWatches(entries: unknown[], piSessionId: string): WatchRestore {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | null;
    if (!e || e.type !== "custom" || e.customType !== PRWATCH_ENTRY) continue;
    const d = e.data as Record<string, unknown> | null | undefined;
    if (!d || typeof d !== "object" || (d.v !== 1 && d.v !== 2) || typeof d.piSessionId !== "string" || !d.piSessionId) return { status: "malformed" };
    if (d.piSessionId !== piSessionId) return { status: "other_session" };
    if (!Array.isArray(d.watches)) return { status: "malformed" };
    const watches: WatchRecord[] = [];
    let bad = 0;
    for (const w of d.watches) {
      const r = parseWatchRecord(w);
      if (r) watches.push(r);
      else bad += 1;
    }
    const merged = (Array.isArray(d.merged) ? d.merged : []).flatMap((k) => parseKey(k) ?? []);
    const mergedOwn = (Array.isArray(d.mergedOwn) ? d.mergedOwn : []).flatMap((k) => parseKey(k) ?? []);
    const mergedCreated = (Array.isArray(d.mergedCreated) ? d.mergedCreated : []).flatMap((k) => parseKey(k) ?? []);
    const createdPrs = (Array.isArray(d.createdPrs) ? d.createdPrs : []).flatMap((k) => parseKey(k) ?? []);
    return { status: "ok", watches, bad, ...(merged.length ? { merged } : {}), ...(mergedOwn.length ? { mergedOwn } : {}), ...(mergedCreated.length ? { mergedCreated } : {}), ...(createdPrs.length ? { createdPrs } : {}) };
  }
  return { status: "none" };
}
