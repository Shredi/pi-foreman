// The PR tracker's host polling and conversion to watch snapshots.
import type { SafeOpOutcome } from "./safeops.ts";
import type { PrKey } from "./prhost.ts";
import { cancelledOf, reviewDecisionOf, threadsOf } from "./prwatch.ts";
import type { Bucket, CheckEntry, CommentEntry, Mergeable, Run, WatchPoll, WatchSnapshot } from "./prwatch.ts";

const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

type WatchOp = "pr_status" | "pr_checks" | "pr_comments" | "pr_batch";
export type RunOp = (op: WatchOp, args: Record<string, unknown>) => Promise<SafeOpOutcome>;

const mergeableOf = (v: unknown): Mergeable => (v === "mergeable" || v === "conflicting" ? v : "unknown");
const gone = (o: SafeOpOutcome): boolean => o.kind === "precondition" && o.precondition === "pr_not_found";
const bucketOf = (v: unknown): Bucket => (v === "pending" || v === "failed" || v === "passed" || v === "missing" ? v : "pending");

/** A pr_batch (watch) answer for one PR as a snapshot without comments. */
function fromBatch(p: Record<string, unknown>): Omit<WatchSnapshot, "comments"> {
  const runs = list<Record<string, unknown>>(p.runs).map((r): Run => ({ id: text(r.id), name: text(r.name), bucket: bucketOf(r.bucket), ...(r.bucket === "pending" && typeof r.headBranch === "string" && r.headBranch ? { headBranch: r.headBranch } : {}), url: text(r.url), ...(r.expected === true ? { expected: true as const } : {}), ...(cancelledOf(r.cancelled) ? { cancelled: cancelledOf(r.cancelled) } : {}), ...(typeof r.workflowRunId === "string" && /^[0-9]{1,20}$/.test(r.workflowRunId) ? { workflowRunId: r.workflowRunId } : {}) }));
  const state = p.state === "merged" || p.state === "closed" ? p.state : "open";
  const required = Array.isArray(p.required) ? (p.required as unknown[]).filter((n): n is string => typeof n === "string") : p.required === null ? null : undefined;
  const mergeState = text(p.mergeState);
  const reviewDecision = reviewDecisionOf(p.reviewDecision);
  const threads = threadsOf(p.threads);
  return { state, mergeable: mergeableOf(p.mergeable), head: text(p.headSha), base: text(p.baseRef), updatedAt: text(p.updatedAt), runs, ...(required !== undefined ? { required } : {}), ...(p.cut === true ? { cut: true as const } : {}), ...(mergeState ? { mergeState } : {}), ...(reviewDecision ? { reviewDecision } : {}), ...(threads ? { threads } : {}) };
}

/**
 * A one-PR shorthand of `pollWatchBatch` for tests. No production code calls it: a session never polls the host, the tracker (`foreman prs poll`) does.
 *
 * One poll of a watched PR. gh with a resolved repository: one pr_batch (watch fields); otherwise (or when the host answers
 * pr_unsupported) pr_status plus pr_checks, run identity `name@startedAt`. Comments are fetched when the PR's updatedAt moved.
 * `pr_not_found` anywhere is `{gone}`.
 */
export async function pollWatch(run: RunOp, key: PrKey, seen: { updatedAt: string }): Promise<WatchPoll> {
  return (await pollWatchBatch(run, [{ key, seen }]))[0];
}

/** pr_ops refuses a pr_batch of more than this many PRs (bad_request). */
const MAX_BATCH = 50;

/**
 * One poll of several watched PRs: the gh PRs of one host go out in pr_batch calls of up to 50 PRs (watch fields), the others (and a host that answers
 * pr_unsupported) are polled one by one. The answers are in the order of `items`.
 */
export async function pollWatchBatch(run: RunOp, items: { key: PrKey; seen: { updatedAt: string } }[]): Promise<WatchPoll[]> {
  const out: WatchPoll[] = items.map(() => ({ error: "not polled" }));
  const bases: (Omit<WatchSnapshot, "comments"> | null)[] = items.map(() => null);
  const byHost = new Map<string, number[]>();
  items.forEach((it, i) => {
    if (it.key.repo) byHost.set(it.key.host, [...(byHost.get(it.key.host) ?? []), i]);
  });
  const single: number[] = items.flatMap((it, i) => (it.key.repo ? [] : [i]));
  const chunks: [string, number[]][] = [];
  for (const [host, all] of byHost) for (let at = 0; at < all.length; at += MAX_BATCH) chunks.push([host, all.slice(at, at + MAX_BATCH)]);
  for (const [host, idx] of chunks) {
    const r = await run("pr_batch", { ...(host ? { host } : {}), prs: idx.map((i) => ({ repo: items[i].key.repo, n: items[i].key.n })), watch: true });
    if (r.kind !== "ran") {
      if (r.kind === "precondition" && r.precondition === "pr_unsupported") single.push(...idx);
      else for (const i of idx) out[i] = gone(r) ? { gone: true } : { error: r.message };
      continue;
    }
    const id = (repo: unknown, n: unknown) => `${String(repo).toLowerCase()}#${String(n)}`;
    const prs = list<Record<string, unknown>>(r.result.prs);
    const errs = list<Record<string, unknown>>(r.result.errors);
    for (const i of idx) {
      const k = items[i].key;
      const lone = idx.length === 1;
      const p = prs.find((x) => id(x.repo, x.number) === id(k.repo, k.n)) ?? (lone ? prs[0] : undefined);
      const e = errs.find((x) => id(x.repo, x.number) === id(k.repo, k.n)) ?? (lone ? errs[0] : undefined);
      if (p) bases[i] = fromBatch(p);
      else out[i] = e?.kind === "pr_not_found" ? { gone: true } : { error: "the host did not answer for this PR" };
    }
  }
  for (const i of single) out[i] = (await pollOne(run, items[i].key, items[i].seen)) ?? out[i];
  for (let i = 0; i < items.length; i++) {
    const base = bases[i];
    const k = items[i].key;
    if (base) out[i] = await withComments(run, k, base, items[i].seen, { repo: k.repo, ...(k.host ? { host: k.host } : {}) });
  }
  return out;
}

/** The status-and-checks poll of one PR (no batch); a finished answer for a gone or failed PR, else a snapshot with comments. */
async function pollOne(run: RunOp, key: PrKey, seen: { updatedAt: string }): Promise<WatchPoll> {
  const st = await run("pr_status", { number: key.n });
  if (st.kind !== "ran") return gone(st) ? { gone: true } : { error: st.message };
  const state = st.result.state === "merged" || st.result.state === "closed" ? st.result.state : "open";
  let runs: Run[] = [];
  if (state === "open") {
    const ch = await run("pr_checks", { number: key.n });
    if (ch.kind !== "ran") return gone(ch) ? { gone: true } : { error: ch.message };
    for (const b of ["failed", "pending", "passed"] as const)
      for (const e of list<CheckEntry>(ch.result[b])) runs.push({ id: `${text(e.name)}@${text(e.startedAt)}`, name: text(e.name), bucket: b, url: text(e.url), ...(cancelledOf(e.cancelled) ? { cancelled: cancelledOf(e.cancelled) } : {}) });
    // a failed run keeps its place; a repeated name with the same startedAt is one run
    runs = runs.filter((r, i) => runs.findIndex((x) => x.id === r.id) === i);
  }
  const reviewDecision = reviewDecisionOf(st.result.reviewDecision);
  const threads = threadsOf(st.result.openThreads);
  const base: Omit<WatchSnapshot, "comments"> = { state, mergeable: mergeableOf(st.result.mergeable), head: text(st.result.headSha), base: text(st.result.baseRef), updatedAt: text(st.result.updatedAt), runs, ...(reviewDecision ? { reviewDecision } : {}), ...(threads ? { threads } : {}) };
  return withComments(run, key, base, seen);
}

/** The snapshot of a base poll with the comments, fetched when the PR's updatedAt moved. `ref`: the repository (and host) the comments are asked of; none: the checkout's own. */
async function withComments(run: RunOp, key: PrKey, base: Omit<WatchSnapshot, "comments">, seen: { updatedAt: string }, ref?: { repo: string; host?: string }): Promise<WatchPoll> {
  const snap: WatchSnapshot = base;
  if (snap.state === "open" && (snap.updatedAt === "" || snap.updatedAt !== seen.updatedAt)) {
    const c = await run("pr_comments", { number: key.n, ...(ref ? { repo: ref.repo, ...(ref.host ? { host: ref.host } : {}) } : {}) });
    if (c.kind !== "ran") return gone(c) ? { gone: true } : { error: c.message };
    snap.comments = list<CommentEntry>(c.result.comments);
  }
  return { snap };
}
