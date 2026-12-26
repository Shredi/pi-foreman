// Self-finish of a child foreman session whose watched PR was merged (docs/close.md#self-finish-on-merge).
//
// The close sequence (close.ts, any source, after a remembered merge) calls selfFinish() after the result file and the report: one pr_status
// decides the verified-merged fact (MERGED, head ref == the target worktree's branch, head commit == the local tip). The target
// is the session's worktree when its branch is the PR head ref, else the worktree of `git worktree list` that has the head ref
// checked out (never the main worktree, never the base branch). `.workflow/` is archived into `<handoff>/workflow/`, and
// scripts/foreman_close.py `selfclean` checks every worktree precondition in this
// session (a refusal is a line for result.md and the parent, nothing is spawned). Only when all pass, the close flow's very
// last step runs the returned `spawn`: a detached python process that waits for this pi process to exit, then removes the
// worktree and the local branch and writes `<handoff>/cleanup.json`. No remote delete: a remote head branch that still
// exists is only listed (`kept:`).
import { spawn as nodeSpawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanArchivePath, disposableArchiveSummary } from "./archive-report.ts";
import type { SelfFinish } from "./close.ts";
import type { SafeOpOutcome } from "./safeops.ts";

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
};

/** Reasons for which the worktree and the branch are never removed: nothing for the owner to do. */
const NEVER = new Set(["default_branch", "main_worktree"]);

const PRECONDITIONS = "reads the cleanup preconditions in docs/close.md before removing anything";

/** The line for a cleanup that does not start: names the real worktree and branch, says what the owner does. */
function stays(target: string, branch: string, reason: string, named = ""): string {
  const head = `cleanup: not started (${reason}${named}); worktree ${target} and branch ${branch} stay: `;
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
    lines.push(`workflow archive: ${archive} (${out.archived} files${k ? `, ${k} sockets or pipes not copied` : ""})`);
  }
  if (typeof out.archivedCwd === "number" && out.archivedCwd > 0) lines.push(`workflow archive (session cwd): ${path.join(path.dirname(archive), "workflow-cwd")} (${out.archivedCwd} files)`);
  const left = Array.isArray(out.leftOut) ? out.leftOut.filter((x): x is string => typeof x === "string") : [];
  if (left.length) lines.push(`workflow archive left out: ${left.join("; ")}`);
  const disposable = disposableArchiveSummary(out, removing);
  if (disposable) lines.push(`workflow archive: ${disposable}`);
  const cwdDisposable = disposableArchiveSummary(out.sessionCwdArchive, false);
  if (cwdDisposable) lines.push(`workflow archive (session cwd): ${cwdDisposable}`);
  return lines;
}

/** The self-finish of a close after a merge: report lines and, when every precondition holds, the detached cleanup. */
export async function selfFinish(d: SelfFinishDeps, n: number): Promise<SelfFinish> {
  const status = await d.status(n);
  const pr = status.kind === "ran" ? status.result : null;
  const headRef = typeof pr?.headRefName === "string" && pr.headRefName ? pr.headRefName : null;
  const baseRef = typeof pr?.baseRef === "string" && pr.baseRef ? pr.baseRef : null;
  const cwdBranch = await d.git(["symbolic-ref", "--short", "-q", "HEAD"]);
  const wts = parseWorktrees(await d.git(["worktree", "list", "--porcelain"]));
  const root = worktreeRoot(d.cwd, wts);
  if (!root) {
    const snap = (await snapshotOnly(d, d.cwd, cwdBranch ?? headRef ?? "HEAD")).lines;
    return { lines: [...snap, `cleanup: not started (the session cwd ${d.cwd} is in no worktree of this repository); nothing is removed; the user ${PRECONDITIONS}`] };
  }
  let target = root;
  let branch = cwdBranch;
  if (headRef && cwdBranch !== headRef) {
    const w = wts.find((x) => x.branch === headRef);
    branch = headRef;
    if (!w) {
      const lines = [`merged fact: not verified (PR #${n} head branch ${headRef} is not checked out in a worktree of this repository)`];
      const snap = await snapshotOnly(d, root, cwdBranch ?? headRef);
      // the check's reason describes the branch checked out in root; with a detached root there is none
      const never = cwdBranch !== null && NEVER.has(snap.reason ?? "");
      const kept = samePath(root, wts[0].path)
        ? `worktree ${root} is the main checkout and is never removed; branch ${headRef} is checked out in no worktree and nothing is done with it; there is nothing for the user to do with them`
        : never
        ? `worktree ${root} and branch ${cwdBranch} are never removed; branch ${headRef} is checked out in no worktree and nothing is done with it; there is nothing for the user to do with them`
        : `worktree ${root} stays; branch ${headRef} is checked out in no worktree and nothing is done with it; the user ${PRECONDITIONS}`;
      lines.push(...snap.lines, `cleanup: not started; nothing is removed: ${kept}`);
      return { lines };
    }
    target = w.path;
  }
  const isMain = samePath(target, wts[0].path);
  if (!branch) {
    if (isMain) {
      const snap = (await snapshotOnly(d, root, "HEAD")).lines;
      return { lines: [...snap, `cleanup: not started (worktree ${target} is the main checkout and has no branch checked out); nothing is removed: worktree ${target} is never removed; there is nothing for the user to do with it`] };
    }
    return { lines: [`cleanup: not started (the worktree ${target} has no branch checked out); nothing is removed: worktree ${target} stays; the user checks out the round's branch in it, then ${PRECONDITIONS}`] };
  }
  const lines: string[] = [];
  if (isMain || branch === baseRef) {
    const why = isMain ? `worktree ${target} is the main checkout` : `branch ${branch} is the base branch of PR #${n}`;
    const kept = isMain
      ? `worktree ${target} is the main checkout and is never removed; branch ${branch} stays while it is checked out there; there is nothing for the user to do with them`
      : `worktree ${target} stays and branch ${branch} is the PR base branch and is kept; there is nothing for the user to do with the branch`;
    const snap = (await snapshotOnly(d, root, branch)).lines;
    return { lines: [...snap, `cleanup: not started (${why}); nothing is removed: ${kept}`] };
  }
  const tip = await d.git(["rev-parse", "--verify", "HEAD"], samePath(target, root) ? undefined : target);
  if (!tip) return { lines: [`cleanup: not started (the worktree ${target} has no commit checked out); nothing is removed: worktree ${target} and branch ${branch} stay; the user commits the round's work in it; a later close then checks it again`] };
  const fact = await verifyMerged(async () => status, n, branch, tip);
  if ("why" in fact) lines.push(`merged fact: not verified (${fact.why}); only a branch merged into the base is removed`);
  const archive = path.join(d.handoff, ARCHIVE_DIR);
  const common = ["selfclean", "--ws", target, "--branch", branch, "--state", d.stateDir, "--session", d.sessionId, ...("sha" in fact ? ["--verified-merged", fact.sha] : []), ...(d.trusted ? ["--trusted-project"] : [])];
  let out: CheckOut = {};
  try {
    out = JSON.parse(await d.closeScript([...common, "--archive", archive, "--session-cwd", root, ...since(d)])) as CheckOut;
  } catch {
    out = { reason: "the check did not answer" };
  }
  lines.push(...archiveLines(out, archive, out.ok === true));
  if (out.ok !== true) {
    const reason = typeof out.reason === "string" ? out.reason : "refused";
    lines.push(stays(target, branch, reason, namedFiles(out)));
    return { lines };
  }
  if (typeof out.remoteBranch === "string") lines.push(`kept: remote branch ${branch} (enable delete head branch on merge)`);
  const cleanup = path.join(d.handoff, CLEANUP_FILE);
  lines.push(`cleanup: worktree ${target} and branch ${branch} are removed after this session exits (result: ${cleanup})`);
  return { lines, spawn: () => d.spawnCleanup([...common, "--exempt-workflow", "--wait-pid", String(d.pid), "--out", cleanup]), keepResult: (file) => keepResult(file, target, d.handoff), refreshArchive: (file) => refreshArchive(file, target, archive) };
}

/**
 * The close's own result file (inside `<target>/.workflow/`) after it was appended to: copied over its copy in the `.workflow/` archive, so the
 * archive holds the final bytes. Any other file, a link, or a destination that is a link: left alone.
 */
export function refreshArchive(file: string, target: string, archive: string): void {
  const wf = path.join(target, ".workflow");
  if (!isInside(pathKey(file), pathKey(wf)) || pathKey(file) === pathKey(wf)) return;
  if (!fs.lstatSync(file).isFile()) return;
  const dest = path.join(archive, path.relative(pathKey(wf), pathKey(file)));
  try {
    if (fs.lstatSync(dest).isSymbolicLink()) return;
  } catch {
    // no copy yet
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
async function snapshotOnly(d: SelfFinishDeps, ws: string, branch: string): Promise<{ lines: string[]; reason?: string }> {
  const archive = path.join(d.handoff, ARCHIVE_DIR);
  try {
    const out = JSON.parse(await d.closeScript(["selfclean", "--ws", ws, "--branch", branch, "--state", d.stateDir, "--session", d.sessionId, ...(d.trusted ? ["--trusted-project"] : []), "--archive", archive, ...since(d)])) as CheckOut;
    return { lines: archiveLines(out, archive), reason: typeof out.reason === "string" ? out.reason : undefined };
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
