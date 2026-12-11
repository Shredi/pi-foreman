// The reviewer step per checkout (ceremony.reviewGate, docs/review.md "One review per revision"): each checkout of a session keeps its own `ReviewGate`
// (bound.ts), keyed by `toplevelOf` (reviews.ts), the key of `ReviewRecord.cwd` and the high-stakes runs. The key "" is the session-wide bucket: it holds an old
// saved gate and the verdicts of work whose checkout is unknown, and it behaves like today's single gate. Pure; index.ts wires it.
//
//   revise   a known checkout revises its own entry (an absent one is created as built, no review); an unknown checkout revises every entry.
//   verdict  known roots take the verdict each; a PASS also clears an existing "". An unknown root: a PASS clears "" only, a FAIL or no verdict hits every entry.
//   read     `gateOf`: the root's entry, else "" , else nothing yet; an unknown root reads `combined`. The finish gate reads `combined`: every entry must stand.
import * as path from "node:path";
import { initialReviewGate, onReviewVerdicts, onRevision, reopened, rejectedNote, reviewHint, REREVIEW_WAY, type ReviewGate } from "./bound.ts";
import type { Verdict } from "./rounds.ts";

export type ReviewGates = Record<string, ReviewGate>;

/** The session-wide bucket. */
export const SESSION_WIDE = "";

/** A PASS stands: the last verdict is PASS and nothing was revised since. */
export const stands = (g: ReviewGate): boolean => g.last === "pass" && !g.revised;

/** The entry of `root` (null = unknown checkout: all entries together); an unknown key reads the session-wide entry. */
export function gateOf(g: ReviewGates, root: string | null): ReviewGate {
  if (root === null) return combined(g);
  return g[root] ?? g[SESSION_WIDE] ?? initialReviewGate();
}

/** All entries as one gate: `last` is fail if any, else none, else null, else pass; `revised` any; `failAt` the max; `passRun` the newest entry's. Empty = initial. */
export function combined(g: ReviewGates): ReviewGate {
  const all = Object.values(g);
  if (all.length === 0) return initialReviewGate();
  const lasts = all.map((e) => e.last);
  const last: ReviewGate["last"] = lasts.includes("fail") ? "fail" : lasts.includes("none") ? "none" : lasts.includes(null) ? null : "pass";
  const failAts = all.map((e) => e.failAt).filter((x): x is number => x !== undefined);
  const passRun = [...all].reverse().find((e) => e.passRun)?.passRun;
  return { last, revised: all.some((e) => e.revised), ...(failAts.length > 0 ? { failAt: Math.max(...failAts) } : {}), ...(passRun ? { passRun } : {}), ...(all.some((e) => e.failed) ? { failed: true } : {}) };
}

/** Work happened in `root` (null = unknown checkout): its entry goes stale (an absent one is created as built, no review); an unknown checkout revises every entry. */
export function gatesRevise(g: ReviewGates, root: string | null): ReviewGates {
  if (root === null) return Object.fromEntries(Object.entries(g).map(([k, e]) => [k, onRevision(e)]));
  return { ...g, [root]: g[root] ? onRevision(g[root]) : { last: null, revised: true } };
}

/**
 * The gates the finish gate reads (D189b): an entry whose checkout no longer exists (`exists` false) is dropped unless it stands (D361): a PASS on the last build stays a pass after the worktree is removed, since a removed directory cannot be edited after it.
 * Every other gone state (FAIL, none, not reviewed, revised since a PASS) is dropped, a running builder or a PASS elsewhere notwithstanding. The session-wide entry and an existing checkout are never dropped. `dropped` names each dropped directory.
 */
export function goneDropped(g: ReviewGates, exists: (dir: string) => boolean): { gates: ReviewGates; dropped: string[] } {
  const gates: ReviewGates = {};
  const dropped: string[] = [];
  for (const [k, e] of Object.entries(g)) {
    if (k !== SESSION_WIDE && !exists(k) && !stands(e)) dropped.push(k);
    else gates[k] = e;
  }
  return { gates, dropped };
}

/**
 * The finish gate's view after the settled checkouts are left out: an entry that does not stand, whose last verdict is not FAIL and that holds no failed review, and whose checkout `settled` calls clean and already in the default branch.
 * A standing entry is never touched (a stale PASS is not brought back), a FAIL entry stays, and the session-wide entry never settles. `settled` names each left-out key.
 */
export function settledDropped(g: ReviewGates, settled: (key: string) => boolean): { gates: ReviewGates; settled: string[] } {
  const gates: ReviewGates = {};
  const out: string[] = [];
  for (const [k, e] of Object.entries(g)) {
    if (k !== SESSION_WIDE && !stands(e) && e.last !== "fail" && !e.failed && settled(k)) out.push(k);
    else gates[k] = e;
  }
  return { gates, settled: out };
}

/**
 * The finish gate's view after the covered checkouts are left out: an entry that does not stand, whose last verdict is not FAIL, that holds no failed review and whose checkout `covered` calls clean and already inside the recorded PASS head of another entry that stands.
 * A standing entry is never touched, a FAIL entry stays, and the session-wide entry is never covered and never covers (its PASS head names no checkout). `covered` returns the key of the covering entry, or null. `covered` names each left-out key with its coverer.
 */
export function coveredDropped(g: ReviewGates, covered: (key: string) => string | null): { gates: ReviewGates; covered: Array<[string, string]> } {
  const gates: ReviewGates = {};
  const out: Array<[string, string]> = [];
  for (const [k, e] of Object.entries(g)) {
    const by = k !== SESSION_WIDE && !stands(e) && e.last !== "fail" && !e.failed ? covered(k) : null;
    if (by !== null && by !== k && by !== SESSION_WIDE && g[by] && stands(g[by])) out.push([k, by]);
    else gates[k] = e;
  }
  return { gates, covered: out };
}

/** V may close when the gate's last verdict is PASS, or a counting reviewer PASS run exists and no checkout's last reviewer verdict is FAIL; work after the PASS (`revised`) and a review that ended without a verdict do not matter. */
export const vOpen = (g: { last: string | null; passRun?: string; failed?: boolean }): boolean => g.last === "pass" || (g.passRun !== undefined && g.last !== "fail" && !g.failed);

/** The mark V rule (D203): a counted PASS exists and no checkout's last review failed; later revisions do not reopen it. The reviewer-launch repeat refusal fires only while this accepts V. */
export const vAccepts = (g: ReviewGates): boolean => vOpen(combined(g));

/** Reviews ended in `roots` (null = unknown; an empty list too); verdicts collapse as `onReviewVerdicts` (one non-pass wins). */
export function gatesVerdict(g: ReviewGates, roots: readonly string[] | null, verdicts: (Verdict | null)[], now?: number, runId?: string): ReviewGates {
  if (verdicts.length === 0) return g;
  const pass = !verdicts.includes("fail") && !verdicts.includes(null);
  const next: ReviewGates = { ...g };
  const apply = (k: string): void => {
    next[k] = onReviewVerdicts(g[k] ?? initialReviewGate(), verdicts, now, runId);
  };
  if (roots === null || roots.length === 0) {
    if (pass) apply(SESSION_WIDE);
    else for (const k of new Set([...Object.keys(g), SESSION_WIDE])) apply(k);
    return next;
  }
  for (const r of roots) apply(r);
  if (pass && g[SESSION_WIDE]) apply(SESSION_WIDE);
  return next;
}

/** The review run `runId` ended with a rejected record: each entry of `keys` (null = every entry) that now reads "no verdict" keeps the run and the reason. */
export function gatesRejected(g: ReviewGates, keys: readonly string[] | null, rejected: { runId: string; reason: string }): ReviewGates {
  const next: ReviewGates = { ...g };
  for (const k of keys === null || keys.length === 0 ? Object.keys(g) : keys) {
    const e = g[k];
    if (e && e.last === "none") next[k] = { ...e, rejected };
  }
  return next;
}

/** A high-stakes FAIL was just written (`after`, from `before`): each entry now at FAIL records whether its PASS stood before the verdict; an entry that was revised or never passed stays open at the clear. */
export function gatesMarkStood(before: ReviewGates, after: ReviewGates): ReviewGates {
  const next: ReviewGates = { ...after };
  for (const [k, e] of Object.entries(after)) {
    if (e !== before[k] && e.last === "fail" && stands(gateOf(before, k))) next[k] = { ...e, stoodAtFail: true };
  }
  return next;
}

/**
 * A high-stakes FAIL (set at `failAt` on `keys`, null = every entry; no `failAt`: an old run, any FAIL entry) was cleared by a normal PASS: each of those entries still holding that FAIL (last verdict FAIL at `failAt`, no work since, and a PASS that stood before the FAIL: `stoodAtFail`)
 * passes too. An entry that took a later verdict or a revision is left as it is.
 */
export function gatesClearFail(g: ReviewGates, keys: string | null, failAt: number | undefined, now: number, runId?: string): ReviewGates {
  const next: ReviewGates = { ...g };
  for (const k of keys === null ? Object.keys(g) : [keys]) {
    const e = g[k];
    if (e && e.last === "fail" && !e.revised && e.stoodAtFail && (failAt === undefined || e.failAt === failAt)) next[k] = onReviewVerdicts(e, ["pass"], now, runId);
  }
  return next;
}

/** The keys of the entries that do not stand. */
export function openRoots(g: ReviewGates): string[] {
  return Object.entries(g).filter(([, e]) => !stands(e)).map(([k]) => k);
}

export const reasonOf = (e: ReviewGate): string => {
  const why = reopened(e);
  if (why === "fail") return "last verdict FAIL";
  if (why === "revision") return e.last === "pass" ? "revised after the last PASS" : "revised after the last review";
  if (rejectedNote(e)) return `no review yet (${rejectedNote(e)})`;
  return e.last === null && e.revised ? "built, no review yet" : "no review yet";
};

/** A checkout key as the refusal names it: "unknown checkout" for the session-wide one, the path relative to `cwd` when inside it, else the toplevel. */
const checkoutName = (k: string, cwd: string): string => {
  if (k === SESSION_WIDE) return "unknown checkout";
  const rel = path.relative(cwd, k);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : k;
};

/** `checkoutName`, with "." for the session's own checkout (the sentences that name a checkout alone). The own key is matched first: its spelling can differ from `cwd` (a short Windows temp path, a symlink), so a relative path to it is not "". */
const pathName = (k: string, o: { cwd: string; own: string }): string => (k === o.own || (k !== SESSION_WIDE && path.relative(o.cwd, k) === "") ? "." : checkoutName(k, o.cwd));

/**
 * The refusal hint of the open entries. The text of `reviewHint` when the only open key is the session's own checkout (`own`) or the session-wide one;
 * otherwise each open key with its path (relative to the session cwd when inside it, else the toplevel; "" is "unknown checkout") and its reason, then the ways out:
 * a review in each, or, for a side checkout, the removal of its worktree (`goneDropped` then drops the entry).
 */
export function openHint(g: ReviewGates, o: { cwd: string; own: string }): string {
  const open = openRoots(g);
  if (open.length === 0) return reviewHint(combined(g));
  if (open.length === 1 && (open[0] === SESSION_WIDE || open[0] === o.own)) return [reviewHint(g[open[0]]), rejectedNote(g[open[0]]) ? `(${rejectedNote(g[open[0]])})` : ""].filter(Boolean).join(" ");
  const name = (k: string): string => checkoutName(k, o.cwd);
  const droppable = open.filter((k) => k !== o.own && k !== SESSION_WIDE);
  const remove = droppable.length > 0 ? `; or, when the work in ${droppable.map(name).join(", ")} is no longer needed, remove the worktree: its open entry is then dropped` : "";
  return `(re-review needed: ${open.map((k) => `${name(k)}: ${reasonOf(g[k])}`).join("; ")}) - ${REREVIEW_WAY.replace("this checkout", open.length > 1 ? "each of these checkouts" : "that checkout")}${remove}`;
}

/** A key's entries that read as passed for `roots` (every root's gate stands): a launch there is a repeat. Null roots read `combined`. */
export function standsFor(g: ReviewGates, roots: readonly (string | null)[]): boolean {
  return roots.length > 0 && roots.every((r) => stands(gateOf(g, r)));
}

/**
 * The sentence a finish refusal ends with when `openHint` named no path (a single open key that is `own` or the session-wide one, or none): the checkout without a standing PASS and why,
 * or that no PASS stands anywhere. "" when `openHint` already named the paths or gave the reason (FAIL, revised).
 */
export function openPathNote(g: ReviewGates, o: { cwd: string; own: string }): string {
  const open = openRoots(g);
  if (open.length === 0) return "No reviewer PASS stands in any checkout.";
  if (open.length === 1 && (open[0] === SESSION_WIDE || open[0] === o.own) && openHint(g, o) === "") return `Checkout without a standing PASS: ${pathName(open[0], o)} (${reasonOf(g[open[0]])}).`;
  return "";
}

/** The checkouts without a standing PASS as one parenthesised list for the "ceremony incomplete" text (leading space); none open: that no PASS stands anywhere. */
export function openPathList(g: ReviewGates, o: { cwd: string; own: string }): string {
  const open = openRoots(g);
  if (open.length === 0) return " (No reviewer PASS stands in any checkout.)";
  if (open.length === 1 && (open[0] === SESSION_WIDE || open[0] === o.own) && openHint(g, o) !== "") return "";
  return ` (checkouts without a standing PASS: ${open.map((k) => pathName(k, o)).join(", ")})`;
}
