// What a worktree may lose when it is removed, and the archive of its notes (part of the safe_ops.py port, step 09 of the ts move): the disposable rules, the ignored
// paths that stop a removal, and the copy of `.workflow/` that `worktree_remove` takes first. The folder goes only when the copy holds its required files and the folder
// has the same listing before and after the copy; disposable omissions are reported but do not block. Source folders are checked around their listing and before
// reading a note. As in Python, a failed copy can leave files in the archive.
import { cmpCodePoints } from "./configvalue.ts";
import { lstat, mkdirExclusive, readChecked, readPrefix, scanNames } from "./fsroot-compat.ts";
import { ClosedStep, EntryChanged, type EntryId, type EntryStat, sameEntryId } from "./fsroot-ops.ts";
import { isSandboxRefusal, pyFsError, pyOpenError } from "./hookio.ts";
import { fnmatch } from "./protectedmatch.ts";
import { isCaseInsensitive, pyPathFor as pathText } from "./pynorm.ts";
import { pyPathFor } from "./pypath.ts";
import { pyJsonParse, ValueError } from "./pyjson.ts";
import { decodeUtf8Strict, PyOSError, PyUncaught, PyUnicodeDecodeError } from "./pytext.ts";
import { checkAbort, checkRawNames, DEFAULT_DISPOSABLE, exists, type GitContext, isDevice, isDir, isFile, isInside, isLink, isOSError, join, lexists, norm, Precondition, realpath, relpath, stepper, type PathIo } from "./safeops-core.ts";

type Io = GitContext["io"];

const PLATFORM = process.platform;
const text = pathText(PLATFORM);

/** Entries looked at inside one ignored folder. */
export const IGNORED_WALK_CAP = 20000;
/** Bytes of one close, over every snapshot of it. */
export const SNAPSHOT_CAP = 64 * 1024 * 1024;
/** Only the first 16 MiB of the total may be used for disposable files. */
const SNAPSHOT_DISPOSABLE_CAP = 16 * 1024 * 1024;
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

/** A single line of display text, with no control, line-separator, bidi or surrogate characters. */
export const cleanPathText = (text: string): string => text.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/gu, "?"); // eslint-disable-line no-control-regex

/** A bounded path sample, not a path for the user to open. */
export function cleanPath(p: string): string {
  const text = cleanPathText(p);
  const chars = Array.from(text);
  return chars.length > 120 ? `${chars.slice(0, 117).join("")}...` : text;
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

/** Only the two settings shapes written by setup --develop into a new project file. */
function generatedPiSettings(io: PathIo, root: string, rel: string): boolean {
  if (rel !== ".pi/settings.json") return false;
  const folder = join(root, ".pi");
  const path = join(folder, "settings.json");
  const limit = 64 * 1024;
  try {
    if (isLink(io, folder) || isLink(io, path)) return false;
    const st = lstat(io.fs, path);
    if (st.kind !== "file" || st.size > limit) return false;
    const data = readPrefix(io.fs, path, limit + 1);
    if (data.length > limit) return false;
    const obj = pyJsonParse(decodeUtf8Strict(data), undefined, true);
    if (!(obj instanceof Map) || obj.size !== 1) return false;
    const packages = obj.get("packages");
    if (!Array.isArray(packages) || packages.length < 1 || packages.length > 2 || packages[0] !== "..") return false;
    if (packages.length === 1) return true;
    const override = packages[1];
    return override instanceof Map && override.size === 5 && typeof override.get("source") === "string" && ["extensions", "skills", "prompts", "themes"].every((key) => {
      const val = override.get(key);
      return Array.isArray(val) && val.length === 0;
    });
  } catch (e) {
    if (isOSError(e) || e instanceof ClosedStep || e instanceof ValueError || e instanceof PyUnicodeDecodeError || (e instanceof PyUncaught && e.type === "RecursionError")) return false;
    throw e;
  }
}

/** The ignored paths below `rec` not covered by a cleanup exemption. A folder that cannot be walked, or holds more than IGNORED_WALK_CAP entries, is named itself. */
export async function offendingIgnored(io: Io, root: string, rec: string, patterns: readonly string[], topLevel: readonly string[], copied: Copies | null = null): Promise<string[]> {
  const judged = (p: string): boolean => disposable(p, patterns) || (p.includes("/") && topLevel.includes(p.split("/")[0]!)) || disposableLink(io, root, p, patterns) || generatedPiSettings(io, root, p);
  if ((!rec.endsWith("/") && workflowCovered(io, root, rec, copied)) || judged(rec)) return [];
  if (!rec.endsWith("/")) return [rec];
  const step = stepper(io);
  const found: string[] = [];
  let seen = 0;
  const stack = [rec];
  try {
    for (let cur = stack.pop(); cur !== undefined; cur = stack.pop()) {
      for (const { name, dir } of scanNames(io.fs, below(root, cur))) {
        await step();
        if (++seen > IGNORED_WALK_CAP || dir === null) return [rec];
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
      for (const { name, dir } of scanNames(io.fs, cur)) {
        await step();
        seen++;
        if (fold(name) === ".git") return "nested";
        if (seen > IGNORED_WALK_CAP) return "too_large";
        if (dir === null) return "unreadable";
        if (dir) stack.push(join(cur, name));
      }
    }
  } catch (e) {
    if (isOSError(e) || isSandboxRefusal(e)) return "unreadable";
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

interface Left { skip: string[]; links: number; other: number; special: number; linkPaths: string[]; otherPaths: string[]; dirs: Map<string, EntryId> }
const nothingLeft = (): Left => ({ skip: [], links: 0, other: 0, special: 0, linkPaths: [], otherPaths: [], dirs: new Map() });
interface Found { rel: string; size: number; /** Float seconds, as `st_mtime`. */ mtime: number }

/** `_snapshot_files`: the regular files below `src`, sorted. What is no such file is counted in `left`. */
async function snapshotFiles(io: Io, src: string, skipAbs: string, left: Left): Promise<Found[]> {
  const step = stepper(io);
  const out: Found[] = [];
  const dirId = (p: string): EntryId | null => {
    try {
      const st = lstat(io.fs, p);
      return st.kind === "dir" ? st : null;
    } catch (e) {
      if (isOSError(e) || isSandboxRefusal(e)) return null;
      throw e;
    }
  };
  const root = dirId(src);
  const stack: { rel: string; id: EntryId }[] = root ? [{ rel: "", id: root }] : [];
  if (!root) left.otherPaths.push(".");
  for (let todo = stack.pop(); todo !== undefined; todo = stack.pop()) {
    const { rel, id } = todo;
    const folder = below(src, rel);
    const sameFolder = (): boolean => {
      const current = dirId(folder);
      return current !== null && sameEntryId(id, current);
    };
    if (!sameFolder()) {
      left.otherPaths.push(rel || ".");
      continue;
    }
    let entries: ReturnType<typeof scanNames>;
    try {
      entries = scanNames(io.fs, folder);
    } catch (e) {
      if (!isOSError(e) && !isSandboxRefusal(e)) throw e;
      left.otherPaths.push(rel || ".");
      continue;
    }
    const files: Found[] = [], dirs: typeof stack = [];
    const skipNames: string[] = [], links: string[] = [], other: string[] = [];
    let special = 0;
    for (const { name, dir, file } of entries) {
      await step();
      const r = rel ? `${rel}/${name}` : name;
      const skip = rel ? undefined : SNAPSHOT_SKIP.get(name.toLowerCase());
      if (skip !== undefined) {
        skipNames.push(skip);
        continue;
      }
      const full = below(src, r);
      try {
        if (isLink(io, full)) links.push(r);
        else if (norm(io, realpath(io, full)) !== skipAbs) {
          const st = lstat(io.fs, full);
          // POSIX DirEntry.stat is live. Windows caches the listed kind; a different live kind there is not a stable entry to walk or copy.
          if (PLATFORM === "win32" && ((dir !== null && dir !== (st.kind === "dir")) || (file !== null && file !== (st.kind === "file")))) other.push(r);
          else if (st.kind === "dir") dirs.push({ rel: r, id: st });
          else if (st.kind === "file") {
            const ns = (st.mtimeNs % 1_000_000_000n + 1_000_000_000n) % 1_000_000_000n;
            files.push({ rel: r, size: st.size, mtime: Number((st.mtimeNs - ns) / 1_000_000_000n) + Number(ns) * 1e-9 });
          } else if (st.kind === "socket" || st.kind === "fifo") special++; // no data: counted, never a reason to keep the folder
          else other.push(r);
        }
      } catch (e) {
        // Python's non-strict realpath keeps the spelling of an unreadable entry. The root refuses to resolve it, so do not walk or copy it.
        if (!isOSError(e) && !isSandboxRefusal(e)) throw e;
        other.push(r);
      }
    }
    if (!sameFolder()) {
      left.otherPaths.push(rel || ".");
      continue;
    }
    for (const file of files) out.push(file);
    for (const child of dirs) stack.push(child);
    left.dirs.set(rel, id);
    left.skip.push(...skipNames);
    for (const link of links) left.linkPaths.push(link);
    for (const unreadable of other) left.otherPaths.push(unreadable);
    left.special += special;
  }
  left.linkPaths.sort(cmpCodePoints);
  left.otherPaths.sort(cmpCodePoints);
  left.links = left.linkPaths.length;
  left.other = left.otherPaths.length;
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

/** `_copy_note`: bytes only, from a checked source. False means it moved or was replaced. */
function copyBytes(io: Io, src: string, dst: string, parent: EntryId): boolean {
  checkAbort(io);
  let from: EntryStat;
  try {
    from = lstat(io.fs, src);
  } catch (e) {
    if (isOSError(e) || isSandboxRefusal(e)) return false;
    throw e;
  }
  if (from.kind === "link") return false;
  try {
    const to = lexists(io, dst) ? lstat(io.fs, dst) : null;
    if (from.id && from.id === to?.id) throw new PyOSError("SameFileError"); // a hard link: writing the copy would empty the source first
    if (from.kind === "fifo" || to?.kind === "fifo") throw new PyOSError("SpecialFileError"); // opening one could wait for ever
    if (from.kind !== "file") return false;
    let bytes: Buffer;
    try {
      bytes = readChecked(io.fs, src, { parent, entry: from });
    } catch (e) {
      if (e instanceof EntryChanged || isSandboxRefusal(e)) return false;
      throw e;
    }
    io.fs.writeFile(dst, bytes);
    return true;
  } catch (e) {
    throw pyOpenError(e, [], PLATFORM);
  }
}
const changed = (): Precondition => new Precondition("worktree_dirty", "the .workflow/ folder changed while it was archived; nothing was removed");

export interface Snapshot {
  files: number;
  bytes: number;
  /** Blocking omissions and why. */
  leftOut: string[];
  /** Omitted disposable files and links, by workspace-relative path. */
  leftOutDisposable: string[];
  /** Sockets and pipes. */
  special: number;
  copied: Map<string, string>;
}

/**
 * Copies the regular files of `<ws>/.workflow/` to `dest`; no link is followed or copied. `since` (epoch seconds) leaves out older files, but not `ledger` with its
 * `.done.md` and `.log`. `budget` holds the bytes that are still allowed; a file over it is left out, a smaller later one still goes in.
 */
export async function archiveWorkflow(io: Io, ws: string, dest: string, { since, ledger, budget = { left: SNAPSHOT_CAP }, patterns = DEFAULT_DISPOSABLE }: { since?: number; ledger?: string; budget?: { left: number }; patterns?: readonly string[] } = {}): Promise<Snapshot> {
  const res: Snapshot = { files: 0, bytes: 0, leftOut: [], leftOutDisposable: [], special: 0, copied: new Map() };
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
  const disposableFiles = new Set(files.filter(({ rel }) => !keep.has(rel) && disposable(`.workflow/${rel}`, patterns)).map(({ rel }) => rel));
  files.sort((a, b) => Number(!keep.has(a.rel)) - Number(!keep.has(b.rel)) || Number(disposableFiles.has(a.rel)) - Number(disposableFiles.has(b.rel)) || cmpCodePoints(a.rel, b.rel));
  const omitted = res.leftOutDisposable;
  const step = stepper(io);
  const over: string[] = [];
  let [old, destLinks, moved] = [0, 0, 0];
  for (const { rel, size, mtime } of files) {
    await step();
    const workspaceRel = `.workflow/${rel}`;
    const canDiscard = disposableFiles.has(rel);
    const remainingDisposable = budget.left - Math.max(0, SNAPSHOT_CAP - SNAPSHOT_DISPOSABLE_CAP);
    if (linkInDest(io, dest, rel)) destLinks++; // a link that is in the archive folder already is never followed
    else if (since !== undefined && !keep.has(rel) && mtime < since) {
      if (canDiscard) omitted.push(workspaceRel);
      else old++;
    } else if (canDiscard && (remainingDisposable <= 0 || size > remainingDisposable)) omitted.push(workspaceRel);
    else if (size > budget.left) over.push(rel);
    else {
      const target = join(dest, ...rel.split("/"));
      makedirs(io, pyPathFor(PLATFORM).dirname(target));
      const slash = rel.lastIndexOf("/");
      const folder = slash < 0 ? "" : rel.slice(0, slash);
      if (!copyBytes(io, below(src, rel), target, left.dirs.get(folder)!)) {
        moved++;
        continue;
      }
      budget.left -= size;
      res.files++;
      res.bytes += size;
      res.copied.set(workspaceRel, target);
    }
  }
  let keptLinks = left.links;
  for (const rel of left.linkPaths) {
    const workspaceRel = `.workflow/${rel}`;
    if (disposable(workspaceRel.slice(0, workspaceRel.lastIndexOf("/") + 1), patterns)) {
      omitted.push(workspaceRel);
      keptLinks--;
    }
  }
  omitted.sort(cmpCodePoints);
  res.special = left.special;
  const lines: [number, string][] = [
    [keptLinks, "links"], [destLinks, "files whose archive path holds a link"], [left.other, "unreadable or special entries"],
    [moved, "files moved or replaced during the copy"], [old, "files older than the session"],
    [over.length, `files over the ${SNAPSHOT_CAP / 1024 / 1024} MiB cap: ${over.slice(0, SNAPSHOT_NAMES).map(cleanPath).join(", ")}${over.length > SNAPSHOT_NAMES ? ", ..." : ""}`],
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
export async function archiveBeforeRemove(ctx: GitContext, chk: WorktreeCheck, dest: string, patterns = DEFAULT_DISPOSABLE): Promise<{ dir: string; files: number; leftOutDisposable?: string[]; leftOutDisposableMore?: number } | null> {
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
  if (!text.isabs(dest) || isInside(io, realpath(io, target), realpath(io, dest), true)) throw new Precondition("bad_request", "workflowArchive must be an absolute path outside the worktree");
  if (norm(io, realpath(io, dest)) !== norm(io, text.normpath(dest))) throw new Precondition("bad_request", "workflowArchive or one of its parents is a link");
  let before: Found[], res: Snapshot, after: Found[];
  const beforeLeft = nothingLeft(), afterLeft = nothingLeft();
  try {
    makedirs(io, dest);
    const skip = norm(io, realpath(io, dest));
    before = await snapshotFiles(io, src, skip, beforeLeft);
    res = await archiveWorkflow(io, target, dest, { patterns });
    after = await snapshotFiles(io, src, norm(io, realpath(io, dest)), afterLeft);
  } catch (e) {
    if (!isOSError(e)) throw e;
    throw dirty(`the .workflow/ archive failed: ${reasonOf(e)}`);
  }
  if (res.leftOut.length > 0) throw dirty(`the .workflow/ archive left out: ${res.leftOut.join(", ")}; nothing was removed`);
  const same = before.length === after.length && before.every((f, i) => f.rel === after[i]!.rel && f.size === after[i]!.size && f.mtime === after[i]!.mtime);
  const samePaths = (a: string[], b: string[]): boolean => a.length === b.length && a.every((p, i) => p === b[i]);
  const omitted = new Set(res.leftOutDisposable);
  if (!same || !samePaths(beforeLeft.linkPaths, afterLeft.linkPaths) || beforeLeft.otherPaths.length > 0 || afterLeft.otherPaths.length > 0 ||
    before.some(({ rel }) => !res.copied.has(`.workflow/${rel}`) && !omitted.has(`.workflow/${rel}`)) || !(await workflowArchivable(ctx, target))) throw changed();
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
  return { dir: dest, files: res.files, ...disposableArchiveReport(res.leftOutDisposable) };
}

/** Bound the paths sent to the adapter so large package folders cannot truncate the JSON reply. */
export function disposableArchiveReport(omitted: readonly string[]): { leftOutDisposable?: string[]; leftOutDisposableMore?: number } {
  const shown = 3;
  return omitted.length ? { leftOutDisposable: omitted.slice(0, shown).map(cleanPath), leftOutDisposableMore: Math.max(0, omitted.length - shown) } : {};
}
