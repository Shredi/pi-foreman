// Remote session close (plan D5, ledger items 9, 42).
//
// Triggers: `/foreman close [result-path]` (when "herdr" is in close.from: the typed command is the
// pane keyboard, which `herdr agent prompt` drives), and an inbound pi-intercom message whose text
// is exactly `foreman:close` or `foreman:close <path>` (when "intercom-parent" is in close.from and
// the sender's session id equals the parent: the contents of `$PI_FOREMAN_HANDOFF_DIR/parent` when
// that file exists (read at every check, see the re-point section of docs/sessions.md), else
// PI_FOREMAN_PARENT_INTERCOM, the parent recorded at spawn). A refused request is traced and
// otherwise stays plain data. An accepted intercom close replies `foreman:closed <result path>`
// to the sender before the shutdown.
// The trigger is the inbound intercom message. A busy session gets it when the turn ends, without an extension
// `message_end`: heldintercom.ts finds it and calls `inbound`. On Pi 1.2+ pi-intercom starts an idle session with
// triggerTurn (no wake line, no `input` event; the close waits for that run to settle). Only on Pi before 1.2.0 an
// idle foreman gets the message without `message_end`, then pi-intercom's wake line
// (INTERCOM_WAKE_TEXT): the `input` hook reads the newest intercom entry from the branch then
// (review S1) and replaces the wake turn with the close turn. Every session takes the message
// under its normal guards; there is no extra rule for children.
//
// Sequence: refuse while a child run is active (never cancelled); the session's own pending foreman_waits are
// cancelled (trace `waits_cancelled`; a session that closes has nothing left to wake for), and only a wait that
// cannot be cancelled refuses; wait until the agent is
// idle (agent_settled + ctx.isIdle(); an open dialog just keeps the session busy, nothing answers
// it); one ordinary close turn asks the model to write the result file; on the next agent_settled
// run foreman_sync.py, write a stub result when the file is still missing, then ctx.shutdown().
// The close turn passes the permission system, triage gate and drift checks like any other turn.
// A session that watches an open PR refuses the close (`PR #n open and watched`); with a watch held, request/closeTurn first run
// one fresh pr_status per watched PR (phase `refreshing`). A session never closes itself on a PR merge: a merge only gives
// mergeNotifier's notice (pane, once to the intercom parent). A child that saw its watched PR merged (CloseDeps.mergedPr) runs the
// self-finish (cleanup checks, detached cleanup, selffinish.ts, docs/close.md) when a close of any source comes (the parent's,
// a remote parent's, the owner's `/foreman close`).
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { get } from "./config.ts";
import type { SafeOpOutcome } from "./safeops.ts";
import { workspaceOf } from "./python.ts";
import { realDeep, under } from "./triage.ts";
import { intercomInbound } from "./intercomguard.ts";
import { outboxSend, type OutboxOpts } from "./intercomoutbox.ts";
import { INTERCOM_WAKE_TEXT } from "./usage.ts";
import { parseCloseText } from "./closetext.ts";

export { CLOSE_TEXT, parseCloseText } from "./closetext.ts";
export const CLOSED_TEXT = "foreman:closed";
export const PARENT_INTERCOM_ENV = "PI_FOREMAN_PARENT_INTERCOM";
/** Handoff dir of a session opened by `/foreman session open`; its `parent` file names the parent. */
export const HANDOFF_DIR_ENV = "PI_FOREMAN_HANDOFF_DIR";
const PARENT_ID_RE = /^[A-Za-z0-9._:/@-]{1,200}$/;

/**
 * The parent's intercom id for the close check: `$PI_FOREMAN_HANDOFF_DIR/parent` (first line,
 * trimmed) when that env and file exist, else PI_FOREMAN_PARENT_INTERCOM. A parent file that
 * exists but holds no valid id yields undefined (refused), never the env fallback.
 */
export function parentIntercomId(env: Record<string, string | undefined>): string | undefined {
  const dir = env[HANDOFF_DIR_ENV];
  if (dir) {
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(path.join(dir, "parent"), "utf8");
    } catch {
      raw = null;
    }
    if (raw !== null) {
      const id = raw.split(/\r?\n/)[0].trim();
      return PARENT_ID_RE.test(id) ? id : undefined;
    }
  }
  return env[PARENT_INTERCOM_ENV] || undefined;
}
export { INTERCOM_OUTBOX_EVENT, INTERCOM_OUTBOX_RESULT_EVENT, OUTBOX_WAIT_MS, outboxSend, outboxSendDetailed, type OutboxOpts, type OutboxOutcome } from "./intercomoutbox.ts";
/** How long the send of a `foreman:close` to a child session waits for its outbox result. */
const SEND_WAIT_MS = 15_000;
export { INTERCOM_MESSAGE_TYPE as INTERCOM_INBOUND_TYPE } from "./intercomguard.ts";
export { INTERCOM_WAKE_TEXT } from "./usage.ts";
/** customType of the close prompt a triggerTurn intercom run carries (before_agent_start). */
export const CLOSE_MESSAGE_TYPE = "foreman_close";
export const CLOSE_SOURCES = ["herdr", "intercom-parent", "remote-parent"] as const;
export type CloseSource = (typeof CLOSE_SOURCES)[number];

/** Result path text (security review S4): a fixed charset and a `.md` suffix, both sources. */
export const RESULT_PATH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
export const validResultPathText = (t: string): boolean => RESULT_PATH_RE.test(t) && t.endsWith(".md");
/** A close turn that has not reached the model by then is given up (security review S5). */
export const CLOSE_START_DEADLINE_MS = 60_000;

/** The close turn's prompt; `file` is the validated path shown to the model (relative to cwd). */
export function closePrompt(file: string): string {
  return `pi-foreman close: write your result file now at ${file} (open with 2-4 plain sentences for the user, then the dense part: summary, commits, open items). Do not start new work.`;
}

/** Allowed sources (`close.from`); a malformed value allows none. */
export function closeFrom(cfg: unknown): Set<CloseSource> {
  const v = get(cfg, "close.from");
  if (v === undefined) return new Set(CLOSE_SOURCES);
  if (!Array.isArray(v)) return new Set();
  return new Set(v.filter((x): x is CloseSource => (CLOSE_SOURCES as readonly string[]).includes(x)));
}

export type IntercomClose = { kind: "close"; path?: string; sender: string } | { kind: "refused"; reason: string; sender?: string };

/** A close request in an inbound pi-intercom message's details ({from, message}); null = ordinary message. */
export function intercomClose(details: unknown, parentId: string | undefined, from: Set<CloseSource>): IntercomClose | null {
  const d = (details && typeof details === "object" ? details : {}) as { from?: { id?: unknown }; message?: { content?: { text?: unknown }; crossMachine?: unknown } };
  const req = parseCloseText(d.message?.content?.text);
  if (!req) return null;
  const sender = typeof d.from?.id === "string" ? d.from.id : undefined;
  if (!from.has("intercom-parent")) return { kind: "refused", reason: "close.from does not include intercom-parent", sender };
  if (!parentId) return { kind: "refused", reason: `${PARENT_INTERCOM_ENV} is not set (no parent recorded at spawn)`, sender };
  if (d.message?.crossMachine) return { kind: "refused", reason: "cross-machine messages cannot close a session", sender };
  if (!sender || sender !== parentId) return { kind: "refused", reason: "the sender is not the parent recorded at spawn", sender };
  return { kind: "close", path: req.path, sender };
}

/** Set to 1 in a session opened by a remote parent (`foreman session open --machine`). */
export const REMOTE_PARENT_ENV = "PI_FOREMAN_REMOTE_PARENT";
export const CLOSE_ORDER_FILE = "close.json";
/** The fixed parts of two refusal reasons; `refuseSlug` (session.ts) maps them to `pr-watched` and `not-started`. */
export const PR_WATCHED_REASON = "open and watched (wait for the merge, or pr_unwatch)";
export const CLOSE_START_FAILED_REASON = "the close turn failed to start:";
/** A close order older than this is stale and refused. */
export const CLOSE_ORDER_MAX_AGE_MS = 15 * 60_000;

/**
 * A close request in a remote child's inbound message. The authority is `<handoff>/close.json`, written by the remote
 * `close` verb (the parent's order over hc exec), never the sender: it must parse, name PI_FOREMAN_PARENT_INTERCOM as its
 * `parent` and be at most 15 minutes old. It is consumed once (renamed `close.json.seen`); the result path comes from
 * the file only. A cross-machine message never closes. null = ordinary message.
 */
export function remoteParentClose(details: unknown, env: Record<string, string | undefined>, handoffDir: string, now: Date = new Date()): IntercomClose | null {
  const d = (details && typeof details === "object" ? details : {}) as { from?: { id?: unknown }; message?: { content?: { text?: unknown }; crossMachine?: unknown } };
  if (!parseCloseText(d.message?.content?.text)) return null;
  const sender = typeof d.from?.id === "string" ? d.from.id : undefined;
  const refused = (reason: string): IntercomClose => ({ kind: "refused", reason, sender });
  if (d.message?.crossMachine) return refused("cross-machine messages cannot close a session");
  const file = path.join(handoffDir, CLOSE_ORDER_FILE);
  type Order = { parent?: unknown; path?: unknown; at?: unknown };
  let order: Order | null = null;
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    order = o && typeof o === "object" && !Array.isArray(o) ? (o as Order) : null;
  } catch {
    order = null;
  }
  if (!order) return refused(`no close order from the remote parent (${CLOSE_ORDER_FILE} is missing or unreadable)`);
  const parent = env[PARENT_INTERCOM_ENV];
  if (!parent || order.parent !== parent) return refused("the close order does not name the parent recorded at spawn");
  const at = typeof order.at === "string" ? Date.parse(order.at) : NaN;
  if (!Number.isFinite(at) || Math.abs(now.getTime() - at) > CLOSE_ORDER_MAX_AGE_MS) return refused("the close order is stale (older than 15 minutes)");
  const given = order.path;
  if (given !== undefined && (typeof given !== "string" || !validResultPathText(given))) return refused("the close order carries an invalid result path");
  try {
    fs.renameSync(file, `${file}.seen`);
  } catch {
    return refused("the close order was already used");
  }
  return { kind: "close", path: given as string | undefined, sender: sender ?? "" };
}

function stamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

/**
 * The result file: default `<ws>/.workflow/result-<stamp>-<id8>.md`; a given one must match
 * RESULT_PATH_RE, end in `.md` and resolve inside `<ws>/.workflow/`. `shown` is the resolved file
 * relative to cwd (also checked against the charset): the only path text the close prompt carries.
 */
export function resultPath(raw: string | undefined, o: { cwd: string; sessionId: string; now: Date; platform: string }): { path: string; shown: string } | { error: string } {
  if (raw !== undefined && !validResultPathText(raw)) return { error: "the result path may use only A-Z a-z 0-9 . _ / - (at most 200 characters) and must end in .md" };
  const root = workspaceOf(o.cwd).root;
  const wf = path.join(realDeep(path.resolve(root)), ".workflow");
  const abs = raw ? path.resolve(o.cwd, raw) : path.join(root, ".workflow", `result-${stamp(o.now)}-${o.sessionId.slice(0, 8)}.md`);
  const real = realDeep(abs);
  if (!under(wf, real, o.platform) || real === wf) return { error: `the result path must be inside ${wf}` };
  const shown = path.relative(realDeep(path.resolve(o.cwd)), real).split(path.sep).join("/");
  if (!validResultPathText(shown)) return { error: "the resolved result path has characters outside A-Z a-z 0-9 . _ / -" };
  return { path: real, shown };
}

export interface CloseDeps {
  activeWaits: () => { id: string; kind: string; note: string }[];
  /** Detached child runs of this foreman that have not ended. */
  activeRuns: () => number;
  /** Cancel this session's own pending waits; the cancelled ids. Absent: pending waits refuse the close. */
  cancelWaits?: () => string[];
  sendUserMessage: (text: string) => void;
  runSync: () => Promise<{ text: string; ok: boolean }>;
  /** Retro numbers for a stub ("" when the sync output already carries them). */
  retro: () => Promise<string>;
  /** Send `text` to `to` over intercom; a returned promise settles when the send is done (or given up). */
  reply: (to: string, text: string, opts?: OutboxOpts) => void | Promise<unknown>;
  /** A remote child's answer to its remote parent: `remote notice closed [--close ready|open]` or `refused --reason=<arg>`. */
  remoteReply?: (kind: "closed" | "refused", arg?: string) => void | Promise<unknown>;
  notify: (text: string, level: "info" | "warning" | "error") => void;
  trace: (rec: Record<string, unknown>) => void;
  /** Mark the current run's turn cause as `close`. */
  markCause: () => void;
  /** Called just before ctx.shutdown() of a close: the shutdown handler then knows the close was deliberate. */
  markShutdown?: () => void;
  writeStub: (file: string, text: string) => void;
  exists: (file: string) => boolean;
  /** Close report after the sync (foreman_close.py, cleanup + `## Close` into `file`); null = none. */
  report?: (file: string) => Promise<CloseReport | null>;
  /** Mark this session's own registry entry closed (a child; before the `foreman:closed` ack). */
  markClosed?: (file: string, pending?: boolean) => void;
  /** Close this session's own child sessions (bounded wait); one report line per child. Never fails the close. */
  closeChildren?: () => Promise<string[]>;
  /** What the parent would have to rule when the ceremony is incomplete ("" = complete). */
  ceremonyNote?: () => string;
  /** Start the pushed-branch notice (fire-and-forget; it never delays the close). */
  pushNotice?: () => void;
  /** Timer for the start deadline (default: an unref'd setTimeout). */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Numbers of the PRs this session still watches (not merged or closed); the close is refused while any is left. */
  watchedPrs?: () => number[];
  /** Before the shutdown: ends the child's kept hc terminal (`hc keep <t> --off`); true when it did. Never throws. */
  releasePane?: () => Promise<boolean>;
  /** True when no PR tracker runs on this host (the PR feed is off, or the last store read was `down`): a watch then cannot refuse the close. */
  prTrackerOff?: () => boolean;
  /** One fresh pr_status per watched PR; a merged or closed one ends its watch. Awaited before a close refuses on a watch. */
  refreshWatched?: () => Promise<void>;
  /** The checks of the self-finish (after the report and markClosed); the lines for result.md and the parent, and the last step (detached cleanup). */
  selfFinish?: (req: CloseRequest) => Promise<SelfFinish>;
  /** A child foreman session: the number of the watched PR it saw merged (the watch's merged event or a pre-close status), else null. A close from any source then runs the self-finish for it. */
  mergedPr?: () => number | null;
  /** Whether the merged PR `n` was opened by this session or watched by its number; only the refused-cleanup reply names the PR then. Absent: not own. */
  mergedOwn?: (n: number) => boolean;
  remoteHandoff?: string; // its result.md is sent by the closed notice
  /** Append `text` to the result file. */
  appendResult?: (file: string, text: string) => void;
  /** The review-round lines of this session's reviews (reviewrounds.ts closeLines), appended to the result after the `## Close` section. May throw; never fails the close. */
  reviewRounds?: () => string[];
}

/** What the self-finish checks found: report lines, and the detached cleanup to start as the very last step (absent: none). */
export interface SelfFinish {
  lines: string[];
  prs?: number[]; // the PRs a multi-PR reply names
  /** At least one target stayed or was not checked, possibly alongside a successful check. */
  kept?: boolean;
  spawn?: () => void;
  /** With `spawn`: the path to name instead of `file` after the cleanup removes the worktree (a copy kept outside it); throws when the copy fails. */
  keepResult?: (file: string) => string;
  /** Refreshes the result worktree's `.workflow/` archive after the cleanup text was appended. */
  refreshArchive?: (file: string) => void;
}

/** The parts of `<state>/sessions/<sid>/close.json` the close flow uses (scripts/foreman_close.py). */
export interface CloseReport {
  ready: boolean;
  removed: number;
  handover: { path: string; reason: string }[];
  /** `CLOSE: ready|open`. */
  closeLine: string;
  /** The `base CI on ...` line of the report, when the close looked up the CI state of the round's merge commit (report only). */
  baseCiLine?: string;
}

/** A close.json / `--json` object as a CloseReport; null when it has no boolean `ready`. */
export function parseCloseReport(raw: unknown): CloseReport | null {
  const o = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null) as Record<string, unknown> | null;
  if (!o || typeof o.ready !== "boolean") return null;
  const list = Array.isArray(o.handovers) ? o.handovers : Array.isArray(o.handover) ? o.handover : [];
  const handover = list.flatMap((h) => {
    const x = (h && typeof h === "object" ? h : {}) as { path?: unknown; reason?: unknown };
    return typeof x.path === "string" ? [{ path: x.path, reason: typeof x.reason === "string" ? x.reason : "" }] : [];
  });
  const first = Array.isArray(o.lines) && typeof o.lines[0] === "string" ? o.lines[0].trim() : "";
  const closeLine = /^CLOSE: (ready|open)$/.test(first) ? first : `CLOSE: ${o.ready ? "ready" : "open"}`;
  const baseCi = Array.isArray(o.lines) ? o.lines.find((l): l is string => typeof l === "string" && l.startsWith("base CI on ")) : undefined;
  return { ready: o.ready, removed: Array.isArray(o.removed) ? o.removed.length : 0, handover, closeLine, ...(baseCi ? { baseCiLine: baseCi.trim() } : {}) };
}

/** scripts/foreman_close.py args for `/foreman close`; `--trusted-project` only for a trusted project (as /sync). */
export function closeReportArgs(o: { sessionId: string; stateDir: string; cwd: string; file: string; trusted: boolean; baseCi?: BaseCi }): string[] {
  const args = ["--session", o.sessionId, "--state", o.stateDir, "--cwd", o.cwd, "--result", o.file, "--json"];
  if (o.trusted) args.push("--trusted-project");
  if (o.baseCi) args.push("--base-ci", JSON.stringify(o.baseCi));
  return args;
}

/** The CI state of a round's merge commit as `foreman_close.py --base-ci` takes it. */
export interface BaseCi {
  state: "green" | "red" | "running" | "cancelled" | "none" | "unsupported" | "error";
  sha?: string;
  pr?: number;
  failed?: string[];
  cancelled?: string[];
  /** For `error`: why the lookup failed. */
  reason?: string;
}

/** Each lookup of the base CI line gets this long; the line is report only, so a slow host never stalls the close. */
export const BASE_CI_TIMEOUT_MS = 20_000;

export interface BaseCiDeps {
  run: (op: "pr_find" | "pr_status" | "commit_ci", args: Record<string, unknown>, timeoutMs: number) => Promise<SafeOpOutcome>;
  /** `git <args>` in the session's worktree; stdout trimmed, null on any failure. */
  git: (args: string[]) => Promise<string | null>;
}

const STATES = new Set(["green", "red", "running", "cancelled", "none", "unsupported"]);
const failure = (o: SafeOpOutcome): string => (o.kind === "ran" ? "bad answer" : o.message).replace(/\s+/g, " ").slice(0, 120);
const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 10) : []);

/**
 * The CI state on the merge commit of the session branch's merged pull request; undefined when there is no merged PR (no line).
 * Once a merged PR was found, any failure is `error` with its reason ("not checked"): the result never blocks the close.
 */
export async function lookupBaseCi(d: BaseCiDeps): Promise<BaseCi | undefined> {
  let pr: number | undefined;
  try {
    const branch = await d.git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (!branch) return undefined;
    const found = await d.run("pr_find", { head: branch, state: "all" }, BASE_CI_TIMEOUT_MS);
    if (found.kind !== "ran" || !Array.isArray(found.result.prs)) return undefined;
    const merged = (found.result.prs as Record<string, unknown>[]).find((p) => p.state === "merged" && p.headRefName === branch && typeof p.number === "number");
    if (!merged) return undefined;
    pr = merged.number as number;
    const st = await d.run("pr_status", { number: pr }, BASE_CI_TIMEOUT_MS);
    if (st.kind !== "ran") return { state: "error", pr, reason: `pr_status failed: ${failure(st)}` };
    const sha = st.result.mergeCommit;
    if (typeof sha !== "string" || !sha) return { state: "error", pr, reason: "the host reported no merge commit" };
    const ci = await d.run("commit_ci", { sha }, BASE_CI_TIMEOUT_MS);
    if (ci.kind !== "ran") return { state: "error", pr, sha, reason: `CI lookup failed: ${failure(ci)}` };
    const state = ci.result.state;
    if (typeof state !== "string" || !STATES.has(state)) return { state: "error", pr, sha, reason: "bad CI answer" };
    return { state: state as BaseCi["state"], pr, sha, failed: names(ci.result.failed), cancelled: names(ci.result.cancelled) };
  } catch (e) {
    return pr === undefined ? undefined : { state: "error", pr, reason: `lookup failed: ${e instanceof Error ? e.message.slice(0, 100) : "error"}` };
  }
}

/** The CLOSE line, the base CI line when there is one, and one `handover: <path> — <reason>` line per handover. */
export function closeReportLines(r: CloseReport): string[] {
  return [r.closeLine, ...(r.baseCiLine ? [r.baseCiLine] : []), ...r.handover.map((h) => `handover: ${h.path}${h.reason ? ` — ${h.reason}` : ""}`)];
}

/** The session's close.json, or null (missing, unreadable, not a report). */
export function readCloseJson(stateDir: string, sessionId: string): CloseReport | null {
  try {
    return parseCloseReport(JSON.parse(fs.readFileSync(path.join(stateDir, "sessions", sessionId, "close.json"), "utf8")));
  } catch {
    return null;
  }
}

export interface CloseRequest {
  source: CloseSource;
  file: string;
  /** The validated path text for the prompt (default: file). */
  shown?: string;
  /** Intercom sender to answer a refusal (and the `foreman:closed` ack) to. */
  replyTo?: string;
  /** The merged PR a self-finish runs for (set from `CloseDeps.mergedPr`, never by a requester). */
  pr?: { n: number; label: string };
}

/** The child's label in messages: its handoff dir name without the timestamp, `child` when that is not a plain name. */
export function childLabel(handoff: string): string {
  const label = path.basename(handoff.trim()).replace(/^\d{8}-\d{6}-/, "");
  return /^[A-Za-z0-9._-]{1,40}$/.test(label) ? label : "child";
}

/**
 * The merge notice of one session: `(n)` for a merged PR says so once per PR number, in the pane and (unless the parent is remote)
 * to the intercom parent. A session with no handoff dir (a main session) says nothing. It never starts a close.
 */
export function mergeNotifier(d: { handoff: string | undefined; parent: string | undefined; remote: boolean; notify: (text: string) => void; reply: (to: string, text: string, opts?: OutboxOpts) => unknown; trace: (rec: Record<string, unknown>) => void }): (n: number) => void {
  const seen = new Set<number>();
  return (n) => {
    const handoff = d.handoff?.trim();
    if (!handoff || seen.has(n)) return;
    seen.add(n);
    const label = childLabel(handoff);
    const text = `PR #${n} merged; ${label} stays open: it sends Result from when its brief is done, then close it with foreman:close (a session never closes itself)`;
    d.trace({ event: "close", cause: "merge", decision: "noticed" });
    try {
      d.notify(`pi-foreman: ${text}`);
    } catch {
      // stale context
    }
    if (d.remote || !d.parent) return;
    try {
      void Promise.resolve(d.reply(d.parent, text, { noWake: true })).catch(() => undefined); // best effort, as the ack
    } catch {
      // best effort
    }
  };
}

type Phase = "refreshing" | "idle-wait" | "result-turn" | "finishing";

/** One session's close sequence. */
export class CloseFlow {
  private phase: Phase | null = null;
  private req: CloseRequest | null = null;
  private wakePending = false;
  private promptPending = false;
  /** The close prompt passed the `input` handlers / reached the model (security review S5). */
  private promptSeen = false;
  private started = false;
  private clearDeadline: (() => void) | null = null;
  private readonly d: CloseDeps;

  constructor(d: CloseDeps) {
    this.d = d;
  }

  get active(): boolean {
    return this.phase !== null;
  }

  /** Accepted, and waiting for the session to become idle. */
  get waiting(): boolean {
    return this.phase === "idle-wait";
  }

  refuse(reason: string, source: CloseSource, replyTo?: string): void {
    this.d.trace({ event: "close", cause: source, decision: "refused" });
    const text = `pi-foreman: close refused: ${reason}`;
    this.d.notify(text, "warning");
    if (source === "remote-parent") void Promise.resolve(this.d.remoteReply?.("refused", reason)).catch((e: unknown) => this.d.notify(`pi-foreman: ${e instanceof Error ? e.message : String(e)}`, "warning"));
    else if (replyTo) void this.d.reply(replyTo, text); // outboxSend always resolves
  }

  private waitsBlock(req: CloseRequest): boolean {
    const source = req.source;
    const replyTo = req.replyTo;
    const runs = this.d.activeRuns();
    if (runs > 0) {
      this.refuse(`${runs} child run(s) still active; let them finish (a close never cancels them), then close again`, source, replyTo);
      return true;
    }
    const prs = this.d.watchedPrs?.() ?? [];
    if (prs.length > 0 && this.d.prTrackerOff?.()) this.d.trace({ event: "close", cause: source, decision: "pr_watch_skipped", prs: prs.length });
    else if (prs.length > 0) {
      this.refuse(`PR #${prs.join(", #")} ${PR_WATCHED_REASON}`, source, replyTo);
      return true;
    }
    let waits = this.d.activeWaits();
    if (waits.length > 0 && this.d.cancelWaits) {
      const note = waits.map((w) => `${w.id} ${w.kind}${w.note ? ` "${w.note}"` : ""}`).join(", ");
      const ids = this.d.cancelWaits();
      this.d.trace({ event: "waits_cancelled", cause: source, count: ids.length, note });
      this.d.notify(`pi-foreman: closing; cancelled waits: ${ids.join(", ")}`, "info");
      waits = this.d.activeWaits();
    }
    if (waits.length === 0) return false;
    this.refuse(`${waits.length} foreman_wait pending (${waits.map((w) => `${w.id} ${w.kind}${w.note ? ` "${w.note}"` : ""}`).join(", ")}); cancel or let them finish, then close again`, source, replyTo);
    return true;
  }

  private holdsWatch(): boolean {
    return !!this.d.refreshWatched && (this.d.watchedPrs?.().length ?? 0) > 0;
  }

  /** One fresh pr_status per watched PR (a lookup that fails keeps the watch). */
  private async fresh(): Promise<void> {
    try {
      await this.d.refreshWatched?.();
    } catch {
      // the watch stays; the close is refused on it
    }
  }

  /**
   * Start a close (validated source and path). While a watch is held this first runs a fresh pr_status per watched PR
   * (phase `refreshing`, so a second close is refused as in progress) and returns a promise; with no watch it is synchronous.
   * `inRun`: the run that carries the request is already starting (before_agent_start of a triggerTurn run), so it is
   * the close turn and no close prompt is sent; the caller awaits the promise before it claims the run.
   */
  request(req: CloseRequest, ctx: { isIdle(): boolean }, viaIntercomWake = false, inRun = false): void | Promise<void> {
    // only the requester hears this
    if (this.phase) return this.refuse("a close is already in progress", req.source, req.replyTo);
    if (!this.holdsWatch()) return this.begin(req, ctx, viaIntercomWake, false, inRun);
    this.phase = "refreshing";
    this.wakePending = viaIntercomWake;
    return this.fresh().then(() => {
      this.phase = null;
      this.begin(req, ctx, viaIntercomWake, true, inRun);
    });
  }

  private begin(req: CloseRequest, ctx: { isIdle(): boolean }, viaIntercomWake: boolean, refreshed: boolean, inRun: boolean): void {
    if (this.waitsBlock(req)) {
      this.wakePending = false;
      return;
    }
    this.req = req;
    this.wakePending = viaIntercomWake;
    this.d.trace({ event: "close", cause: req.source, decision: "accepted" });
    this.d.notify(`pi-foreman: closing this session (result file ${req.file}).`, "info");
    const open = this.d.ceremonyNote?.() ?? "";
    if (open) this.d.notify(`pi-foreman: ceremony incomplete. ${open}`, "warning");
    this.d.pushNotice?.();
    if (inRun || ctx.isIdle()) {
      this.closeTurn(refreshed, inRun).catch((e) => this.startFailed(req, e));
    }
    else this.phase = "idle-wait";
  }

  private startFailed(req: CloseRequest, e: unknown): void {
    this.reset();
    this.refuse(`${CLOSE_START_FAILED_REASON} ${e instanceof Error ? e.message : String(e)}`, req.source, req.replyTo);
  }

  /** The turn queued before a waiting close started no run: the close goes on. In any other phase nothing happens (`onSettled` would refuse a close turn without a reply). */
  resume(ctx: { isIdle(): boolean; shutdown(): void }): void {
    const req = this.req;
    if (!this.waiting || !req) return;
    this.onSettled(ctx).catch((e) => this.startFailed(req, e));
  }

  private async closeTurn(refreshed = false, inRun = false): Promise<void> {
    if (!this.req) return;
    if (!refreshed && this.holdsWatch()) {
      this.phase = "refreshing";
      await this.fresh();
      if (this.phase !== "refreshing" || !this.req) return;
    }
    if (this.waitsBlock(this.req)) return this.reset();
    this.phase = "result-turn";
    this.promptPending = !inRun;
    this.d.trace({ event: "close", cause: this.req.source, decision: "turn" });
    const timer = this.d.setTimer ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return () => clearTimeout(h); });
    this.clearDeadline = timer(() => this.expire(), CLOSE_START_DEADLINE_MS);
    if (inRun) {
      this.promptSeen = true;
      this.d.markCause();
      return;
    }
    this.d.sendUserMessage(this.prompt());
  }

  /** The close prompt of the accepted request. */
  closeText(): string {
    return this.prompt();
  }

  private prompt(): string {
    return closePrompt(this.req?.shown ?? this.req?.file ?? "");
  }

  /** Start deadline: the close turn never reached the model (an `input` handler or check swallowed it). */
  private expire(): void {
    if (this.phase !== "result-turn" || this.started || !this.req) return;
    const req = this.req;
    this.reset();
    this.refuse(`the close turn did not start within ${CLOSE_START_DEADLINE_MS / 1000} s (a check or another handler stopped it); nothing was synced. Send the close again`, req.source, req.replyTo);
  }

  /** `agent_start` after the close prompt passed `input`: the close run began, the start deadline is met (N3). */
  onAgentStart(): void {
    this.wakePending = false; // a run began: no legacy wake line is still to come
    if (this.phase !== "result-turn" || !this.promptSeen) return;
    this.clearDeadline?.();
    this.clearDeadline = null;
  }

  /** An assistant reply ended: the close turn has started when it follows the close prompt. */
  onModelReply(stopReason: unknown): void {
    if (this.phase !== "result-turn" || !this.promptSeen || this.started || stopReason === "aborted") return;
    this.started = true;
  }

  /**
   * `input` hook: suppress pi-intercom's idle wake prompt for an accepted intercom close (the
   * close turn replaces it); mark the close prompt's turn cause. true = handled (no run).
   */
  onInput(text: string, source: string): boolean {
    if (source !== "extension") return false;
    if (this.wakePending && text === INTERCOM_WAKE_TEXT) {
      this.wakePending = false;
      return true;
    }
    if (this.promptPending && this.req && text === this.prompt()) {
      this.promptPending = false;
      this.promptSeen = true;
      this.d.markCause();
    }
    return false;
  }

  /** `agent_settled`: advance the sequence. */
  async onSettled(ctx: { isIdle(): boolean; shutdown(): void }): Promise<void> {
    if (!this.phase || !this.req) return;
    if (!ctx.isIdle()) return;
    if (this.phase === "idle-wait") return this.closeTurn();
    if (this.phase !== "result-turn") return;
    // Not started: the close prompt was sent, but the run that settles never produced a close
    // reply (aborted by a check, or the prompt was swallowed). Disarm now (S5, N3): a later,
    // unrelated run must never sync or shut down.
    if (!this.started) {
      const req = this.req;
      this.reset();
      return this.refuse("the close turn was stopped before it produced a reply (a check or another handler stopped it); nothing was synced. Send the close again", req.source, req.replyTo);
    }
    this.phase = "finishing";
    const req = this.req;
    if (this.waitsBlock(req)) return this.reset();
    let childLines: string[] = [];
    try {
      childLines = this.d.closeChildren ? await this.d.closeChildren() : [];
    } catch (err) {
      childLines = [`child sessions: could not be closed (${(err as Error).message})`];
    }
    if (childLines.length > 0) this.d.trace({ event: "close", cause: req.source, decision: "children", count: childLines.length, note: childLines.join("; ") });
    const sync = await this.d.runSync();
    this.d.trace({ event: "close", cause: req.source, decision: sync.ok ? "synced" : "sync-incomplete" });
    if (!this.d.exists(req.file)) {
      const retro = await this.d.retro();
      const body = ["# pi-foreman close result (stub)", "", "The session did not write its result file; pi-foreman wrote this stub.", "", "## Sync", "", "```", sync.text, "```", ...(retro ? ["", "## Retro", "", "```", retro, "```"] : []), ""].join("\n");
      try {
        this.d.writeStub(req.file, body);
        this.d.trace({ event: "close", cause: req.source, decision: "stub" });
      } catch (err) {
        this.d.notify(`pi-foreman: could not write the stub result ${req.file}: ${(err as Error).message}`, "error");
      }
    }
    // The report runs after the stub so `--result` appends `## Close` to whichever file exists.
    let report: CloseReport | null = null;
    try {
      report = this.d.report ? await this.d.report(req.file) : null;
    } catch {
      report = null;
    }
    if (report) this.d.trace({ event: "close", cause: req.source, decision: "report", ready: report.ready, removed: report.removed, handover: report.handover.length });
    try {
      const rounds = this.d.reviewRounds?.() ?? [];
      if (rounds.length > 0) this.d.appendResult?.(req.file, `\n${rounds.join("\n")}\n`);
    } catch {
      // best effort: no line when the store cannot be read or the file written
    }
    const head = `pi-foreman: close: ${sync.text.split("\n").slice(0, 3).join(" | ")}`;
    this.d.notify([head, ...(report ? closeReportLines(report) : []), ...childLines].join("\n"), sync.ok && report?.ready !== false ? "info" : "warning");
    const remembered = this.d.mergedPr?.() ?? null;
    try {
      this.d.markClosed?.(req.file, remembered !== null); // a self-finish follows: the entry is closed (the self-clean needs that) but its result is pending, so no wait resolves on the path the cleanup deletes
    } catch (err) {
      this.d.notify(`pi-foreman: could not mark the registry entry closed: ${(err as Error).message}`, "warning");
    }
    let spawn: (() => void) | undefined;
    let shown = req.file; // the result file as the later messages name it
    const selfReq: CloseRequest | null = remembered === null ? null : { ...req, pr: { n: remembered, label: "" } };
    if (selfReq?.pr) {
      let fin: SelfFinish;
      try {
        fin = this.d.selfFinish ? await this.d.selfFinish(selfReq) : { lines: ["cleanup: not started (no self-finish)"] };
      } catch (err) {
        fin = { lines: [`cleanup: not started (${(err as Error).message})`] };
      }
      spawn = fin.spawn;
      this.d.trace({ event: "close", cause: req.source, decision: spawn ? "cleanup" : "no-cleanup" });
      const section = `\n## Merge cleanup\n\n${fin.lines.join("\n")}\n`;
      const remoteResult = req.source === "remote-parent" && this.d.remoteHandoff ? path.resolve(this.d.remoteHandoff, "result.md") : "";
      if (!remoteResult || path.relative(remoteResult, req.file) !== "") {
        try {
          this.d.appendResult?.(req.file, section);
        } catch {
          // the lines still go to the parent
        }
      }
      if (remoteResult) {
        try {
          appendRemoteResult(remoteResult, section);
        } catch (e) {
          this.d.notify(`pi-foreman: could not append Merge cleanup to the remote handoff result: ${(e as Error).message}`, "warning");
        }
      }
      try {
        fin.refreshArchive?.(req.file); // the archive was taken before the append above
      } catch {
        // best effort: the archive keeps the earlier copy
      }
      const kept = fin.kept || !spawn;
      this.d.notify(fin.lines.join("\n"), kept ? "warning" : "info");
      if (spawn && fin.keepResult) {
        try {
          shown = fin.keepResult(req.file);
        } catch (err) {
          this.d.notify(`pi-foreman: could not keep a copy of the result file ${req.file} outside the worktree: ${(err as Error).message}`, "warning");
        }
      }
      try {
        this.d.markClosed?.(shown); // the final mark clears the pending marker; after a kept copy the entry names it (the worktree cleanup deletes req.file)
      } catch {
        // the marker times out (childblocked.ts PENDING_RESULT_MS)
      }
      const batch = fin.prs && fin.prs.length > 1 ? fin.prs : null;
      const tail = (kept || batch) && fin.lines.length ? ` (${fin.lines.join("; ")})` : "";
      if (req.replyTo && tail) {
        // A separate reply before the `foreman:closed` line (that line is parsed).
        const one = fin.prs?.[0] ?? (fin.prs === undefined && this.d.mergedOwn?.(selfReq.pr.n) ? selfReq.pr.n : undefined);
        const heading = batch ? `PRs ${batch.map((n) => `#${n}`).join(", ")} merged, closing` : one === undefined ? "closing" : `PR #${one} merged, closing`;
        try {
          await this.d.reply(req.replyTo, `${heading}${tail}`.replace(/[\r\n]+/g, " "));
        } catch {
          // best effort, as the ack
        }
      }
    }
    if (req.replyTo) {
      try {
        await this.d.reply(req.replyTo, `${CLOSED_TEXT} ${shown}${report ? ` ${report.closeLine}` : ""}`, { noWake: true }); // the parent reads it at its next turn; a foreman_wait resolves from the registry (childblocked.ts)
      } catch {
        // the ack is best effort; the close itself is done
      }
    } else if (req.source === "remote-parent") {
      try {
        await this.d.remoteReply?.("closed", report ? (report.ready ? "ready" : "open") : undefined);
      } catch (e) {
        this.d.notify(`pi-foreman: ${e instanceof Error ? e.message : String(e)}`, "warning"); // the entry carries it as lastError
      }
    }
    this.d.trace({ event: "close", cause: req.source, decision: "shutdown" });
    this.reset();
    try {
      spawn?.();
    } catch (err) {
      this.d.notify(`pi-foreman: could not start the cleanup: ${(err as Error).message}`, "warning");
    }
    if (this.d.releasePane) {
      let released = false;
      try {
        released = await this.d.releasePane();
      } catch {
        released = false;
      }
      this.d.trace({ event: "close", cause: req.source, decision: released ? "pane_released" : "pane_not_released" });
    }
    this.d.markShutdown?.(); // after reset(), just before ctx.shutdown(): the close is deliberate; the flow is already gone when the session_shutdown handler asks, so this mark is the only real-close signal
    ctx.shutdown();
  }

  reset(): void {
    this.phase = null;
    this.req = null;
    this.wakePending = false;
    this.promptPending = false;
    this.promptSeen = false;
    this.started = false;
    this.clearDeadline?.();
    this.clearDeadline = null;
  }
}

/** Stub writer: create-only, and only while the path still resolves inside `.workflow/`. */
export function writeStubFile(file: string, text: string, cwd: string, platform: string, handoffDir?: string): void {
  // a result file in the handoff dir is allowed (the worktree is removed afterwards)
  const inHandoff = !!handoffDir && path.dirname(path.resolve(file)) === path.resolve(handoffDir);
  const again = inHandoff ? null : resultPath(file, { cwd, sessionId: "", now: new Date(), platform });
  if (again && ("error" in again || again.path !== file)) throw new Error("the result path no longer resolves inside .workflow/");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { encoding: "utf8", flag: "wx" });
}

/** Append only to a plain handoff file, not through an existing link or a linked directory. */
function appendRemoteResult(file: string, text: string): void {
  const dir = path.dirname(file);
  const plainDir = () => path.relative(dir, fs.realpathSync.native(dir)) === "";
  const plainFile = (st: fs.BigIntStats) => st.isFile() && st.nlink === 1n;
  if (!plainDir()) throw new Error("the handoff directory is linked");
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (before && !plainFile(before)) throw new Error("the handoff result is not a plain file");
  const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const named = fs.lstatSync(file, { bigint: true });
    if (!plainDir() || !plainFile(opened) || !plainFile(named) || opened.dev !== named.dev || opened.ino !== named.ino) {
      throw new Error("the handoff result changed before the append");
    }
    fs.writeFileSync(fd, text, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export interface CloseSession {
  id: string;
  isChild: boolean;
  cwd: string;
  config: () => unknown;
  trace: (rec: Record<string, unknown>) => void;
  markCause: () => void;
  runSync: (ctx: ExtensionContext) => Promise<{ text: string; ok: boolean }>;
  /** Close report with `--result file` (scripts/foreman_close.py); null = none. */
  report?: (ctx: ExtensionContext, file: string) => Promise<CloseReport | null>;
  retro: (ctx: ExtensionContext) => Promise<string>;
  /** Mark this session's own registry entry closed, with the result file it names (session.ts markOwnClosed). */
  markClosed?: (file: string, pending?: boolean) => void;
  /** Close the session's own child sessions; `send` delivers `foreman:close` over the intercom outbox. */
  closeChildren?: (send: (to: string, text: string) => Promise<string>) => Promise<string[]>;
  /** What the parent would have to rule when the ceremony is incomplete ("" = complete). */
  ceremonyNote?: () => string;
  /** Evaluate the pushed branches without any PR and notify (fire-and-forget). */
  pushNotice?: (ctx: ExtensionContext) => void;
  /** Notice command of a remote child (`remote notice closed|refused`, scripts/foreman_session.py). */
  remoteReply?: (kind: "closed" | "refused", arg?: string) => void | Promise<unknown>;
  /** The numbers of the PRs this session watches; a close is refused while one is open. */
  watchedPrs?: () => number[];
  /** One fresh pr_status per watched PR (merged or closed ones end their watch). */
  refreshWatched?: () => Promise<void>;
  /** Self-finish of a close after a merge: verify, archive `.workflow/`, check the worktree; the lines and the detached cleanup (see SelfFinish). */
  selfFinish?: (ctx: ExtensionContext, req: CloseRequest) => Promise<SelfFinish>;
  /** The number of the watched PR this child session saw merged, else null (see CloseDeps.mergedPr). */
  mergedPr?: () => number | null;
  /** Whether the merged PR `n` is the session's own (see CloseDeps.mergedOwn). */
  mergedOwn?: (n: number) => boolean;
  /** The review-round lines of the session's reviews, for the result (see CloseDeps.reviewRounds). */
  reviewRounds?: () => string[];
}

/** Wire the intercom trigger and the sequence events; returns the `/foreman close` handler. */
export function registerClose(
  pi: ExtensionAPI,
  deps: { session: (ctx: ExtensionContext) => Promise<CloseSession>; activeWaits: (sessionId: string) => { id: string; kind: string; note: string }[]; activeRuns: (sessionId: string) => number; cancelWaits?: (sessionId: string) => string[]; /** The adapter queued a turn during this agent_settled: a close waits for its settle, although Pi reports idle. */ turnQueued?: (sessionId: string) => boolean; platform: string },
): { command: (args: string, ctx: ExtensionContext) => Promise<void>; inbound: (ctx: ExtensionContext, details: unknown) => Promise<void>; resume: (sessionId: string) => void; closing: (sessionId: string) => boolean; shutdownByClose: (sessionId: string) => boolean } {
  const flows = new Map<string, { flow: CloseFlow; ctx: ExtensionContext }>();
  const closeShutdowns = new Set<string>();
  const flowFor = (s: CloseSession, ctx: ExtensionContext): CloseFlow => {
    const slot = flows.get(s.id);
    if (slot) {
      slot.ctx = ctx;
      return slot.flow;
    }
    const holder = { ctx } as { flow: CloseFlow; ctx: ExtensionContext };
    holder.flow = new CloseFlow({
      activeWaits: () => deps.activeWaits(s.id),
      activeRuns: () => deps.activeRuns(s.id),
      cancelWaits: deps.cancelWaits ? () => deps.cancelWaits!(s.id) : undefined,
      // followUp: closeTurn checks isIdle() first, but a wake or notice run can start before the send,
      // and Pi 1.2 needs deliverAs while busy; the close request then queues behind that run
      // instead of steering into it. Idle, it starts its turn as before.
      sendUserMessage: (text) => pi.sendUserMessage(text, { deliverAs: "followUp" }),
      runSync: () => s.runSync(holder.ctx),
      report: s.report ? (file) => s.report!(holder.ctx, file) : undefined,
      markClosed: s.markClosed ? (file, pending) => s.markClosed!(file, pending) : undefined,
      ceremonyNote: s.ceremonyNote,
      watchedPrs: s.watchedPrs,
      refreshWatched: s.refreshWatched,
      selfFinish: s.selfFinish ? (req) => s.selfFinish!(holder.ctx, req) : undefined,
      mergedPr: s.mergedPr,
      mergedOwn: s.mergedOwn,
      reviewRounds: s.reviewRounds,
      appendResult: (file, text) => fs.appendFileSync(file, text, "utf8"),
      remoteHandoff: process.env[HANDOFF_DIR_ENV]?.trim(),
      pushNotice: s.pushNotice ? () => s.pushNotice!(holder.ctx) : undefined,
      closeChildren: s.closeChildren ? () => s.closeChildren!((to, text) => outboxSend(pi.events, to, text, "close", SEND_WAIT_MS)) : undefined,
      retro: () => (get(s.config(), "sync.runRetro") === false ? s.retro(holder.ctx) : Promise.resolve("")),
      reply: (to, text, opts) => outboxSend(pi.events, to, text, "close", undefined, opts),
      remoteReply: s.remoteReply,
      notify: (text, level) => {
        try {
          holder.ctx.ui.notify(text, level);
        } catch {
          // stale context
        }
        if (!holder.ctx.hasUI) process.stderr.write(`${text}\n`);
      },
      trace: s.trace,
      markCause: s.markCause,
      markShutdown: () => void closeShutdowns.add(s.id),
      writeStub: (file, text) => writeStubFile(file, text, s.cwd, deps.platform, process.env[HANDOFF_DIR_ENV]),
      exists: (file) => fs.existsSync(file),
    });
    flows.set(s.id, holder);
    return holder.flow;
  };
  const sid = (ctx: ExtensionContext): string => ctx.sessionManager.getSessionId();
  const queued = (id: string): boolean => deps.turnQueued?.(id) === true;
  /** Idle for the start of a close, read at each call (a PR watch refresh comes between). */
  const idleFor = (id: string, ctx: ExtensionContext) => ({ isIdle: () => ctx.isIdle() && !queued(id) });

  pi.on("session_shutdown", async (_event, ctx) => {
    flows.delete(sid(ctx));
  });
  /** An inbound intercom message's details: start a close (true), refuse, or ignore (false). */
  const fromIntercom = (s: CloseSession, ctx: ExtensionContext, details: unknown, viaWake: boolean, inRun = false): boolean | Promise<boolean> => {
    const from = closeFrom(s.config());
    const handoff = process.env[HANDOFF_DIR_ENV];
    const remote = process.env[REMOTE_PARENT_ENV] === "1" && !!handoff;
    const source = remote ? "remote-parent" : "intercom-parent";
    const r = remote
      ? from.has(source) || !parseCloseText((details as { message?: { content?: { text?: unknown } } } | null)?.message?.content?.text)
        ? remoteParentClose(details, process.env, handoff!)
        : ({ kind: "refused", reason: "close.from does not include remote-parent" } as IntercomClose)
      : intercomClose(details, parentIntercomId(process.env), from);
    if (!r) return false;
    const flow = flowFor(s, ctx);
    const replyTo = remote ? undefined : r.sender;
    if (r.kind === "refused") {
      flow.refuse(r.reason, source, replyTo);
      return false;
    }
    const file = resultPath(r.path, { cwd: s.cwd, sessionId: s.id, now: new Date(), platform: deps.platform });
    if ("error" in file) {
      flow.refuse(file.error, source, replyTo);
      return false;
    }
    const started = Promise.resolve(flow.request({ source, file: file.path, shown: file.shown, replyTo }, idleFor(s.id, ctx), viaWake, inRun)).catch(() => undefined).then(() => true as const);
    return inRun ? started : true;
  };
  // A message that starts a run (Pi 1.2+, triggerTurn) or that Pi steers into one fires the extension message_end;
  // one that Pi appends during a run does not and comes through `inbound` (heldintercom.ts). No wake line follows,
  // so wakePending stays false.
  pi.on("message_end", async (event, ctx) => {
    const m = event.message as { role?: string; stopReason?: unknown };
    if (m.role === "assistant") {
      flows.get(sid(ctx))?.flow.onModelReply(m.stopReason);
      return;
    }
    const hit = intercomInbound({ hook: "message_end", message: event.message });
    if (!hit || process.env.PI_SUBAGENT_CHILD === "1" || inRunSeen.has(hit.id)) return;
    const s = await deps.session(ctx);
    if (s.isChild) return;
    void fromIntercom(s, ctx, hit.details, false); // not in a run: a boolean, never a promise
  });
  // Pi 1.2+ idle session: the intercom message starts a triggerTurn run. A foreman:close that passes the
  // checks makes that run the close turn: its prompt rides along as a custom message (the result can only
  // add a message, not replace the starting one), so the message costs no extra model turn. A refusal
  // lets the run go on with the original message. The message_end of this message is skipped (inRunSeen).
  const inRunSeen = new Set<string>();
  pi.on("before_agent_start", async (event, ctx) => {
    const e = event as { messageType?: unknown; message?: unknown };
    const hit = intercomInbound({ hook: "before_agent_start", messageType: e.messageType, message: e.message });
    // a message without an id cannot be deduped against its message_end: it is left to message_end (a close prompt follow-up)
    if (!hit || !hit.id || process.env.PI_SUBAGENT_CHILD === "1") return undefined;
    const s = await deps.session(ctx);
    if (s.isChild || flows.get(s.id)?.flow.active) return undefined;
    inRunSeen.add(hit.id);
    if (inRunSeen.size > 64) inRunSeen.delete(inRunSeen.values().next().value!);
    await fromIntercom(s, ctx, hit.details, false, true);
    const flow = flows.get(s.id)?.flow;
    return flow?.active ? { message: { customType: CLOSE_MESSAGE_TYPE, content: flow.closeText(), display: true } } : undefined;
  });
  pi.on("input", async (event, ctx) => {
    const wake = event.source === "extension" && event.text === INTERCOM_WAKE_TEXT;
    const slot = flows.get(sid(ctx));
    if (slot?.flow.active && slot.flow.onInput(event.text, event.source)) return { action: "handled" as const };
    // Legacy Pi < 1.2.0 (review S1): an idle session got the message without an extension message_end;
    // read the newest intercom entry since the last user message. The close turn replaces the wake turn.
    if (wake && !slot?.flow.active) {
      const hit = intercomInbound({ hook: "input", source: event.source, text: event.text, branch: ctx.sessionManager.getBranch() });
      const s = hit ? await deps.session(ctx) : null;
      if (s && !s.isChild && fromIntercom(s, ctx, hit!.details, false)) return { action: "handled" as const };
    }
    return { action: "continue" as const };
  });
  pi.on("agent_start", async (_event, ctx) => {
    flows.get(sid(ctx))?.flow.onAgentStart();
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const slot = flows.get(sid(ctx));
    if (!slot?.flow.active) return;
    slot.ctx = ctx;
    if (slot.flow.waiting && queued(sid(ctx))) return; // the queued turn runs first; its settle starts the close turn
    await slot.flow.onSettled(ctx);
  });

  return {
    /** A message held during a run, found in the session branch (heldintercom.ts). */
    inbound: async (ctx, details) => {
      const s = await deps.session(ctx);
      if (!s.isChild) void fromIntercom(s, ctx, details, false);
    },
    /** The queued turn (`turnQueued`) started no run: a close that waits for it starts now. */
    resume: (sessionId) => {
      const slot = flows.get(sessionId);
      slot?.flow.resume(slot.ctx);
    },
    /** True while this session's close flow is active (a triggered run was claimed as the close turn). */
    closing: (sessionId) => flows.get(sessionId)?.flow.active === true,
    /** True once, when this session's shutdown was started by the close flow (read and cleared by the shutdown handler). */
    shutdownByClose: (sessionId) => closeShutdowns.delete(sessionId),
    command: async (args, ctx) => {
      const s = await deps.session(ctx);
      if (s.isChild) {
        ctx.ui.notify("/foreman close is for the foreman only.", "warning");
        return;
      }
      const flow = flowFor(s, ctx);
      if (!closeFrom(s.config()).has("herdr")) return flow.refuse("close.from does not include herdr", "herdr");
      const raw = args.trim();
      const file = resultPath(raw || undefined, { cwd: s.cwd, sessionId: s.id, now: new Date(), platform: deps.platform });
      if ("error" in file) return flow.refuse(file.error, "herdr");
      await flow.request({ source: "herdr", file: file.path, shown: file.shown }, idleFor(s.id, ctx));
    },
  };
}

/** `/sync` body: refuses while child runs are active (the sync would race their commits), else runs the script. */
export async function syncCommand(d: { activeRuns: number; run: () => Promise<{ text: string; ok: boolean }>; notify: (text: string, level: "info" | "warning" | "error") => void }): Promise<void> {
  if (d.activeRuns > 0) return d.notify(`sync refused: ${d.activeRuns} child run(s) still active`, "warning");
  const r = await d.run();
  d.notify(r.text, r.ok ? "info" : "error");
}
