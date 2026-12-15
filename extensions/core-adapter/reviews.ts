// Reviewer verdicts with the commit they covered (ledger 10-12): when a reviewer run ends with a
// verdict, HEAD of that run's cwd is recorded next to it, only when it equals HEAD at the run's
// launch (else null: a commit made during the review was not reviewed). Only PASS heads open the PR gate
// (`prGateRefusal`). Trust level: role name + verdict token of the
// run-end event, as for the delegation rounds. The record also names the checkout (realpath of the git toplevel): a PASS
// opens the session checkout by SHA, and another (sibling) checkout only through `pr_create {cwd}` for exactly that checkout
// at its current HEAD; a PASS recorded in another checkout opens nothing else (fail closed).
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Verdict } from "./rounds.ts";
import type { ReviewKind } from "./reviewloop.ts";
import { checkVerdictCall } from "./verdict.ts";
import type { VerdictSuite } from "./verdict.ts";
import { attachRefsOf } from "./prattach.ts";
import type { AttachRef } from "./prattach.ts";

export interface ReviewRecord {
  role: string;
  verdict: Verdict;
  /** HEAD of the run's cwd at launch and at the verdict; null when they differ or could not be read. */
  head: string | null;
  /** The checkout the review ran in: realpath of the git toplevel of the run's cwd. Persisted with the record (planstate.ts); absent in a record from before the sibling gate or the persisted cwd, or when it could not be read; such a record never opens a sibling checkout. */
  cwd?: string;
  /** Why head is null. */
  why?: NoHeadWhy;
  /** Loop guard (reviewloop.ts): `code` (a counting item or pre-pr review) or `plan` (a plan review, never a PR-gate verdict). Absent in a record from before the guard. */
  kind?: ReviewKind;
  /** What the round reviewed (tree hash of the checkout, or the plan version hash); "" = unknown. */
  state?: string;
  /** The finding set of the round's report (reviewloop.ts sigOf). */
  sig?: string[];
  /** Foreman work (builder launches and run ends plus project edits, `s.work`) when the round was recorded; the loop guard reads growth between two code rounds as progress (reviewloop.ts). Absent in a record from before it. */
  work?: number;
  /** Chase keys (`fc:<file>:<class>`, reviewloop.ts chaseKeysOf) of a code FAIL; absent: none. */
  chase?: string[];
  /** Record order in the session, shared with the high-stakes runs (1 + the highest of both when appended); absent in a record from before it. */
  seq?: number;
  /** The review's occasion when the verdict was recorded (`pre-pr` or `item`); absent in a record from before it: such a record is not a `[pre-pr]` PASS (prready.ts). */
  occasion?: "item" | "pre-pr";
  /** The reviewed content: tree id of the work tree without `.workflow/` when it was the same at launch and at the verdict (a tree that changed while the reviewer ran is never recorded). A commit with exactly this tree gets an alias record (`via`); absent in a record from before it. */
  tree?: string;
  /** A withdrawal record (index.ts invalidatePasses): a synthetic FAIL that takes a standing PASS away. It gates like a FAIL but is no review round (the loop stop and the chase rule skip it). */
  withdrawn?: true;
  /** `same_tree`: an alias of a PASS for a later commit whose tree equals the reviewed `tree` (index.ts coverHead); it is no review round. */
  via?: "same_tree";
  /** When the record was appended (ms); absent in a record from before it. The same-tree alias reads it against the high-stakes FAILs of the session. */
  at?: number;
  /** The id of the reviewer run that gave the verdict (the PR body `## Reviews` line); absent in a record from before it. */
  run?: string;
  /** The test suites the reviewer named in its verdict (verdict.ts); absent without the field. */
  suites?: VerdictSuite[];
  /** The images a `[pre-pr]` PASS released (prattach.ts): path relative to the checkout and sha256 of each file the reviewer was told to open and that still had that hash at the verdict. A same-tree alias copies it. Absent: none. */
  attach?: AttachRef[];
  /** A `[pre-pr]` review's risk tags: the builder tags of its checkout plus the launch's own field (addon.ts prRiskOf); read by `reviewState`. Absent: none. */
  risk?: string[];
}

export const MAX_REVIEWS = 50;
/** Finding keys kept per record. */
const MAX_SIG = 100;
const HEAD_TIMEOUT_MS = 2000;

/**
 * The review results of a run end that carry a verdict (from the verdict record, occasion.ts ReviewResult), each with the path of the
 * result's output file when it has one. `data` is the run-end event the results came from (`index` is the position among its results).
 */
export function reviewsWithOutput(data: unknown, results: readonly { index: number; role: string; verdict: Verdict | null; cwd: string | null }[]): { role: string; verdict: Verdict; cwd: string | null; outputPath?: string }[] {
  if (!data || typeof data !== "object") return [];
  const d = data as Record<string, unknown>;
  const kids = Array.isArray(d.results) && d.results.length > 0 ? d.results : [d];
  const out: { role: string; verdict: Verdict; cwd: string | null; outputPath?: string }[] = [];
  for (const { index, role, verdict, cwd } of results) {
    if (!verdict) continue;
    const c = kids[index];
    const ap = c && typeof c === "object" ? (c as Record<string, unknown>).artifactPaths : undefined;
    const outputPath = ap && typeof ap === "object" ? (ap as Record<string, unknown>).outputPath : undefined;
    out.push({ role, verdict, cwd, ...(typeof outputPath === "string" && outputPath ? { outputPath } : {}) });
  }
  return out;
}

/** The verdict-file line for a review's head: `Head: <full sha>`, or `Head: unknown (<why>)` (docs/review.md, "Verdict file"). */
export function headLine(h: { head: string | null; why?: NoHeadWhy }): string {
  return h.head ? `Head: ${h.head}` : `Head: unknown (${h.why ?? "head_unread"})`;
}

/** The verdict-file line for the suites a reviewer named: `suites: a (pass), b (fail)`; `none named by the pre-pr reviewer` for a `[pre-pr]` PASS without any; null otherwise. */
export function suitesLine(suites: readonly VerdictSuite[] | undefined, prePrPass: boolean): string | null {
  if (suites && suites.length > 0) return `suites: ${suites.map((s) => `${s.command} (${s.result})`).join(", ")}`;
  return prePrPass ? "suites: none named by the pre-pr reviewer" : null;
}

/** Appends the suites line (when given) and then the Head line as the last lines of an existing reviewer output file; false when the file is missing or not writable (it is never created). */
export function appendHeadLine(file: string, h: { head: string | null; why?: NoHeadWhy }, suites?: string | null): boolean {
  try {
    const cur = fs.readFileSync(file, "utf8");
    fs.appendFileSync(file, `${cur === "" || cur.endsWith("\n") ? "" : "\n"}${suites ? `${suites}\n` : ""}${headLine(h)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** What the last `Head:` line of a verdict file names: the sha, "unknown", or null with no such line. The last line wins: the reviewer's own text may quote one. */
export function lastHeadLine(text: string): string | null {
  let last: string | null = null;
  for (const m of text.matchAll(/^Head: (?:([0-9a-f]{40,64})|unknown(?: \([a-z_]+\))?)[ \t]*\r?$/gm)) last = m[1] ?? "unknown";
  return last;
}

/** `git rev-parse HEAD` in `cwd`; null on any failure. */
export function headOf(cwd: string): Promise<string | null> {
  return commitOf(cwd, "HEAD");
}

/** The commit `ref` names in `cwd`; null when it does not resolve (or looks like an option). */
export function commitOf(cwd: string, ref: string): Promise<string | null> {
  if (!ref || ref.startsWith("-")) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, timeout: HEAD_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      const sha = err ? "" : String(stdout).trim().toLowerCase();
      resolve(/^[0-9a-f]{40,64}$/.test(sha) ? sha : null);
    });
  });
}

function gitOut(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: HEAD_TIMEOUT_MS, windowsHide: true }, (err, stdout) => resolve(err ? "" : String(stdout).trim()));
  });
}

/** The checked-out branch name of `cwd`; "" when HEAD is detached or unreadable. */
function currentBranchOf(cwd: string): Promise<string> {
  return gitOut(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
}

/**
 * The commits of the remote branch a push of local `branch` lands on: `<branch>@{push}`, `origin/<branch>`, and the
 * upstream only when its branch name equals `branch` (an upstream of another name is the base, not the pushed head).
 */
async function remoteCounterparts(cwd: string, branch: string): Promise<string[]> {
  const merge = await gitOut(cwd, ["config", "--get", `branch.${branch}.merge`]);
  const upName = merge.startsWith("refs/heads/") ? merge.slice("refs/heads/".length) : merge;
  const refs = [`${branch}@{push}`, `origin/${branch}`, ...(upName === branch ? [`${branch}@{upstream}`] : [])];
  const out: string[] = [];
  for (const r of refs) {
    const sha = await commitOf(cwd, r);
    if (sha && !out.includes(sha)) out.push(sha);
  }
  return out;
}

/** Realpath of the git toplevel of `cwd`; null when it is not inside a work tree or cannot be read. */
export function toplevelOf(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: HEAD_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      const top = err ? "" : String(stdout).trim();
      if (!top) return resolve(null);
      try {
        resolve(fs.realpathSync.native(top));
      } catch {
        resolve(null);
      }
    });
  });
}

/** Directories a `subagent` launch may run in: the session cwd plus its own and each step's `cwd`, resolved. */
export function launchCwds(input: unknown, base: string): string[] {
  const out = new Set<string>([path.resolve(base)]);
  const visit = (v: unknown): void => {
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.cwd === "string" && o.cwd) out.add(path.resolve(base, o.cwd));
    for (const k of ["tasks", "chain", "parallel"]) if (Array.isArray(o[k])) for (const step of o[k] as unknown[]) visit(step);
  };
  visit(input);
  return [...out];
}

/** HEAD of each directory when a reviewer run starts (B-M4). */
export async function headsAt(cwds: readonly string[]): Promise<Map<string, string | null>> {
  return new Map(await Promise.all(cwds.map(async (c) => [c, await headOf(c)] as [string, string | null])));
}

/**
 * The head a review is recorded for: HEAD at run end, kept only when it equals HEAD at run start
 * in the same directory (a commit made while the reviewer ran was not reviewed); null otherwise.
 * A start map of one directory stands for the run's cwd when the reported cwd is spelled differently.
 */
export function reviewedHead(start: ReadonlyMap<string, string | null> | undefined, cwd: string, end: string | null): string | null {
  return reviewedHeadWhy(start, cwd, end).head;
}

/** Why a review carries no head (the `why` of {@link reviewedHeadWhy}). */
export type NoHeadWhy = "no_launch_head" | "cwd_unmatched" | "head_moved" | "head_unread";
const NO_HEAD_WHY: readonly NoHeadWhy[] = ["no_launch_head", "cwd_unmatched", "head_moved", "head_unread"];

/** The spellings of a directory a start map may key it by: resolved and real path, case-folded on win32 only. */
function spellings(dir: string): string[] {
  const out = new Set<string>([path.resolve(dir)]);
  try {
    out.add(fs.realpathSync.native(dir));
  } catch {
    // not readable: the resolved spelling stands
  }
  return [...out].map((p) => (process.platform === "win32" ? p.toLowerCase() : p));
}

/** The start entry of `cwd`: the key whose spelling matches (`exact`), else the only entry of a one-directory map. */
function startEntryOf(start: ReadonlyMap<string, string | null>, cwd: string): { key: string; head: string | null; exact: boolean } | null {
  const want = new Set(spellings(cwd));
  for (const [k, v] of start) if (spellings(k).some((p) => want.has(p))) return { key: k, head: v, exact: true };
  if (start.size === 1) {
    const [k, v] = [...start][0];
    return { key: k, head: v, exact: false };
  }
  return null;
}

/** The value a launch snapshot map (heads or trees) holds for `cwd`; null when none matches or it is unknown. */
export function startValueOf(start: ReadonlyMap<string, string | null> | undefined, cwd: string): string | null {
  return (start ? startEntryOf(start, cwd)?.head : null) ?? null;
}

/** {@link reviewedHead} with the reason for a null head. */
export function reviewedHeadWhy(start: ReadonlyMap<string, string | null> | undefined, cwd: string, end: string | null): { head: string | null; why?: NoHeadWhy } {
  if (!start) return { head: null, why: "no_launch_head" };
  const at = startEntryOf(start, cwd);
  if (!at) return { head: null, why: "cwd_unmatched" };
  if (!at.head) return { head: null, why: "no_launch_head" };
  if (!end) return { head: null, why: "head_unread" };
  return at.head === end ? { head: end } : { head: null, why: "head_moved" };
}

/** Working-tree snapshot (`snap`, commentonly.ts worktreeTree) of each directory when a reviewer run starts. */
export async function treesAt(cwds: readonly string[], snap?: (cwd: string) => Promise<string | null>): Promise<Map<string, string | null>> {
  return new Map(await Promise.all(cwds.map(async (c) => [c, snap ? await snap(c).catch(() => null) : null] as [string, string | null])));
}

/** The tree id of `commit` in `cwd`; null on any failure. */
function treeOfCommit(cwd: string, commit: string): Promise<string | null> {
  if (!/^[0-9a-f]+$/i.test(commit)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`], { cwd, timeout: HEAD_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      const sha = err ? "" : String(stdout).trim().toLowerCase();
      resolve(/^[0-9a-f]{40,64}$/.test(sha) ? sha : null);
    });
  });
}

/**
 * {@link reviewedHeadWhy}, and a moved head is kept when the end commit's tree id is exactly the working-tree
 * snapshot taken at launch (`trees`, same keys as `start`): the reviewer saw that content, so a commit of it
 * (made in the launch's own message, before the launch ran) leaves the verdict valid. Any failure to take or
 * compare the snapshot, or an entry that is not the run's own checkout, stays `head_moved`.
 */
export async function reviewedHeadVia(
  start: ReadonlyMap<string, string | null> | undefined,
  trees: ReadonlyMap<string, string | null> | undefined,
  cwd: string,
  end: string | null,
  treeOf: (cwd: string, commit: string) => Promise<string | null> = treeOfCommit,
): Promise<{ head: string | null; why?: NoHeadWhy; via?: "same_tree" }> {
  const r = reviewedHeadWhy(start, cwd, end);
  if (r.why !== "head_moved" || !start || !trees || !end) return r;
  try {
    const at = startEntryOf(start, cwd);
    const snap = at ? trees.get(at.key) : null;
    if (!at || !snap) return r;
    // a differently spelled cwd (single-entry fallback) counts only when it is the same checkout
    if (!at.exact) {
      const [a, b] = await Promise.all([toplevelOf(at.key), toplevelOf(cwd)]);
      if (!a || !b || a !== b) return r;
    }
    return (await treeOf(cwd, end)) === snap ? { head: end, via: "same_tree" } : r;
  } catch {
    return r;
  }
}

/**
 * The reviewed content of a run: `end` (work-tree id without `.workflow/` at the verdict) when the launch snapshot of the same checkout
 * (`start`, taken the same way) equals it, else undefined: a tree that changed while the reviewer ran never counts.
 */
export function reviewedTree(start: ReadonlyMap<string, string | null> | undefined, cwd: string, end: string | null): string | undefined {
  if (!start || !end) return undefined;
  const at = startEntryOf(start, cwd);
  return at && at.exact && at.head === end ? end : undefined;
}

/** Map set that drops the oldest entries past `max` (launch heads whose run end never arrives). */
export function capSet<K, V>(m: Map<K, V>, k: K, v: V, max = MAX_REVIEWS): void {
  m.delete(k);
  m.set(k, v);
  for (const old of m.keys()) {
    if (m.size <= max) break;
    m.delete(old);
  }
}

export function appendReview(list: ReviewRecord[], rec: ReviewRecord): void {
  if (rec.at === undefined) rec.at = Date.now();
  list.push(rec);
  if (list.length > MAX_REVIEWS) list.splice(0, list.length - MAX_REVIEWS);
}

/** Heads whose latest verdict is PASS. */
export function passHeads(list: readonly ReviewRecord[]): string[] {
  const last = new Map<string, Verdict>();
  for (const r of list) if (r.head) last.set(r.head, r.verdict);
  return [...last].filter(([, v]) => v === "pass").map(([h]) => h);
}

/** Checkouts whose latest verdict at a head is PASS (code reviews with a recorded checkout and head). */
export function passCheckouts(list: readonly ReviewRecord[]): { cwd: string; head: string }[] {
  const last = new Map<string, { cwd: string; head: string; verdict: Verdict }>();
  for (const r of list) if (r.head && r.cwd && r.kind !== "plan") last.set(`${r.cwd}\0${r.head}`, { cwd: r.cwd, head: r.head, verdict: r.verdict });
  return [...last.values()].filter((e) => e.verdict === "pass").map(({ cwd, head }) => ({ cwd, head }));
}

/**
 * Why the latest recorded verdict, a PASS, carries no head (`unknown` for a record restored without a reason); null when it
 * is not a headless PASS. The ledger's review gate takes such a PASS, the PR gate cannot, so a refusal names it.
 */
export function headlessPass(list: readonly ReviewRecord[]): string | null {
  const last = list.findLast((r) => r.kind !== "plan");
  return last && last.verdict === "pass" && last.head === null ? last.why ?? "unknown" : null;
}

/** Records of a persisted ceremony-state entry, validated field by field (bad ones dropped), newest MAX_REVIEWS kept. */
export function reviewsOfEntry(v: unknown): ReviewRecord[] {
  const out: ReviewRecord[] = [];
  if (!Array.isArray(v)) return out;
  for (const r of v as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || typeof r.role !== "string" || (r.verdict !== "pass" && r.verdict !== "fail")) continue;
    if (r.head !== null && !(typeof r.head === "string" && /^[0-9a-f]{40,64}$/.test(r.head))) continue;
    const sig = Array.isArray(r.sig) && r.sig.every((x) => typeof x === "string") ? (r.sig as string[]).slice(0, MAX_SIG) : null;
    const checked = r.suites === undefined ? null : checkVerdictCall({ verdict: "pass", suites: r.suites }, []); // the tool's own check; a bad list is dropped
    const suites = checked && "call" in checked ? checked.call.suites : undefined;
    const attach = attachRefsOf(r.attach);
    out.push({
      role: r.role,
      verdict: r.verdict,
      head: r.head as string | null,
      ...(typeof r.cwd === "string" && r.cwd ? { cwd: r.cwd } : {}),
      ...(r.head === null && NO_HEAD_WHY.includes(r.why as NoHeadWhy) ? { why: r.why as NoHeadWhy } : {}),
      ...(r.kind === "plan" || r.kind === "code" ? { kind: r.kind } : {}),
      ...(typeof r.state === "string" ? { state: r.state } : {}),
      ...(sig ? { sig } : {}),
      ...(typeof r.work === "number" && Number.isInteger(r.work) && r.work >= 0 ? { work: r.work } : {}),
      ...(Array.isArray(r.chase) && r.chase.every((x) => typeof x === "string") && r.chase.length > 0 ? { chase: (r.chase as string[]).slice(0, MAX_SIG) } : {}),
      ...(typeof r.seq === "number" && Number.isInteger(r.seq) && r.seq > 0 ? { seq: r.seq } : {}),
      ...(r.occasion === "item" || r.occasion === "pre-pr" ? { occasion: r.occasion } : {}),
      ...(typeof r.tree === "string" && /^[0-9a-f]{40,64}$/.test(r.tree) ? { tree: r.tree } : {}),
      ...(r.via === "same_tree" ? { via: "same_tree" as const } : {}),
      ...(r.withdrawn === true ? { withdrawn: true as const } : {}),
      ...(typeof r.at === "number" && Number.isFinite(r.at) ? { at: r.at } : {}),
      ...(typeof r.run === "string" && r.run && r.run.length <= 200 ? { run: r.run } : {}),
      ...(suites && suites.length > 0 ? { suites } : {}),
      ...(attach ? { attach } : {}),
      ...(Array.isArray(r.risk) && r.risk.length > 0 && r.risk.every((t) => typeof t === "string") ? { risk: (r.risk as string[]).slice(0, 20) } : {}),
    });
  }
  return out.slice(-MAX_REVIEWS);
}

/** Every `[pr_refused:<reason>]` a PR gate can name; `pr_alias`, `pr_compound`, `pr_config`, `checks_failed`, `repo_unmatched` and `repo_ambiguous` were only emitted by the removed shell gate and are kept for old traces. */
export const PR_REFUSALS = ["no_review", "stale_review", "head_unknown", "child", "pr_alias", "pr_compound", "pr_config", "checks_failed", "cwd_unreviewed", "cwd_stale", "repo_unmatched", "repo_ambiguous", "high_stakes_required", "high_stakes_failed", "attach_unreviewed", "attach_head_moved"] as const;
/** The reasons of the branch test; `cwd_unreviewed`, `cwd_stale` (pr_create {cwd}) come from the sibling-checkout rules. */
export type PrRefusal = "no_review" | "stale_review" | "head_unknown";

/** Arguments of a package PR tool that name the branch the pull request opens from (B-M7). */
export const PR_BRANCH_ARGS = ["head", "source_branch", "sourceBranch", "branch", "head_branch"];

/** The refs a PR tool call names (`owner:branch` reads as `branch`), else `HEAD`. */
export function prBranchRefs(input: Record<string, unknown>): string[] {
  const named = PR_BRANCH_ARGS.filter((k) => input[k] !== undefined && input[k] !== null && input[k] !== "").map((k) => input[k]);
  return named.length === 0 ? ["HEAD"] : named.map((v) => (typeof v === "string" ? v.split(":").pop() ?? "" : ""));
}

/**
 * The reviewed-head test for one branch argument: null when accepted, else the refusal with the shas it names.
 * The PASS may be the branch's local ref, its same-named remote branch (a push the local ref lags behind:
 * `@{push}`, `origin/<branch>`, the upstream when it has that name). A reviewed
 * local ref whose same-named remote branch is another, unreviewed commit is refused (B-M3). An upstream of
 * another name (the base) neither refuses nor accepts.
 */
async function headRefusal(cwd: string, ref: string, reviewed: readonly string[]): Promise<{ reason: PrRefusal; passed: string; head: string } | null> {
  const head = await commitOf(cwd, ref);
  if (!head) return { reason: "head_unknown", passed: "", head: "" };
  const branch = ref === "HEAD" ? await currentBranchOf(cwd) : ref;
  const remotes = branch ? await remoteCounterparts(cwd, branch) : [];
  const unreviewed = remotes.find((s) => !reviewed.includes(s));
  if (reviewed.includes(head) && unreviewed) return { reason: "stale_review", passed: head, head: unreviewed };
  if ([head, ...remotes].some((s) => reviewed.includes(s))) return null;
  return { reason: reviewed.length === 0 ? "no_review" : "stale_review", passed: reviewed[reviewed.length - 1] ?? "", head };
}

/**
 * The SHA test for a PR tool call: each branch argument (`owner:branch`
 * reads as `branch`), else workspace HEAD, against the reviewed heads. A branch argument that does
 * not resolve in the workspace refuses (head_unknown).
 */
export async function prToolRefusal(cwd: string, reviewed: readonly string[], input: Record<string, unknown> = {}, headless: string | null = null): Promise<{ reason: PrRefusal; message: string } | null> {
  const refs = prBranchRefs(input);
  for (const ref of refs) {
    const f = await headRefusal(cwd, ref, reviewed);
    if (!f) continue;
    const unbound = `the latest reviewer PASS carries no commit (${headless}: HEAD changed while the reviewer ran, or its launch directory or checkout could not be matched or read), so it cannot open the gate`;
    const why = { no_review: headless ? unbound : "no reviewer PASS is recorded in this session", stale_review: headless ? unbound : `the recorded reviewer PASS is for another commit than this head (PASS ${f.passed}, head ${f.head})`, head_unknown: "the head could not be resolved in the workspace" }[f.reason];
    return { reason: f.reason, message: `pi-foreman: pull request creation refused [pr_refused:${f.reason}]: ${why}. Run a reviewer on this head (in the checkout the pull request comes from), then retry.` };
  }
  return null;
}

/** PR-creating package tool: a pr / mr / pull_request / merge_request name part (snake, kebab or camelCase) plus create or open. */
export function isPrToolName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join("_");
  return /(^|_)(pr|mr|pull_?request|merge_?request)(_|$)/.test(words) && /(create|open)/.test(words);
}

/**
 * The PR gate for a PR-creating tool call: children never, the review test when ceremony.reviewBeforePr is on.
 * `checkout` (pr_create {cwd}): a checkout other than the session's opens only with a counting reviewer PASS recorded for exactly that
 * checkout (`records`, matched by realpath of the git toplevel) at its current HEAD; the branch test then runs there against that checkout's PASS heads alone.
 */
export async function prGateRefusal(g: { tool: string; isChild: boolean; gateOn: boolean; reviewed: readonly string[]; cwd: string; input?: Record<string, unknown>; headless?: string | null; checkout?: { cwd: string; records: readonly ReviewRecord[]; rejected?: (top: string) => string | null }; highStakes?: HighStakesGate }): Promise<{ reason: string; message: string } | null> {
  if (g.isChild) return { reason: "child", message: `pi-foreman: ${g.tool} refused [pr_refused:child]: children may not create pull requests. Report back and let the foreman do it after a review.` };
  if (!g.gateOn) return null;
  if (g.checkout) return siblingRefusal(g.cwd, g.checkout.cwd, g.checkout.records, g.input ?? {}, g.reviewed, g.headless ?? null, g.highStakes, g.checkout.rejected);
  const refused = await prToolRefusal(g.cwd, g.reviewed, g.input ?? {}, g.headless ?? null);
  return refused ?? (g.highStakes ? g.highStakes(null, await prHeads(g.cwd, g.input ?? {})) : null);
}

/**
 * The high-stakes test of the PR gate (highstakes.ts prRefusal), run after the head test passed: `scope` is the checkout the pull request comes from
 * (a sibling `pr_create {cwd}`), null for the session's own checkout; `heads` are the commits the call opens from.
 */
export type HighStakesGate = (scope: string | null, heads: readonly string[]) => Promise<{ reason: string; message: string } | null>;

/** The commits the branch arguments of a PR tool call name (workspace HEAD without one), unresolvable ones left out. */
async function prHeads(cwd: string, input: Record<string, unknown>): Promise<string[]> {
  const refs = prBranchRefs(input);
  const out: string[] = [];
  for (const ref of refs) {
    const sha = await commitOf(cwd, ref);
    if (sha) out.push(sha);
  }
  return out;
}

/** The sibling-checkout test of {@link prGateRefusal}: `dir` is the requested checkout, `session` the session's own. */
async function siblingRefusal(session: string, dir: string, records: readonly ReviewRecord[], input: Record<string, unknown>, reviewed: readonly string[], headless: string | null, hs?: HighStakesGate, rejected?: (top: string) => string | null): Promise<{ reason: string; message: string } | null> {
  const refuse = (reason: string, why: string) => ({ reason, message: `pi-foreman: pull request creation refused [pr_refused:${reason}]: ${why}.` });
  const top = await toplevelOf(dir);
  if (!top) return refuse("cwd_unreviewed", `cwd ${dir} is not inside a git checkout; pr_create {cwd} takes a checkout a reviewer ran in`);
  if (top === (await toplevelOf(session))) return (await prToolRefusal(session, reviewed, input, headless)) ?? (hs ? hs(null, await prHeads(session, input)) : null);
  const mine = records.filter((r) => r.cwd === top);
  const heads = passHeads(mine);
  if (heads.length === 0) return refuse("cwd_unreviewed", `no reviewer PASS is recorded for the checkout ${top}${rejected?.(top) ? ` (${rejected(top)})` : ""}. Run a reviewer with cwd ${top} on its head, then retry pr_create {cwd}`);
  const cur = await commitOf(top, "HEAD");
  if (!cur || !heads.includes(cur)) return refuse("cwd_stale", `the recorded reviewer PASS for ${top} is for another commit than its HEAD (PASS ${heads[heads.length - 1]}, HEAD ${cur ?? "unreadable"}). Run a reviewer with cwd ${top} on the current head, then retry pr_create {cwd}`);
  return (await prToolRefusal(top, heads, input)) ?? (hs ? hs(top, [...new Set([cur, ...(await prHeads(top, input))])]) : null);
}

/** One line for the review panel block when the PR's checks failed ("" otherwise). */
export function checksLine(c: { failed: { name: string; phase?: string }[]; pending: unknown[]; summary: string } | null): string {
  // a gate check and a check that does not count (tools.prPhases) never make the line: the summary counts phase 1 only
  if (!c || !Array.isArray(c.failed) || c.failed.filter((f) => !f?.phase).length === 0) return "";
  return `PR checks: ${c.summary}. Failed checks block a merge; fix them before asking for review again.`;
}
