// `worktree_remove` of the safe_ops.py port (step 09 of the ts move). `checkWorktree` finds every reason to keep a worktree and changes nothing; `removeWorktree` deletes
// the disposable paths, lets git remove the worktree (never with force, so git refuses what changed since) and deletes the branch. A cancel is asked for before each git
// call and each file change until Git has removed the worktree; then leftover cleanup and trust release run without a further question, until the branch delete.
import { cmpCodePoints, isDict, type D, type V } from "./configvalue.ts";
import { release, trustPath } from "./foreman-trust.ts";
import { lstat, rmdirEntry, rmtree, scanNames, unlink } from "./fsroot-compat.ts";
import { EntryChanged, type EntryId, type EntryStat, type ExpectedIds, sameEntryId } from "./fsroot-ops.ts";
import { isSandboxRefusal, pyFsError } from "./hookio.ts";
import { LoneSurrogatePathError } from "./paritykit.ts";
import { pyTruthy } from "./pyjson.ts";
import { pyPathFor as pathText } from "./pynorm.ts";
import { pyPathFor } from "./pypath.ts";
import { pyStrip } from "./pytext.ts";
import { archiveBeforeRemove, below, cleanPath, cleanPathText, type Copies, disposable, disposableLink, offendingIgnored, type WorktreeCheck, workflowArchivable, workflowHasGit } from "./safeops-archive.ts";
import { ActionError, checkAbort, checkRawNames, type GitContext, GitTimeout, isDir, isInside, isLink, isOSError, join, lexists, norm, opsConfig, type OpsConfig, type PathIo, Precondition, realParent, realpath, relpath, resolveBase, SafeOpsAbort, stepper, workspaceRoot, WorktreeRemains } from "./safeops-core.ts";
import { configValue, gitDirsAbove, isSymlink } from "./safeops-nested.ts";
import { agentDir, isPythonError } from "./sessionregistry.ts";

const PLATFORM = process.platform;

/** Paths an `ignored_files` refusal carries; the count is exact. */
const IGNORED_FILES_KEPT = 50;

const walkRefusal = (folder: string, reason: NonNullable<Awaited<ReturnType<typeof workflowHasGit>>>): string => ({
  nested: `an untracked folder holds a nested repository: ${folder}`,
  too_large: `untracked ${folder} too large to check`,
  unreadable: `untracked ${folder} could not be read`,
})[reason];

/** A collapsed untracked `.pi/` gets no exemption except for a sole real `tasks` folder. */
function hasOnlyPiTasks(io: PathIo, root: string): boolean {
  const pi = join(root, ".pi");
  const tasks = join(pi, "tasks");
  const plainDir = (p: string): boolean => lstat(io.fs, p).kind === "dir" && !isLink(io, p);
  try {
    if (!plainDir(pi)) return false;
    const entries = scanNames(io.fs, pi);
    const ent = entries[0];
    return entries.length === 1 && ent?.name === "tasks" && ent.dir !== null && plainDir(tasks);
  } catch (e) {
    if (isOSError(e) || isSandboxRefusal(e)) return false;
    throw e;
  }
}

/** A record of `git worktree list`: a key without a value is true. */
type Listed = Map<string, string | true>;

export async function worktrees(ctx: GitContext, cwd: string): Promise<Listed[]> {
  const { code, out, err } = await ctx.git(["worktree", "list", "--porcelain", "-z"], cwd);
  if (code !== 0) throw new Precondition("not_a_git_repo", `git worktree list failed: ${pyStrip(err)}`);
  const items: Listed[] = [];
  let cur: Listed = new Map();
  for (const field of [...out.split("\0"), ""]) {
    if (field) {
      const at = field.indexOf(" ");
      cur.set(at < 0 ? field : field.slice(0, at), (at >= 0 && field.slice(at + 1)) || true);
    } else if (cur.size > 0) {
      items.push(cur);
      cur = new Map();
    }
  }
  return items;
}

/** The worktree list of the repository `target` belongs to, when that is another clone of the project at `cwd` (both have the same origin); else null. */
async function listOfOtherClone(ctx: GitContext, target: string, cwd: string): Promise<Listed[] | null> {
  const origin = async (dir: string): Promise<string> => pyStrip((await ctx.git(["config", "--get", "remote.origin.url"], dir)).out);
  try {
    const theirs = await origin(target);
    const ours = await origin(cwd);
    return theirs && theirs === ours ? await worktrees(ctx, target) : null;
  } catch (e) {
    if (e instanceof Precondition || e instanceof GitTimeout || isOSError(e)) return null;
    throw e;
  }
}

/** Is `branch` the default branch? False when the base does not resolve. */
export async function isDefaultBranch(ctx: GitContext, ws: string, branch: string, configured: string | null): Promise<boolean> {
  let ref: string;
  try {
    [ref] = await resolveBase(ctx, ws, configured);
  } catch (e) {
    if (e instanceof Precondition) return false;
    throw e;
  }
  const name = ref.replace(/^refs\/(?:heads|remotes)\//, "");
  return branch === name || (name.includes("/") && branch === name.slice(name.indexOf("/") + 1)); // `origin/main`: the short name too
}

export interface CheckOptions {
  /** The caller knows from the host that HEAD is merged: `not_merged` does not apply (a squash merge leaves the tip outside the base). */
  verifiedMerged?: boolean;
  /** Ignored names that are disposable at the top level only. */
  topLevel?: readonly string[];
  /** The caller archives `.workflow/`: its exemption then holds only for an untracked folder of exactly that name. */
  archiveWorkflow?: boolean;
  copied?: Copies | null;
  /** Remote-tracking refs HEAD may lie in instead of the base; a ref that is none or does not resolve is ignored. */
  containRefs?: readonly string[];
}

/** Every precondition of a removal of `raw` (relative to `cwd`). */
export async function checkWorktree(ctx: GitContext, cwdGiven: V | undefined, raw: V | undefined, cfg: OpsConfig, opts: CheckOptions = {}): Promise<WorktreeCheck> {
  const { io } = ctx;
  let topLevel = opts.topLevel ?? [];
  let cwd = cwdGiven as string; // text from here on: `workspaceRoot` refuses anything else
  try {
    await workspaceRoot(ctx, cwdGiven);
  } catch (e) {
    // The session's folder may lie outside any repository: an absolute path names the repository itself.
    if (!(e instanceof Precondition) || e.name !== "not_a_git_repo" || typeof raw !== "string" || !pathText(PLATFORM).isabs(raw) || raw.includes("\0")) throw e;
    cwd = realpath(io, raw);
    await workspaceRoot(ctx, cwd);
  }
  if (typeof raw !== "string" || !pyStrip(raw) || raw.includes("\0")) throw new Precondition("bad_request", "path must be a non-empty path");
  const target = realpath(io, join(cwd, raw));
  if (opts.archiveWorkflow && topLevel.includes(".workflow") && isDir(io, target) && !(await workflowArchivable(ctx, target))) topLevel = topLevel.filter((n) => n !== ".workflow");
  const items = (isDir(io, target) ? await listOfOtherClone(ctx, target, cwd) : null) ?? (await worktrees(ctx, cwd));
  const [main, ...linked] = items;
  if (!main) throw new Precondition("not_linked_worktree", "no worktrees listed");
  const pathOf = (w: Listed): string => String(w.get("worktree") ?? "");
  const isTarget = (w: Listed): boolean => norm(io, realpath(io, pathOf(w))) === norm(io, target);
  if (isTarget(main)) throw new Precondition("main_worktree", "the main worktree is never removed");
  const wt = linked.find((w) => typeof w.get("worktree") === "string" && isTarget(w));
  if (!wt || !isDir(io, target)) throw new Precondition("not_linked_worktree", "the path is not a linked worktree of this repository");
  if (wt.has("locked")) throw new Precondition("worktree_locked", "the worktree is locked");
  let mainDir = realpath(io, pathOf(main));
  const dirs = gitDirsAbove(io, target);
  const own = dirs && configValue(io, join(dirs.common, "config"), "core", "worktree");
  if (own) mainDir = realpath(io, join(dirs.common, own)); // a submodule: the first item is its git folder, the checkout is core.worktree

  const dirty = (detail: string): Precondition => new Precondition("worktree_dirty", detail);
  const { worktreeDisposable: patterns } = cfg;
  const status = await ctx.git(["status", "--porcelain", "-z", "--untracked-files=normal"], target);
  if (status.code !== 0) throw dirty("git status failed");
  const untracked: string[] = [];
  const dirtyStatus = "git status is not empty (changes or untracked files)";
  const piTasks = ".pi/tasks/";
  for (const rec of status.out.split("\0").filter(Boolean)) {
    const rel = rec.slice(3);
    if (rec === "?? .workflow/" && topLevel.includes(".workflow")) { // archived in full before it goes
      const reason = await workflowHasGit(io, join(target, ".workflow"));
      if (reason) throw dirty(walkRefusal(rel, reason));
    } else if (rec === "?? .pi/" && !disposable(rel, patterns) && disposable(piTasks, patterns)) {
      if (!hasOnlyPiTasks(io, target)) throw dirty(dirtyStatus);
      const reason = await workflowHasGit(io, below(target, piTasks));
      if (reason) throw dirty(walkRefusal(piTasks, reason));
      untracked.push(piTasks);
      continue;
    } else {
      if (!rec.startsWith("?? ") || !(disposable(rel, patterns) || disposableLink(io, target, rel, patterns))) throw dirty(dirtyStatus);
      if (rel.endsWith("/") && lexists(io, join(below(target, rel), ".git"))) throw dirty(`an untracked folder holds a nested repository: ${cleanPath(rel)}`);
    }
    untracked.push(rel);
  }
  const ignored = await ctx.git(["status", "--porcelain", "-z", "--ignored=traditional", "--untracked-files=normal"], target);
  if (ignored.code !== 0) throw dirty("git status --ignored failed");
  const bad: string[] = [];
  const withGit: string[] = [];
  for (const rec of ignored.out.split("\0").filter((r) => r.startsWith("!! "))) {
    const rel = rec.slice(3);
    if (disposableLink(io, target, rel, patterns)) untracked.push(rel); // unlinked, never followed
    else {
      for (const p of await offendingIgnored(io, target, rel, patterns, topLevel, opts.copied)) bad.push(p);
      withGit.push(rel);
    }
  }
  if (bad.length > 0) {
    const files = bad.slice(0, IGNORED_FILES_KEPT).map(cleanPath);
    throw new Precondition("ignored_files", `ignored file outside safety.ops.worktreeDisposable: ${files[0]}`, files, bad.length);
  }
  const notes = ".workflow/";
  if (opts.archiveWorkflow && topLevel.includes(".workflow") && isDir(io, join(target, ".workflow")) && !untracked.includes(notes) && !withGit.includes(notes)) withGit.push(notes); // git names no empty folder

  const headOf = await ctx.git(["rev-parse", "--verify", "HEAD"], target);
  if (headOf.code !== 0) throw new Precondition("not_merged", "the worktree has no HEAD commit");
  const head = pyStrip(headOf.out);
  const ref = wt.get("branch");
  const branch = typeof ref === "string" && ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
  const [baseRef] = await resolveBase(ctx, mainDir, cfg.baseBranch);
  if (!(await isMerged(ctx, mainDir, branch, head, baseRef, opts.containRefs ?? [])) && !opts.verifiedMerged) {
    throw new Precondition("not_merged", `HEAD is neither merged into ${baseRef} nor contained in its pushed upstream`);
  }
  const stash = await ctx.git(["stash", "list", "-z", "--format=%H %P%x09%gs"], mainDir);
  for (const rec of stash.code === 0 ? stash.out.split("\0").filter((r) => pyStrip(r)) : []) {
    const [shas, ...subject] = rec.split("\t") as [string, ...string[]];
    const parent = shas.split(" ").filter(Boolean)[1];
    const on = /^(?:WIP on|On) ([^\n]+?):/.exec(subject.join("\t"))?.[1];
    if ((branch && on === branch) || parent === head) throw new Precondition("stash_references_branch", "a stash entry references this worktree's branch");
  }
  return { target, mainDir, branch, head, untracked, withGit, workflowExempt: topLevel.includes(".workflow") };
}

/** Lies `head` in the base, in the pushed upstream of the branch or, for a worktree with a branch, in one of the refs the adapter names? */
async function isMerged(ctx: GitContext, dir: string, branch: string | null, head: string, base: string, refs: readonly string[]): Promise<boolean> {
  const ok = async (...args: string[]): Promise<boolean> => (await ctx.git(args, dir)).code === 0;
  const within = (ref: string): Promise<boolean> => ok("merge-base", "--is-ancestor", head, ref);
  if (await within(base)) return true;
  if (!branch) return false; // a stale tracking ref must not be the only holder of a detached HEAD
  const up = await ctx.git(["rev-parse", "--verify", "--quiet", "--symbolic-full-name", `${branch}@{upstream}`], dir);
  if (up.code === 0 && pyStrip(up.out) && (await within(pyStrip(up.out)))) return true;
  for (const ref of refs) {
    if (!ref.startsWith("refs/remotes/") || !(await ok("show-ref", "--verify", "--quiet", ref))) continue; // an exact name, never `@{n}`, `^` or `~`
    if ((await ok("rev-parse", "--verify", "--quiet", `${ref}^{commit}`)) && (await within(ref))) return true;
  }
  return false;
}

/** Deletes the checked paths `rels` of the worktree. A link, junction or mounted volume goes as an entry, never what lies behind it. */
async function deleteUntracked(ctx: GitContext, target: string, rels: readonly string[]): Promise<void> {
  const { io } = ctx;
  const real = realpath(io, target);
  const changed = (rel: string): ActionError => new ActionError("untracked_outside", `${cleanPath(rel)} changed during the removal`);
  const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";
  for (const rel of rels) {
    const path = below(real, rel), parent = pyPathFor(PLATFORM).dirname(path);
    let parentSt: EntryStat | undefined, parentError: unknown;
    try {
      // Like os.stat, take the id of the folder the path leads to, not of an internal holding link.
      parentSt = lstat(io.fs, realpath(io, parent));
    } catch (e) {
      parentError = e;
    }
    if (!isInside(io, real, realpath(io, parent), true)) throw new ActionError("untracked_outside", `${cleanPath(rel)} resolves outside the worktree`);
    if (!parentSt) {
      if (missing(parentError)) continue;
      if (isOSError(parentError) || isSandboxRefusal(parentError)) throw changed(rel);
      throw parentError;
    }
    let entry: EntryStat;
    try {
      entry = lstat(io.fs, path);
    } catch (e) {
      if (missing(e)) continue;
      if (isOSError(e) || isSandboxRefusal(e)) throw changed(rel);
      throw e;
    }
    const ids: ExpectedIds = { parent: parentSt, entry };
    const change = async (fn: () => void | Promise<void>, tree = false): Promise<void> => {
      checkAbort(io);
      try {
        const resolved = realpath(io, parent);
        if (!isInside(io, real, resolved, true)) throw changed(rel);
        const holder = lstat(io.fs, resolved);
        if (holder.kind !== "dir" || !sameEntryId(holder, ids.parent)) throw changed(rel);
        const current = lstat(io.fs, path);
        if (current.kind !== entry.kind || !sameEntryId(current, entry)) throw changed(rel);
      } catch (e) {
        if (isOSError(e) || isSandboxRefusal(e)) throw changed(rel);
        throw e;
      }
      try {
        await fn();
      } catch (e) {
        if (e instanceof EntryChanged || isSandboxRefusal(e)) throw changed(rel);
        if (!isOSError(e) && !(e instanceof LoneSurrogatePathError)) throw e;
        const { path: at = path, syscall } = e as NodeJS.ErrnoException;
        throw pyFsError(e, [tree && syscall === "unlink" && PLATFORM !== "win32" ? pyPathFor(PLATFORM).dirname(at) : at], PLATFORM); // `shutil.rmtree` names the folder of a file that stays
      }
    };
    if (entry.kind === "link" && !isSymlink(io, path)) await change(() => rmdirEntry(io.fs, path, undefined, ids));
    else if (entry.kind === "dir") {
      if (lexists(io, join(path, ".git"))) throw new ActionError("untracked_nested_repo", `${cleanPath(rel)} holds a nested repository`);
      await change(() => rmtree(io.fs, path, stepper(io), ids), true);
    } else await change(() => unlink(io.fs, path, ids));
  }
}

/** The trust store must lie in the file root: found out before the first delete, not when the worktree is gone. */
function checkTrustPlace(ctx: GitContext): void {
  let store: string;
  try {
    store = trustPath(agentDir(ctx.io));
  } catch (e) {
    if (isPythonError(e)) return; // no home folder: `release` then does nothing either
    throw e;
  }
  ctx.io.fs.resolve(store);
}

/** After Git deregisters the worktree, remove empty directories on its device and Windows drive-letter links strictly below its root. Never follow a link. */
function clearWorktreeLeftovers(io: PathIo, target: string, dev: string | undefined): string[] | null {
  const left: string[] = [];
  let kept = 0;
  const keep = (path: string): void => {
    kept++;
    if (left.length < 3 && path !== target) {
      const rel = relpath(io, path, target);
      left.push(cleanPath(PLATFORM === "win32" ? rel.replaceAll("\\", "/") : rel));
    }
  };
  const pending: { path: string; parent?: EntryId; expanded?: { before: number; entry: EntryStat } }[] = [{ path: target }];
  for (let todo = pending.pop(); todo !== undefined; todo = pending.pop()) {
    const { path, parent, expanded } = todo;
    if (expanded && expanded.before !== kept) continue;
    const holder = realParent(io, path); // `target` is already resolved by checkWorktree
    if (!holder || (parent && !sameEntryId(holder, parent))) {
      keep(path);
      continue;
    }
    try {
      const st = lstat(io.fs, path);
      const { kind } = st;
      const link = kind === "link" || isLink(io, path);
      // libuv normally strips the NT prefix from drive-letter junctions. Accept either namespace spelling only with a rooted drive;
      // UNC and volume targets stay. rmdir also takes an absolute directory symlink as a leaf, since Node can't tell it from a junction.
      if (PLATFORM === "win32" && !expanded && path !== target && kind === "link" &&
          /^(?:\\\\\?\\|\\\?\?\\)?[a-z]:[\\/]/i.test(io.fs.readlink?.(path) ?? "")) {
        rmdirEntry(io.fs, path, true, { parent: holder, entry: st });
      } else if (link || kind !== "dir" || (dev !== undefined && st.dev !== dev)) keep(path);
      else if (expanded) {
        if (sameEntryId(st, expanded.entry)) rmdirEntry(io.fs, path, true, { parent: holder, entry: expanded.entry });
        else keep(path);
      } else {
        const children = scanNames(io.fs, path).map(({ name }) => join(path, name)).sort((a, b) => cmpCodePoints(b, a));
        pending.push({ path, parent, expanded: { before: kept, entry: st } });
        for (const child of children) pending.push({ path: child, parent: st });
      }
    } catch (e) {
      if (!(e instanceof EntryChanged) && !isOSError(e) && !isSandboxRefusal(e)) throw e;
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") keep(path);
    }
  }
  if (!kept && realParent(io, target)) {
    try {
      lstat(io.fs, target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (!isOSError(e) && !isSandboxRefusal(e)) throw e;
    }
  }
  return left;
}

/**
 * Removes a checked worktree and its branch: `branch -d`, or with `verifiedSha` (a verified squash merge) `update-ref -d` against that sha, which keeps a branch that moved.
 * Git can remove the worktree entry but leave the folder; report that separately from a failed branch delete.
 */
export async function removeWorktree(ctx: GitContext, chk: WorktreeCheck, verifiedSha: string | null = null): Promise<D> {
  const { io } = ctx;
  const { target, mainDir, branch } = chk;
  checkRawNames(target, mainDir, branch);
  checkTrustPlace(ctx);
  await deleteUntracked(ctx, target, chk.untracked);
  let dev: string | undefined;
  try {
    dev = lstat(io.fs, target).dev;
  } catch (e) {
    if (!isOSError(e) && !isSandboxRefusal(e)) throw e;
  }
  await ctx.git(["worktree", "remove", target], mainDir, true);
  const left = clearWorktreeLeftovers(io, target, dev);
  try {
    await release(io, target);
  } catch (e) {
    if (!isSandboxRefusal(e)) throw e; // trust is best effort if a raced path now leaves the file root
  }
  const result: D = new Map<string, V>([["action", "worktree_remove"], ["path", target], ["branch", branch], ["branchDeleted", false]]);
  let branchUnknown = false;
  if (branch) {
    try {
      const { code, err } = verifiedSha ? await ctx.git(["update-ref", "-d", `refs/heads/${branch}`, verifiedSha], mainDir) : await ctx.git(["branch", "-d", branch], mainDir);
      result.set("branchDeleted", code === 0);
      if (code !== 0) result.set("branchMessage", pyStrip(err));
      else if (verifiedSha) await ctx.git(["config", "--remove-section", `branch.${branch}`], mainDir); // best effort, as `branch -D` does
    } catch (e) {
      if (e instanceof ActionError && (e.name === "raw_name" || e.name === "output_cap")) {
        // Unlike a nonzero exit, a port-only refusal cannot confirm the result of the Git child.
        branchUnknown = true;
        if (!result.get("branchDeleted")) result.set("branchMessage", pyStrip(e.detail));
      } else if (left !== null && (isOSError(e) || e instanceof GitTimeout || e instanceof SafeOpsAbort)) branchUnknown = true;
      else throw e;
    }
  }
  if (left !== null) {
    let detail = `Git removed the worktree entry, but the folder remains: ${cleanPathText(target)}`;
    if (left.length) detail += ` (remaining: ${left.join(", ")})`;
    if (branch && !result.get("branchDeleted")) detail += `; branch ${cleanPath(branch)} ${branchUnknown ? "deletion could not be confirmed" : "was not deleted"}`;
    throw new WorktreeRemains(`${detail}; you can delete the folder by hand`);
  }
  return result;
}

const isTexts = (v: V): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * `verifiedMerged` (the merged sha the host reports) with `verifiedBranch`, `workflowArchive` (the folder the notes are copied to) and `containRefs` are set by the
 * adapter at the top of the request and never read from `args`.
 */
export async function opWorktreeRemove(ctx: GitContext, req: D): Promise<D> {
  const given = req.get("args");
  const args: D = isDict(given) ? given : new Map();
  const cfg = opsConfig(req.get("config"));
  const archive = req.get("workflowArchive") ?? null;
  if (archive !== null && (typeof archive !== "string" || !archive)) throw new Precondition("bad_request", "workflowArchive must be a folder path");
  const refs = req.get("containRefs") ?? null;
  if (refs !== null && !isTexts(refs)) throw new Precondition("bad_request", "containRefs must be a list of ref names");
  const opts: CheckOptions = { topLevel: archive ? [".workflow"] : [], archiveWorkflow: archive !== null };
  const check = (more: CheckOptions): Promise<WorktreeCheck> => checkWorktree(ctx, req.get("cwd"), args.get("path"), cfg, { ...opts, ...more });
  const sha = req.get("verifiedMerged") ?? null;
  let chk: WorktreeCheck;
  let verified: string | null = null;
  if (!pyTruthy(sha)) chk = await check({ containRefs: refs ?? [] });
  else {
    if (typeof sha !== "string" || !/^[0-9a-fA-F]{7,64}$/.test(sha)) throw new Precondition("bad_request", "verifiedMerged must be a commit sha");
    const wanted = req.get("verifiedBranch");
    if (typeof wanted !== "string" || !wanted) throw new Precondition("bad_request", "verifiedMerged needs verifiedBranch");
    chk = await check({ verifiedMerged: true });
    const { branch, mainDir, head } = chk;
    if (!branch || (await isDefaultBranch(ctx, mainDir, branch, cfg.baseBranch))) throw new Precondition("default_branch", "the verified-merged fact never removes the default branch");
    if (wanted !== branch) throw new Precondition("branch_mismatch", "the verified branch is not the worktree's branch");
    const tip = pyStrip((await ctx.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], mainDir)).out);
    if (tip !== sha || head !== sha) throw new Precondition("verified_merged_stale", "the branch tip or HEAD moved since the host reported the merge");
    verified = sha;
  }
  const done = archive ? await archiveBeforeRemove(ctx, chk, archive, cfg.worktreeDisposable) : null;
  const result = await removeWorktree(ctx, chk, verified);
  if (done) {
    const report: D = new Map<string, V>([["dir", done.dir], ["files", BigInt(done.files)]]);
    if (done.leftOutDisposable) {
      report.set("leftOutDisposable", done.leftOutDisposable);
      report.set("leftOutDisposableMore", BigInt(done.leftOutDisposableMore!));
    }
    result.set("workflowArchive", report);
  }
  return result;
}
