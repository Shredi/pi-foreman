// What a worktree may lose when it is removed, and the archive of its notes (part of the safe_ops.py port, step 09 of the ts move): the disposable rules, the ignored
// paths that stop a removal, and the copy of `.workflow/` that `worktree_remove` takes first. The folder goes only when the copy holds every file of it and the folder
// is the same before and after the copy. As in Python, the files of a copy that failed stay in the archive folder: a retry writes over them, and nothing was removed.
import { cmpCodePoints } from "./configvalue.ts";
import { ClosedStep, type EntryStat } from "./fsroot-ops.ts";
import { lstat, mkdirExclusive, scandir, scanNames } from "./fsroot-compat.ts";
import { pyFsError, pyOpenError } from "./hookio.ts";
import { fnmatch } from "./protectedmatch.ts";
import { isCaseInsensitive, pyPathFor as pathText } from "./pynorm.ts";
import { pyPathFor } from "./pypath.ts";
import { PyOSError } from "./pytext.ts";
import { checkAbort, checkRawNames, exists, type GitContext, isDevice, isDir, isFile, isInside, isLink, isOSError, join, lexists, norm, Precondition, realpath, relpath, stepper, type PathIo } from "./safeops-core.ts";

type Io = GitContext["io"];

const PLATFORM = process.platform;
const text = pathText(PLATFORM);

/** Entries looked at inside one ignored folder. */
export const IGNORED_WALK_CAP = 20000;
/** Bytes of one close, over every snapshot of it. */
export const SNAPSHOT_CAP = 16 * 1024 * 1024;
/** Top-level folders of `.workflow/` that are never copied. */
const SNAPSHOT_SKIP = new Map([["closed", "closed/ (other rounds)"], ["archive", "archive/ (earlier snapshots)"]]);
/** File names a left-out line lists. */
const SNAPSHOT_NAMES = 5;

/** What `check_worktree` found out about a worktree it lets go. */
export interface WorktreeCheck {
  target: string;
  mainDir: string;
  branch: string | null;
  head: string;
  /** Git-relative paths that are deleted before `git worktree remove`; a trailing `/` is a folder. */
  untracked: string[];
  /** Ignored paths that git removes with the worktree. */
  withGit: string[];
  /** The check let `.workflow/` pass because it is archived. */
  workflowExempt: boolean;
}

/** Copies by the path of their source (`.workflow/<rel>`). */
export type Copies = ReadonlyMap<string, string>;

const fold = (t: string): string => (isCaseInsensitive(PLATFORM) ? t.toLowerCase() : t);
/** A git-relative path below `root`. */
export const below = (root: string, rel: string): string => join(root, ...rel.split("/").filter(Boolean));

// ------------------------------------------------------------------ disposable rules

/**
 * Does a part of the git-relative `path` match a disposable pattern? `name/` matches a folder at any depth, `name` only a file (the last part of a path without a
 * trailing `/`). With a `/` inside, a pattern counts from the top level: `a/b/` matches the leading parts, `a/b` a file with exactly these parts.
 */
export function disposable(path: string, patterns: readonly string[]): boolean {
  const folder = path.endsWith("/");
  const parts = path.split("/").filter(Boolean).map(fold);
  return patterns.some((pattern) => {
    const segs = pattern.split("/").filter(Boolean).map(fold);
    if (segs.length === 0) return false;
    const folders = pattern.endsWith("/");
    if (pattern.replace(/^\/+|\/+$/g, "").includes("/")) {
      const fits = folders ? parts.length > segs.length || (parts.length === segs.length && folder) : parts.length === segs.length && !folder;
      return fits && segs.every((g, i) => fnmatch(parts[i]!, g));
    }
    const candidates = folders ? (folder ? parts : parts.slice(0, -1)) : folder ? [] : parts.slice(-1);
    return candidates.some((c) => fnmatch(c, segs[0]!));
  });
}

/** `p` with control, line-separator and bidi characters replaced by `?`, cut to 120 characters. */
export function cleanPath(p: string): string {
  const chars = Array.from(p.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/gu, "?")); // eslint-disable-line no-control-regex
  return chars.length > 120 ? `${chars.slice(0, 117).join("")}...` : chars.join("");
}

/** Is `rec` a link whose name matches a folder pattern as if it were the folder (`node_modules` against `node_modules/`)? */
export const disposableLink = (io: PathIo, root: string, rec: string, patterns: readonly string[]): boolean =>
  !rec.endsWith("/") && isLink(io, below(root, rec)) && disposable(`${rec}/`, patterns);

/** Does the ignored `p` below `.workflow/` need no check? A socket or pipe holds no data; a file counts when its bytes still equal its copy in `copied`. */
export function workflowCovered(io: PathIo, root: string, p: string, copied: Copies | null): boolean {
  if (!p.startsWith(".workflow/")) return false;
  const path = join(root, ...p.split("/"));
  try {
    const { kind, size } = lstat(io.fs, path);
    if (kind === "socket" || kind === "fifo") return true;
    const copy = copied?.get(p);
    if (copy === undefined || kind !== "file" || !isFile(io, copy)) return false;
    const bytes = io.fs.readFile(copy);
    return bytes.length === size && bytes.equals(io.fs.readFile(path));
  } catch (e) {
    if (isOSError(e)) return false;
    throw e;
  }
}

interface Entry { name: string; dir: boolean; st: EntryStat | null }
/** The entries of a folder. `st` is null when they may not be looked at: as in Python, the listing still has the names and which one is a folder. */
function entriesOf(io: PathIo, dir: string): Entry[] {
  try {
    return scandir(io.fs, dir).map((e) => ({ name: e.name, dir: e.kind === "dir", st: e }));
  } catch (e) {
    if (!isOSError(e) && !(e instanceof ClosedStep)) throw e;
    return scanNames(io.fs, dir).map((e) => ({ ...e, st: null }));
  }
}

/** The ignored paths below the git status record `rec` that are not disposable. A folder that cannot be walked, or holds more than IGNORED_WALK_CAP entries, is named itself. */
export async function offendingIgnored(io: Io, root: string, rec: string, patterns: readonly string[], topLevel: readonly string[], copied: Copies | null = null): Promise<string[]> {
  const judged = (p: string): boolean => disposable(p, patterns) || (p.includes("/") && topLevel.includes(p.split("/")[0]!)) || disposableLink(io, root, p, patterns);
  if ((!rec.endsWith("/") && workflowCovered(io, root, rec, copied)) || judged(rec)) return [];
  if (!rec.endsWith("/")) return [rec];
  const step = stepper(io);
  const found: string[] = [];
  let seen = 0;
  const stack = [rec];
  try {
    for (let cur = stack.pop(); cur !== undefined; cur = stack.pop()) {
      for (const { name, dir } of entriesOf(io, below(root, cur))) {
        await step();
        if (++seen > IGNORED_WALK_CAP) return [rec];
        const p = cur + name;
        if (dir) {
          if (!judged(`${p}/`)) stack.push(`${p}/`);
        } else if (!judged(p) && !workflowCovered(io, root, p, copied)) found.push(p);
      }
    }
  } catch (e) {
    if (isOSError(e)) return [rec];
    throw e;
  }
  return found;
}

/** Why the untracked folder `root` cannot go: a `.git` at any depth, more than IGNORED_WALK_CAP entries, or a folder that cannot be read. No link is followed. */
export async function workflowHasGit(io: Io, root: string): Promise<"nested" | "too_large" | "unreadable" | null> {
  const step = stepper(io);
  let seen = 0;
  const stack = [root];
  try {
    for (let cur = stack.pop(); cur !== undefined; cur = stack.pop()) {
      for (const { name, dir } of entriesOf(io, cur)) {
        await step();
        seen++;
        if (name === ".git") return "nested";
        if (seen > IGNORED_WALK_CAP) return "too_large";
        if (dir) stack.push(join(cur, name));
      }
    }
  } catch (e) {
    if (isOSError(e)) return "unreadable";
    throw e;
  }
  return null;
}

// ------------------------------------------------------------------ the archive

/** Has the index of the worktree files under `.workflow/`, in any letter case the disk takes for the same? */
export async function workflowTracked(ctx: GitContext, target: string): Promise<boolean> {
  const { code, out } = await ctx.git(["ls-files", "-z"], target);
  return code === 0 && out.split("\0").some((rec) => rec.includes("/") && fold(rec.split("/")[0]!) === ".workflow");
}

function namesIn(io: PathIo, dir: string): string[] {
  try {
    return io.fs.readdir(dir);
  } catch (e) {
    if (isOSError(e)) return [];
    throw e;
  }
}

/** A top-level entry named exactly `.workflow`, and no tracked file under any letter case of it. */
export const workflowArchivable = async (ctx: GitContext, target: string): Promise<boolean> => namesIn(ctx.io, target).includes(".workflow") && !(await workflowTracked(ctx, target));

/** A top-level entry named `.workflow` in any letter case the disk takes for the same. */
export const workflowEntryExists = (io: PathIo, target: string): boolean => namesIn(io, target).some((n) => fold(n) === ".workflow");

interface Left { skip: string[]; links: number; other: number; special: number }
const nothingLeft = (): Left => ({ skip: [], links: 0, other: 0, special: 0 });
interface Found { rel: string; size: number; /** Float seconds, as `st_mtime`. */ mtime: number }

/** `_snapshot_files`: the regular files below `src`, sorted. What is no such file is counted in `left`. */
async function snapshotFiles(io: Io, src: string, skipAbs: string, left: Left): Promise<Found[]> {
  const step = stepper(io);
  const out: Found[] = [];
  const stack = [""];
  for (let rel = stack.pop(); rel !== undefined; rel = stack.pop()) {
    let entries: Entry[];
    try {
      entries = entriesOf(io, below(src, rel));
    } catch (e) {
      if (!isOSError(e)) throw e;
      left.other++;
      continue;
    }
    for (const { name, st } of entries) {
      await step();
      const r = rel ? `${rel}/${name}` : name;
      const skip = rel ? undefined : SNAPSHOT_SKIP.get(name.toLowerCase());
      if (skip !== undefined) left.skip.push(skip);
      else if (!st) left.other++; // only the name can be read: Python cannot stat the file or list the folder either
      else if (st.kind === "link") left.links++;
      else if (norm(io, realpath(io, below(src, r))) === skipAbs) continue;
      else if (st.kind === "dir") stack.push(r);
      else if (st.kind === "file") out.push({ rel: r, size: st.size, mtime: Number(st.mtimeNs / 1_000_000_000n) + Number(st.mtimeNs % 1_000_000_000n) * 1e-9 });
      else if (st.kind === "socket" || st.kind === "fifo") left.special++; // no data: counted, never a reason to keep the folder
      else left.other++;
    }
  }
  return out.sort((a, b) => cmpCodePoints(a.rel, b.rel));
}

/** Is `dest`, or a part of `rel` that is there below it, a link? */
function linkInDest(io: PathIo, dest: string, rel: string): boolean {
  const parts = rel.split("/");
  return parts.some((_part, i) => isLink(io, join(dest, ...parts.slice(0, i)))) || isLink(io, join(dest, ...parts));
}

/** `os.makedirs(dir, exist_ok=True)`. */
function makedirs(io: Io, dir: string): void {
  const path = pyPathFor(PLATFORM);
  const at = dir.replace(PLATFORM === "win32" ? /(?<=[^\\/:])[\\/]+$/ : /(?<=[^/])\/+$/, "");
  const parent = path.dirname(at);
  if (parent && parent !== at && !exists(io, parent)) makedirs(io, parent);
  if (isDevice(at)) throw pyFsError({ code: "ENOTDIR" }, [dir], PLATFORM); // Node would make a folder of that name
  checkAbort(io);
  try {
    mkdirExclusive(io.fs, dir);
  } catch (e) {
    if (!isOSError(e) || !isDir(io, dir)) throw e;
  }
}

/** `shutil.copyfile` without links: the bytes only. A source that is no regular file any more is refused, as the folder is not the one that was checked. */
function copyBytes(io: Io, src: string, dst: string): void {
  checkAbort(io);
  try {
    const from = lstat(io.fs, src);
    const to = lexists(io, dst) ? lstat(io.fs, dst) : null;
    if (from.kind === "link") throw changed();
    if (from.id && from.id === to?.id) throw new PyOSError("SameFileError"); // a hard link: writing the copy would empty the source first
    if (from.kind === "fifo" || to?.kind === "fifo") throw new PyOSError("SpecialFileError"); // opening one could wait for ever
    io.fs.writeFile(dst, io.fs.readFile(src));
  } catch (e) {
    throw pyOpenError(e, [], PLATFORM);
  }
}
const changed = (): Precondition => new Precondition("worktree_dirty", "the .workflow/ folder changed while it was archived; nothing was removed");

export interface Snapshot {
  files: number;
  bytes: number;
  /** What was not copied, and why. */
  leftOut: string[];
  /** Sockets and pipes. */
  special: number;
  copied: Map<string, string>;
}

/**
 * Copies the regular files of `<ws>/.workflow/` to `dest`; no link is followed or copied. `since` (epoch seconds) leaves out older files, but not `ledger` with its
 * `.done.md` and `.log`. `budget` holds the bytes that are still allowed; a file over it is left out, a smaller later one still goes in.
 */
export async function archiveWorkflow(io: Io, ws: string, dest: string, { since, ledger, budget = { left: SNAPSHOT_CAP } }: { since?: number; ledger?: string; budget?: { left: number } } = {}): Promise<Snapshot> {
  const res: Snapshot = { files: 0, bytes: 0, leftOut: [], special: 0, copied: new Map() };
  const src = join(ws, ".workflow");
  if (isLink(io, src)) return { ...res, leftOut: ["1 links"] };
  if (!isDir(io, src)) return res;
  const left = nothingLeft();
  const files = await snapshotFiles(io, src, norm(io, realpath(io, dest)), left);
  const keep = new Set<string>();
  if (ledger) {
    const real = realpath(io, src);
    const base = ledger.toLowerCase().endsWith(".md") ? ledger.slice(0, -3) : ledger;
    for (const cand of [ledger, `${base}.done.md`, `${base}.log`]) {
      if (!isLink(io, cand) && isFile(io, cand) && isInside(io, real, realpath(io, cand))) keep.add(relpath(io, realpath(io, cand), real).replaceAll(PLATFORM === "win32" ? "\\" : "/", "/"));
    }
  }
  files.sort((a, b) => Number(!keep.has(a.rel)) - Number(!keep.has(b.rel)));
  const step = stepper(io);
  const over: string[] = [];
  let [old, destLinks] = [0, 0];
  for (const { rel, size, mtime } of files) {
    await step();
    if (linkInDest(io, dest, rel)) destLinks++; // a link that is in the archive folder already is never followed
    else if (since !== undefined && !keep.has(rel) && mtime < since) old++;
    else if (size > budget.left) over.push(rel);
    else {
      const target = join(dest, ...rel.split("/"));
      makedirs(io, pyPathFor(PLATFORM).dirname(target));
      copyBytes(io, below(src, rel), target);
      budget.left -= size;
      res.files++;
      res.bytes += size;
      res.copied.set(`.workflow/${rel}`, target);
    }
  }
  res.special = left.special;
  const lines: [number, string][] = [
    [left.links, "links"], [destLinks, "files whose archive path holds a link"], [left.other, "unreadable or special entries"], [old, "files older than the session"],
    [over.length, `files over the ${SNAPSHOT_CAP / 1024 / 1024} MiB cap: ${over.slice(0, SNAPSHOT_NAMES).join(", ")}${over.length > SNAPSHOT_NAMES ? ", ..." : ""}`],
  ];
  res.leftOut.push(...left.skip, ...lines.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`));
  return res;
}

/** `e.strerror or type(e).__name__` */
function reasonOf(e: unknown): string {
  const { message } = pyFsError(e, [], PLATFORM) as Error;
  return /^\[\w+ \d+\] (.*?)(?:: ['"].*)?$/s.exec(message)?.[1] ?? message;
}

/**
 * Copies `.workflow/` of a checked worktree to `dest`; from then on the folder counts as deletable. Null when there is nothing to archive. Everything else refuses, and
 * nothing is removed: a folder that is not the checked one any more, a copy that failed or left something out, a source that changed during the copy.
 */
export async function archiveBeforeRemove(ctx: GitContext, chk: WorktreeCheck, dest: string): Promise<{ dir: string; files: number } | null> {
  const { io } = ctx;
  const { target } = chk;
  const dirty = (detail: string): Precondition => new Precondition("worktree_dirty", detail);
  checkRawNames(target, chk.mainDir, chk.branch);
  const src = join(target, ".workflow");
  if (!(await workflowArchivable(ctx, target))) {
    if (chk.workflowExempt && workflowEntryExists(io, target)) throw dirty("the .workflow/ folder changed after the check; nothing was removed");
    return null;
  }
  if (isLink(io, src) || !isDir(io, src)) throw dirty("the .workflow/ archive needs a plain folder");
  if (!text.isabs(dest) || isInside(io, realpath(io, target), realpath(io, dest))) throw new Precondition("bad_request", "workflowArchive must be an absolute path outside the worktree");
  if (norm(io, realpath(io, dest)) !== norm(io, text.normpath(dest))) throw new Precondition("bad_request", "workflowArchive or one of its parents is a link");
  let before: Found[], res: Snapshot, after: Found[];
  try {
    makedirs(io, dest);
    const skip = norm(io, realpath(io, dest));
    before = await snapshotFiles(io, src, skip, nothingLeft());
    res = await archiveWorkflow(io, target, dest);
    after = await snapshotFiles(io, src, norm(io, realpath(io, dest)), nothingLeft());
  } catch (e) {
    if (!isOSError(e)) throw e;
    throw dirty(`the .workflow/ archive failed: ${reasonOf(e)}`);
  }
  if (res.leftOut.length > 0) throw dirty(`the .workflow/ archive left out: ${res.leftOut.join(", ")}; nothing was removed`);
  const same = before.length === after.length && before.every((f, i) => f.rel === after[i]!.rel && f.size === after[i]!.size && f.mtime === after[i]!.mtime);
  if (!same || !(await workflowArchivable(ctx, target))) throw changed();
  checkAbort(io);
  try {
    io.fs.utime(dest); // a reused folder must not look old to the archive prune
  } catch (e) {
    if (!isOSError(e)) throw e;
  }
  if (!chk.untracked.includes(".workflow/")) {
    chk.untracked.push(".workflow/"); // an ignored folder: deleted before `git worktree remove`
    if (chk.withGit.includes(".workflow/")) chk.withGit.splice(chk.withGit.indexOf(".workflow/"), 1);
  }
  return { dir: dest, files: res.files };
}
