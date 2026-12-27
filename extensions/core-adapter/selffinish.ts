// Self-finish of a child foreman session whose watched PR was merged (docs/close.md#self-finish-on-merge).
//
// Each PR gets its own verified-merge fact (MERGED, head ref == the target branch, head commit == the local tip).
// selfclean checks and archives each distinct worktree. A refusal keeps that worktree, not the others.
// One detached process waits for Pi to exit, rechecks and removes the passing targets in order, and writes their outcomes.
// No remote branch deletion.
import { spawn as nodeSpawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanArchivePath, cleanArchiveText, disposableArchiveSummary } from "./archive-report.ts";
import type { CloseReport, SelfFinish } from "./close.ts";
import type { SafeOpOutcome } from "./safeops.ts";
import type { PrKey } from "./prhost.ts";

export const CLEANUP_FILE = "cleanup.json";
export const ARCHIVE_DIR = "workflow";

export interface SelfFinishDeps {
  /** The worktree (the session's cwd) and the handoff dir. */
  cwd: string;
  handoff: string;
  sessionId: string;
  stateDir: string;
  /** A pr_status of this PR. */
  status: (n: number) => Promise<SafeOpOutcome>;
  /** `git <args>` in `dir` (default: the session's cwd); stdout trimmed, null on any failure. */
  git: (args: string[], dir?: string) => Promise<string | null>;
  /** The session's start (epoch ms): files older than it in the main worktree's `.workflow/` are not archived. */
  sinceMs?: number;
  /** scripts/foreman_close.py through the Python runner (the check); the stdout JSON. */
  closeScript: (args: string[]) => Promise<string>;
  /** Worktrees recorded in this session's manifest, including removed entries. */
  manifestWorktrees?: () => readonly Worktree[];
  /** The handovers of this close report, for naming only. */
  handover?: CloseReport["handover"];
  /** Detached start of `foreman_close.py selfclean ...` (the cleanup). */
  spawnCleanup: (args: string[]) => void;
  pid: number;
  trusted: boolean;
}

/** The verified-merged fact: the head commit when PR `n` is MERGED, its head ref is `branch` and its head commit is `tip`; else why not. */
export async function verifyMerged(status: SelfFinishDeps["status"], n: number, branch: string, tip: string): Promise<{ sha: string } | { why: string }> {
  const o = await status(n);
  if (o.kind !== "ran") return { why: "pr_status failed" };
  const r = o.result;
  if (r.state !== "merged") return { why: `PR #${n} is not merged` };
  if (r.headRefName !== branch) return { why: `PR #${n} head ref is not ${branch}` };
  if (r.headSha !== tip) return { why: `PR #${n} head commit is not the local tip` };
  return { sha: tip };
}

/** Each host lookup of verifiedMergeFor gets this long, so a hung host does not stall the tool. */
export const VERIFY_LOOKUP_TIMEOUT_MS = 20_000;

export interface VerifyLookupDeps {
  /** `pr_find` or `pr_status` for the worktree at the cwd the caller bound, with a timeout. */
  run: (op: "pr_find" | "pr_status", args: Record<string, unknown>, timeoutMs: number) => Promise<SafeOpOutcome>;
  /** `git <args>` in the worktree; stdout trimmed, null on any failure. */
  git: (args: string[]) => Promise<string | null>;
}

/**
 * The verified-merged fact for the worktree's branch (the same fact the session close uses): finds the branch's PRs and
 * returns `{sha, branch}` for the first merged one that verifyMerged accepts; undefined when detached, no PR, or on any failure.
 */
export async function verifiedMergeFor(d: VerifyLookupDeps): Promise<{ sha: string; branch: string } | undefined> {
  try {
    const branch = await d.git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const tip = await d.git(["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (!branch || !tip) return undefined;
    const found = await d.run("pr_find", { head: branch, state: "all" }, VERIFY_LOOKUP_TIMEOUT_MS);
    if (found.kind !== "ran" || !Array.isArray(found.result.prs)) return undefined;
    for (const pr of found.result.prs as Record<string, unknown>[]) {
      if (pr.state !== "merged" || pr.headRefName !== branch || typeof pr.number !== "number") continue;
      const fact = await verifyMerged((n) => d.run("pr_status", { number: n }, VERIFY_LOOKUP_TIMEOUT_MS), pr.number, branch, tip);
      if ("sha" in fact) return { sha: fact.sha, branch };
    }
  } catch {
    // no fact: the removal behaves as without it
  }
  return undefined;
}

export interface Worktree {
  path: string;
  /** Short branch name; null when detached. */
  branch: string | null;
}

/** `git worktree list --porcelain`: the first entry is the main worktree. */
export function parseWorktrees(text: string | null): Worktree[] {
  const out: Worktree[] = [];
  for (const block of (text ?? "").split(/\r?\n\r?\n/)) {
    let wt: Worktree | null = null;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) wt = { path: line.slice("worktree ".length), branch: null };
      else if (wt && line.startsWith("branch refs/heads/")) wt.branch = line.slice("branch refs/heads/".length);
    }
    if (wt) out.push(wt);
  }
  return out;
}

/** The same directory: real path, separators and (Windows) case folded. */
export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

function pathKey(p: string): string {
  let r = path.resolve(p);
  try {
    r = fs.realpathSync.native(r);
  } catch {
    // not on disk: compare the resolved text
  }
  return process.platform === "win32" ? r.replace(/\\/g, "/").toLowerCase() : r;
}

/** Worktrees of this session, including those already removed. Dropped paths are not part of the close report. */
export function readCleanupWorktrees(stateDir: string, sessionId: string): Worktree[] {
  const sid = sessionId.replace(/[^A-Za-z0-9_-]/g, "");
  if (!sid) return [];
  try {
    const m = JSON.parse(fs.readFileSync(path.join(stateDir, "sessions", sid, "manifest.json"), "utf8")) as { entries?: unknown; dropped?: unknown };
    if (!Array.isArray(m.entries)) return [];
    const dropped = new Set((Array.isArray(m.dropped) ? m.dropped : []).filter((p): p is string => typeof p === "string" && path.isAbsolute(p)).map(pathKey));
    return m.entries.flatMap((e: { kind?: unknown; path?: unknown; branch?: unknown } | null) => (
      e?.kind === "worktree" && typeof e.path === "string" && path.isAbsolute(e.path) && !dropped.has(pathKey(e.path))
        ? [{ path: e.path, branch: typeof e.branch === "string" && e.branch ? e.branch : null }] : []
    ));
  } catch {
    return [];
  }
}

/** `d` is `k` or below it; only a separator valid on the platform counts (on POSIX a `\` is a name character). */
export function isInside(d: string, k: string): boolean {
  return d === k || d.startsWith(k + "/") || (process.platform === "win32" && d.startsWith(k + "\\"));
}

/** The worktree of the list that contains `dir` (the longest match, so a linked worktree below the main checkout wins); null when none does. */
export function worktreeRoot(dir: string, wts: Worktree[]): string | null {
  const d = pathKey(dir);
  let best: string | null = null;
  let bestLen = -1;
  for (const w of wts) {
    const k = pathKey(w.path).replace(/[\\/]+$/, "");
    if (isInside(d, k) && k.length > bestLen) {
      best = w.path;
      bestLen = k.length;
    }
  }
  return best;
}

const ACTIONS: Record<string, string> = {
  worktree_dirty: "the user commits or discards the changes in it",
  ignored_files: "the user copies or deletes the ignored files named here",
  not_merged: "the user waits until the PR is merged",
  "no verified merge for this worktree": "the user checks that the PR was merged and its head ref and commit match this worktree",
};

/** Reasons for which the worktree and the branch are never removed: nothing for the owner to do. */
const NEVER = new Set(["default_branch", "main_worktree"]);

const PRECONDITIONS = "reads the cleanup preconditions in docs/close.md before removing anything";

/** The line for a cleanup that does not start: names the real worktree and branch, says what the owner does. */
function stays(target: string, branch: string, reason: string, named = ""): string {
  const head = `cleanup: not started (${cleanArchiveText(reason)}${named}); worktree ${cleanArchiveText(target)} and branch ${cleanArchiveText(branch)} stay: `;
  if (NEVER.has(reason)) return `${head}this worktree and branch are never removed; there is nothing for the user to do with them`;
  if (!Object.hasOwn(ACTIONS, reason)) return `${head}the user ${PRECONDITIONS}`;
  return `${head}${ACTIONS[reason]}, then ${PRECONDITIONS}`;
}

/** `: a, b, c, +N more` for the ignored files a check answer names, else nothing. */
function namedFiles(out: CheckOut): string {
  if (out.reason !== "ignored_files" || !Array.isArray(out.files)) return "";
  const names = out.files.filter((x): x is string => typeof x === "string").slice(0, 3).map(cleanArchivePath);
  if (!names.length) return "";
  const more = typeof out.filesMore === "number" && Number.isFinite(out.filesMore) && out.filesMore > 0 ? Math.floor(out.filesMore) : 0;
  return `: ${[...names, ...(more ? [`+${more} more`] : [])].join(", ")}`;
}

interface CheckOut { ok?: unknown; reason?: unknown; files?: unknown; filesMore?: unknown; archived?: unknown; special?: unknown; archivedCwd?: unknown; leftOut?: unknown; remoteBranch?: unknown; sessionCwdArchive?: unknown }

/** Keep the existing archive lines and report disposable omissions separately. */
function archiveLines(out: CheckOut, archive: string, removing = false): string[] {
  const lines: string[] = [];
  if (typeof out.archived === "number" && out.archived > 0) {
    const k = typeof out.special === "number" && Number.isFinite(out.special) && out.special > 0 ? Math.floor(out.special) : 0;
    lines.push(`workflow archive: ${cleanArchiveText(archive)} (${out.archived} files${k ? `, ${k} sockets or pipes not copied` : ""})`);
  }
  if (typeof out.archivedCwd === "number" && out.archivedCwd > 0) lines.push(`workflow archive (session cwd): ${cleanArchiveText(path.join(path.dirname(archive), "workflow-cwd"))} (${out.archivedCwd} files)`);
  const left = Array.isArray(out.leftOut) ? out.leftOut.filter((x): x is string => typeof x === "string").map(cleanArchiveText) : [];
  if (left.length) lines.push(`workflow archive left out: ${left.join("; ")}`);
  const disposable = disposableArchiveSummary(out, removing);
  if (disposable) lines.push(`workflow archive: ${disposable}`);
  const cwdDisposable = disposableArchiveSummary(out.sessionCwdArchive, false);
  if (cwdDisposable) lines.push(`workflow archive (session cwd): ${cwdDisposable}`);
  return lines;
}

interface Removal { worktree: string; branch: string; sha: string | null; out: string }
interface TargetFinish {
  lines: string[];
  checked?: Worktree;
  archive?: string;
  args?: string[];
  duplicate?: boolean;
  namedPath?: string;
  alreadyRemoved?: boolean;
  statusThrew?: boolean;
}

const removalLine = (r: Removal): string => `cleanup: worktree ${cleanArchiveText(r.worktree)} and branch ${cleanArchiveText(r.branch)} are removed after this session exits (result: ${cleanArchiveText(r.out)})`;

function removalArgs(d: SelfFinishDeps, r: Removal): string[] {
  return ["selfclean", "--ws", r.worktree, "--branch", r.branch, "--state", d.stateDir, "--session", d.sessionId, ...(r.sha ? ["--verified-merged", r.sha] : []), ...(d.trusted ? ["--trusted-project"] : []), "--exempt-workflow", "--wait-pid", String(d.pid), "--out", r.out];
}

/** A keyed PR may be looked up by number only in its own repository. An unknown repository matches none. */
export function mergeCleanupPrs(created: readonly PrKey[], fallback: number, repo: Pick<PrKey, "host" | "repo"> | null): { numbers: number[]; skipped: PrKey[] } {
  if (!created.length) return { numbers: [fallback], skipped: [] };
  const numbers: number[] = [];
  const skipped: PrKey[] = [];
  for (const k of created) {
    if (repo && k.host.toLowerCase() === repo.host.toLowerCase() && k.repo.toLowerCase() === repo.repo.toLowerCase()) numbers.push(k.n);
    else skipped.push(k);
  }
  return { numbers, skipped };
}

/** Resolve the close's own repository only for keyed PRs, never for the legacy number-only fallback. */
export async function selfFinishForClose(d: SelfFinishDeps, fallback: number, created: readonly PrKey[], repoFor: () => Promise<Pick<PrKey, "host" | "repo"> | null>): Promise<SelfFinish> {
  const repo = created.length ? await repoFor() : null;
  const { numbers, skipped } = mergeCleanupPrs(created, fallback, repo);
  const fin = await selfFinish(d, created.length ? numbers : fallback);
  if (skipped.length) {
    fin.kept = true;
    fin.prs ??= numbers;
    for (const k of skipped) fin.lines.push(`PR ${k.host}/${k.repo}#${k.n}: worktree not checked (${repo ? "another repository" : "this session's repository could not be verified"}); the user checks in the PR's repository and ${PRECONDITIONS}`);
  }
  return fin;
}

/** Report each target, then start a single detached cleanup for the ones that passed. */
export async function selfFinish(d: SelfFinishDeps, pr: number | readonly number[]): Promise<SelfFinish> {
  const keyed = typeof pr !== "number";
  const numbers = keyed ? pr : [pr];
  if (!numbers.length && !d.manifestWorktrees) return { lines: [] };
  const manifest = d.manifestWorktrees?.() ?? [];
  const batch = numbers.length > 1;
  const checked = new Map<string, { target: Worktree; archive?: string; removing: boolean }>();
  const named = new Set<string>();
  const lines: string[] = [];
  let args: string[] = [];
  let kept = false;
  let statusThrew = false;
  for (const n of numbers) {
    const result = await checkTarget(d, n, args, keyed, manifest, named, batch ? checked : undefined);
    const { checked: target, archive, duplicate, namedPath, alreadyRemoved } = result;
    statusThrew ||= result.statusThrew === true;
    if (result.args) args = result.args;
    if (target) checked.set(pathKey(target.path), { target, archive, removing: !!result.args });
    const reported = namedPath ?? target?.path;
    if (reported) named.add(pathKey(reported));
    if (!result.args && !duplicate && !alreadyRemoved) kept = true;
    if (batch && result.lines.length > 1) lines.push(`PR #${n}:`, ...result.lines);
    else if (batch && result.lines.length) lines.push(`PR #${n}: ${result.lines[0]}`);
    else lines.push(...result.lines);
  }
  if ((batch || statusThrew) && !checked.size) {
    // No target was checked, but still save the round's own notes.
    const wts = parseWorktrees(await d.git(["worktree", "list", "--porcelain"]));
    const root = worktreeRoot(d.cwd, wts) ?? d.cwd;
    const branch = await d.git(["symbolic-ref", "--short", "-q", "HEAD"]);
    lines.push(...(await snapshotOnly(d, root, branch ?? "HEAD")).lines);
  }
  if (d.manifestWorktrees) {
    // These are report lines only. The targets and the removal arguments were fixed above.
    const wts = parseWorktrees(await d.git(["worktree", "list", "--porcelain"]));
    const root = worktreeRoot(d.cwd, wts);
    const own = root ? wts.slice(1).find((w) => samePath(root, w.path)) : undefined;
    const handovers = new Map(d.handover?.map(({ path, reason }) => [pathKey(path), reason]));
    const absent: string[] = [];
    for (const w of own ? [...manifest, own] : manifest) {
      const key = pathKey(w.path);
      if (named.has(key)) continue;
      named.add(key);
      const p = cleanArchiveText(w.path);
      const reason = handovers.get(key);
      if (!fs.existsSync(w.path)) absent.push(p);
      else if (reason === undefined) lines.push(`worktree ${p} stays (not checked)`);
      else if (w.branch) lines.push(`worktree ${p} and branch ${cleanArchiveText(w.branch)} stay (${cleanArchiveText(reason)})`);
      else lines.push(`worktree ${p} stays (${cleanArchiveText(reason)})`);
    }
    if (absent.length) lines.push(`no longer on disk: ${absent.join(", ")}`);
  }
  const archives = [...checked.values()].map(({ target }) => target);
  const resultTarget = (file: string) => {
    const root = worktreeRoot(file, archives);
    return root ? checked.get(pathKey(root)) : undefined;
  };
  return {
    lines,
    kept,
    // An empty list suppresses CloseFlow's reply heading based on the remembered merge.
    ...(batch ? { prs: [...numbers] } : statusThrew ? { prs: [] } : {}),
    ...(args.length ? { spawn: () => d.spawnCleanup(args), keepResult: (file: string) => {
      const hit = resultTarget(file);
      return hit?.removing ? keepResult(file, hit.target.path, d.handoff) : file;
    } } : {}),
    ...(keyed || args.length ? { refreshArchive: (file: string) => {
      const hit = resultTarget(file);
      if (hit?.archive) refreshArchive(file, hit.target.path, hit.archive);
    } } : {}),
  };
}

async function checkTarget(d: SelfFinishDeps, n: number, previous: string[], keyed: boolean, manifest: readonly Worktree[], named: ReadonlySet<string>, checked?: ReadonlyMap<string, unknown>): Promise<TargetFinish> {
  const batch = checked !== undefined;
  let status: SafeOpOutcome | null = null;
  try {
    status = await d.status(n);
  } catch {
    // A thrown lookup must not fall through to the cwd branch, even for a number-only close.
  }
  const pr = status?.kind === "ran" ? status.result : null;
  const headRef = typeof pr?.headRefName === "string" && pr.headRefName ? pr.headRefName : null;
  if (status === null || (batch && !headRef)) {
    const head = batch ? "the PR head branch" : `the head branch of PR #${n}`;
    return { lines: [`cleanup: not started (could not determine ${head}); the user checks the PR and ${PRECONDITIONS}`], statusThrew: status === null };
  }
  const baseRef = typeof pr?.baseRef === "string" && pr.baseRef ? pr.baseRef : null;
  const cwdBranch = await d.git(["symbolic-ref", "--short", "-q", "HEAD"]);
  const wts = parseWorktrees(await d.git(["worktree", "list", "--porcelain"]));
  const root = worktreeRoot(d.cwd, wts);
  if (!root) {
    const snap = batch ? [] : (await snapshotOnly(d, d.cwd, cwdBranch ?? headRef ?? "HEAD")).lines;
    return { lines: [...snap, `cleanup: not started (the session cwd ${cleanArchiveText(d.cwd)} is in no worktree of this repository); nothing is removed; the user ${PRECONDITIONS}`] };
  }
  let target = root;
  let branch = cwdBranch;
  if (headRef && cwdBranch !== headRef) {
    const w = wts.find((x) => x.branch === headRef);
    branch = headRef;
    if (!w) {
      const removed = manifest.find((m) => m.branch === headRef && !fs.existsSync(m.path));
      if (removed) {
        if (named.has(pathKey(removed.path))) return { lines: [], duplicate: true };
        const snap = batch ? [] : (await snapshotOnly(d, root, cwdBranch ?? headRef)).lines;
        return { lines: [...snap, `cleanup: worktree ${cleanArchiveText(removed.path)} is already removed`], namedPath: removed.path, alreadyRemoved: true };
      }
      const headLabel = cleanArchiveText(headRef);
      if (batch) return { lines: [`head branch ${headLabel} is not checked out in a worktree of this repository; nothing is removed; the user checks the branch location before removing anything`] };
      const lines = [`merged fact: not verified (PR #${n} head branch ${headLabel} is not checked out in a worktree of this repository)`];
      const snap = await snapshotOnly(d, root, cwdBranch ?? headRef);
      const rootLabel = cleanArchiveText(root);
      // the check's reason describes the branch checked out in root; with a detached root there is none
      const kept = samePath(root, wts[0].path)
        ? `worktree ${rootLabel} is the main checkout and is never removed; branch ${headLabel} is checked out in no worktree and nothing is done with it; there is nothing for the user to do with them`
        : cwdBranch !== null && NEVER.has(snap.reason ?? "")
        ? `worktree ${rootLabel} and branch ${cleanArchiveText(cwdBranch)} are never removed; branch ${headLabel} is checked out in no worktree and nothing is done with it; there is nothing for the user to do with them`
        : `worktree ${rootLabel} stays; branch ${headLabel} is checked out in no worktree and nothing is done with it; the user ${PRECONDITIONS}`;
      lines.push(...snap.lines, `cleanup: not started; nothing is removed: ${kept}`);
      return { lines, namedPath: root };
    }
    target = w.path;
  }
  const targetLabel = cleanArchiveText(target);
  if (checked?.has(pathKey(target))) return { lines: [`worktree ${targetLabel} was already checked for another merged PR`], duplicate: true };
  const found: Worktree = { path: target, branch };
  const slot = (checked?.size ?? 0) + 1;
  const archive = path.join(d.handoff, slot === 1 ? ARCHIVE_DIR : `workflow-${slot}`);
  const isMain = samePath(target, wts[0].path);
  if (!branch) {
    if (isMain) {
      const snap = (await snapshotOnly(d, root, "HEAD")).lines;
      return { lines: [...snap, `cleanup: not started (worktree ${targetLabel} is the main checkout and has no branch checked out); nothing is removed: worktree ${targetLabel} is never removed; there is nothing for the user to do with it`] };
    }
    return { lines: [`cleanup: not started (the worktree ${targetLabel} has no branch checked out); nothing is removed: worktree ${targetLabel} stays; the user checks out the round's branch in it, then ${PRECONDITIONS}`], namedPath: target };
  }
  const branchLabel = cleanArchiveText(branch);
  const lines: string[] = [];
  if (isMain || branch === baseRef) {
    const why = isMain ? `worktree ${targetLabel} is the main checkout` : `branch ${branchLabel} is the base branch of PR #${n}`;
    const kept = isMain
      ? `worktree ${targetLabel} is the main checkout and is never removed; branch ${branchLabel} stays while it is checked out there; there is nothing for the user to do with them`
      : `worktree ${targetLabel} stays and branch ${branchLabel} is the PR base branch and is kept; there is nothing for the user to do with the branch`;
    const snap = await snapshotOnly(d, batch ? target : root, branch, archive, batch && slot === 1 ? root : undefined);
    return { lines: [...snap.lines, `cleanup: not started (${why}); nothing is removed: ${kept}`], checked: found, ...(snap.archived && (batch || samePath(target, root)) ? { archive } : {}) };
  }
  const tip = await d.git(["rev-parse", "--verify", "HEAD"], samePath(target, root) ? undefined : target);
  if (!tip) return { lines: [`cleanup: not started (the worktree ${targetLabel} has no commit checked out); nothing is removed: worktree ${targetLabel} and branch ${branchLabel} stay; the user commits the round's work in it; a later close then checks it again`], checked: found };
  const fact = await verifyMerged(async () => status, n, branch, tip);
  if ("why" in fact) lines.push(`merged fact: not verified (${cleanArchiveText(fact.why)})${keyed ? "" : "; only a branch merged into the base is removed"}`);
  const common = ["selfclean", "--ws", target, "--branch", branch, "--state", d.stateDir, "--session", d.sessionId, ...("sha" in fact ? ["--verified-merged", fact.sha] : []), ...(d.trusted ? ["--trusted-project"] : [])];
  let out: CheckOut = {};
  try {
    out = (JSON.parse(await d.closeScript([...common, "--archive", archive, ...(slot === 1 ? ["--session-cwd", root] : []), ...since(d)])) as CheckOut | null) ?? { reason: "the check did not answer" };
  } catch {
    out = { reason: "the check did not answer" };
  }
  const outFile = path.join(d.handoff, slot === 1 ? CLEANUP_FILE : `cleanup-${slot}.json`);
  const removal: Removal = { worktree: target, branch, sha: "sha" in fact ? fact.sha : null, out: outFile };
  const args = previous.length ? [...previous, "--also", JSON.stringify(removal)] : removalArgs(d, removal);
  // Allow for libuv doubling quotes/backslashes in the structured arguments, plus the runner's prefix,
  // within CreateProcessW's 32767 UTF-16 units. Don't promise to remove a target we cannot pass to it.
  const tooLong = batch && process.platform === "win32" && args.reduce((len, a) => len + 2 * a.length + 3, 0) > 24_000;
  const reason = out.ok !== true ? (typeof out.reason === "string" && out.reason ? out.reason : "refused")
    : keyed && !removal.sha ? "no verified merge for this worktree"
    : tooLong ? "the detached command would exceed the Windows argument limit" : "";
  lines.push(...archiveLines(out, archive, !reason));
  if (reason) {
    lines.push(stays(target, branch, reason, namedFiles(out)));
    return { lines, checked: found, ...(typeof out.archived === "number" && out.archived > 0 ? { archive } : {}) };
  }
  if (typeof out.remoteBranch === "string") lines.push(`kept: remote branch ${branchLabel} (enable delete head branch on merge)`);
  return { lines: [...lines, removalLine(removal)], checked: found, archive, args };
}

/**
 * The close's own result file (inside `<target>/.workflow/`) after it was appended to: copied over its copy in the `.workflow/` archive, so the
 * archive holds the final bytes. Any other file, a link, or a destination that is a link: left alone.
 */
export function refreshArchive(file: string, target: string, archive: string): void {
  const wf = path.join(target, ".workflow");
  if (!isInside(pathKey(file), pathKey(wf)) || pathKey(file) === pathKey(wf)) return;
  if (!fs.lstatSync(file).isFile()) return;
  const root = path.resolve(archive);
  const dest = path.join(root, path.relative(pathKey(wf), pathKey(file)));
  for (let p = dest; ; p = path.dirname(p)) {
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    if (p === root) break;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(file, dest);
}

/**
 * A result file inside the worktree that is about to be removed: copy it into the handoff dir under a name that is not taken
 * (its own basename, then `-2`, `-3`, ...; never an existing file) and return the copy's path. Any other file: returned as is.
 */
export function keepResult(file: string, target: string, handoff: string): string {
  if (!isInside(pathKey(file), pathKey(target))) return file;
  const ext = path.extname(file);
  const stem = path.basename(file, ext);
  for (let i = 1; ; i++) {
    const copy = path.join(handoff, `${stem}${i === 1 ? "" : `-${i}`}${ext}`);
    if (/[\r\n]/.test(copy)) throw new Error("the handoff path has a line break");
    try {
      fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
      return copy;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || i >= 1000) throw err;
    }
  }
}

const since = (d: SelfFinishDeps): string[] => (d.sinceMs === undefined ? [] : ["--since", String(d.sinceMs / 1000)]);

/** The snapshot of the session's own cwd when no worktree is a target or the cleanup is refused up front (the answer's ok is ignored: nothing is removed). */
async function snapshotOnly(d: SelfFinishDeps, ws: string, branch: string, archive = path.join(d.handoff, ARCHIVE_DIR), cwd?: string): Promise<{ lines: string[]; reason?: string; archived?: boolean }> {
  try {
    const out = JSON.parse(await d.closeScript(["selfclean", "--ws", ws, "--branch", branch, "--state", d.stateDir, "--session", d.sessionId, ...(d.trusted ? ["--trusted-project"] : []), "--archive", archive, ...(cwd ? ["--session-cwd", cwd] : []), ...since(d)])) as CheckOut;
    return { lines: archiveLines(out, archive), reason: typeof out.reason === "string" ? out.reason : undefined, archived: typeof out.archived === "number" && out.archived > 0 };
  } catch {
    return { lines: [] };
  }
}

/** Start `cmd args` detached (own process group, no stdio, unref'd): it outlives this process on Linux, macOS and Windows. */
export function spawnDetached(cmd: string, args: string[], cwd: string, spawn: typeof nodeSpawn = nodeSpawn): void {
  const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true, cwd });
  child.on?.("error", () => undefined);
  child.unref();
}
