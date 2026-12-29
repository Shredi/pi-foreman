// `move` and `copy` of the safe_ops.py port (step 09 of the ts move). Nothing here replaces an existing target: a file moves by hard link and unlink, a copy creates each
// entry exclusively. A failed copy rolls back only entries that still match. A cancel is asked for before each git call and each file change and may arrive every 256 entries;
// the rollback never asks. A cancel, a source path outside the file root and a bug stay errors of their own, never `copy_failed`.
import { cmpCodePoints, type D, type V } from "./configvalue.ts";
import { copyExclusive, copyStat, link, lstat, mkdirExclusive, renameEntry, rmdirEntry, unlink } from "./fsroot-compat.ts";
import { type CopyIds, EntryChanged, type EntryStat, type ExpectedIds, sameEntryId, SizeCapError } from "./fsroot-ops.ts";
import { isSandboxRefusal, pyFsError, pyOpenError } from "./hookio.ts";
import { encodeSurrogateEscapes, LoneSurrogatePathError } from "./paritykit.ts";
import { pyPathFor as pathText } from "./pynorm.ts";
import { pyPathFor } from "./pypath.ts";
import { PyOSError, PyUncaught } from "./pytext.ts";
import { cleanPath } from "./safeops-archive.ts";
import { ActionError, checkAbort, checkedPaths, clean, type GitContext, isDevice, isDir, isFile, isLink, isOSError, join, lexists, opsConfig, type PathIo, type Paths, Precondition, realParent, realpath, type Step, stepper, tracked } from "./safeops-core.ts";

type Io = GitContext["io"];

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const dirname = (p: string): string => pyPathFor(process.platform).dirname(p);

type Destination = { path: string; display: string; parent: ExpectedIds["parent"] };
type Created = Destination & { entry: ExpectedIds["entry"] };

class CopyChanged extends ActionError {
  constructor(display: string) {
    const rel = cleanPath(process.platform === "win32" ? display.replaceAll("\\", "/") : display);
    super("copy_failed", `the destination changed during the copy: ${rel} (entries that could not be checked were left in place)`);
  }
}

function copyIdentity(io: Io, p: string, kind: "dir" | "file", display: string): EntryStat {
  try {
    const stat = lstat(io.fs, p);
    if (stat.kind === kind) return stat;
  } catch (e) {
    if (!isOSError(e) && !isSandboxRefusal(e)) throw e;
  }
  throw new CopyChanged(display);
}

function destination(io: Io, path: string, display: string): Destination {
  const parent = realParent(io, path);
  if (!parent) throw new CopyChanged(display);
  return { path, display, parent };
}

function checkHolding(io: Io, dst: Destination): void {
  if (!sameEntryId(destination(io, dst.path, dst.display).parent, dst.parent)) throw new CopyChanged(dst.display);
}

function checkCreated(io: Io, dst: Created): void {
  checkHolding(io, dst);
  if (!sameEntryId(copyIdentity(io, dst.path, dst.entry.kind === "dir" ? "dir" : "file", dst.display), dst.entry)) throw new CopyChanged(dst.display);
}

function checkCopyError(io: Io, e: unknown, dst: Destination | Created): void {
  if (e instanceof EntryChanged) throw new CopyChanged(dst.display);
  if (isSandboxRefusal(e)) { // Only translate a sandbox refusal when the destination actually changed.
    if ("entry" in dst) checkCreated(io, dst);
    else checkHolding(io, dst);
  }
}

/** The error Python raises for a failed file call; `names` are the paths as the program passed them. */
const osError = (e: unknown, ...names: string[]): unknown => (isOSError(e) || e instanceof LoneSurrogatePathError ? pyFsError(e, names, process.platform) : e);

/** Runs a file change on `names`; no change starts after a cancel. */
function change<T>(io: Io, fn: () => T, names: string[], dst?: Destination): T {
  checkAbort(io);
  try {
    return fn();
  } catch (e) {
    if (dst) checkCopyError(io, e, dst);
    throw osError(e, ...names);
  }
}

const appeared = (before: string): Precondition => new Precondition("dst_exists", `the destination appeared before the ${before}`);

/** `_exclusive_copy_file`; with `before`, an existing target is the refusal `dst_exists`. */
function copyFile(io: Io, src: string, dst: Destination, budget?: bigint, before?: string): { bytes: number; entry: Created["entry"] } {
  checkAbort(io);
  const ids: CopyIds = { parent: dst.parent };
  try {
    const bytes = copyExclusive(io.fs, src, dst.path, budget === undefined ? undefined : Number(budget), ids);
    if (!ids.entry) throw new CopyChanged(dst.display);
    return { bytes, entry: ids.entry };
  } catch (e) {
    checkCopyError(io, e, ids.entry ? { ...dst, entry: ids.entry } : dst);
    if (e instanceof SizeCapError) throw new ActionError("size_cap", "the source grew past copyMaxBytes during the copy");
    if (before !== undefined && codeOf(e) === "EEXIST") throw appeared(before);
    const file = isOSError(e) && ["open", "read", "write", "close"].includes((e as NodeJS.ErrnoException).syscall ?? ""); // else a call for mode or times
    throw file ? pyOpenError(e, named(e, src, dst.path), process.platform) : osError(e, ...named(e, src, dst.path));
  }
}

/** `shutil.copystat`. */
function copyFacts(io: Io, src: string, dst: Created): void {
  checkAbort(io);
  try {
    copyStat(io.fs, src, dst.path, dst);
  } catch (e) {
    checkCopyError(io, e, dst);
    throw osError(e, ...named(e, src, dst.path));
  }
}

function noticeFolder(io: Io, dst: Destination): Created {
  const entry = copyIdentity(io, dst.path, "dir", dst.display);
  checkHolding(io, dst);
  return { ...dst, entry };
}

/** The path of the two that a failed call names; none for a failed read or write. */
function named(e: unknown, src: string, dst: string): string[] {
  const { path } = e as NodeJS.ErrnoException;
  return path === undefined ? [] : [path === textOf(src) ? src : dst];
}
/** A path as Node writes it into an error: U+FFFD for a raw byte. */
const textOf = (p: string): string => (process.platform === "win32" ? p : encodeSurrogateEscapes(p).toString());

const answerOf = (action: string, p: Paths, more: [string, V][] = []): D => new Map<string, V>([["action", action], ["src", p.relSrc], ["dst", p.relDst], ...more]);

export async function opMove(ctx: GitContext, req: D): Promise<D> {
  const { io } = ctx;
  const p = await checkedPaths(ctx, req);
  if (await tracked(ctx, p.root, p.relSrc)) {
    if (!(await clean(ctx, p.root, p.relSrc))) throw new Precondition("src_dirty", "the tracked source has uncommitted changes");
    await ctx.git(["mv", "--", p.relSrc, p.relDst], p.root, true); // no -f: refuses an existing dst
    return answerOf("git_mv", p);
  }
  if (isFile(io, p.src) && !isLink(io, p.src)) {
    checkAbort(io);
    try {
      link(io.fs, p.src, p.dst); // fails if dst exists: atomic no-overwrite
    } catch (e) {
      if (codeOf(e) === "EEXIST") throw appeared("move");
      if (!isOSError(e)) throw osError(e);
      copyFile(io, p.src, destination(io, p.dst, p.relDst), undefined, "move"); // hard links unsupported here
    }
    change(io, () => unlink(io.fs, p.src), [p.src]);
    return answerOf("rename_file", p);
  }
  // Directory or untracked symlink: check, then rename (on POSIX a file that appears in between is replaced, as in Python).
  if (lexists(io, p.dst)) throw appeared("move");
  change(io, () => renameEntry(io.fs, p.src, p.dst), [p.src, p.dst]);
  return answerOf(isDir(io, p.dst) && !isLink(io, p.dst) ? "rename_dir" : "rename_link", p);
}

interface Entry { rel: string; dir: boolean }

function lstatOf(io: PathIo, p: string): EntryStat {
  try {
    return lstat(io.fs, p);
  } catch (e) {
    throw osError(e, p);
  }
}

/** `_scan`: what lies below `top`, a folder before its content; refuses links, special files and more than `cap` bytes. */
async function scan(io: Io, top: string, cap: bigint, step: Step): Promise<Entry[]> {
  const entries: Entry[] = [];
  let total = 0n;
  const stack = [""];
  for (let rel = stack.pop(); rel !== undefined; rel = stack.pop()) {
    const dir = join(top, rel);
    let names: string[];
    try {
      names = io.fs.readdir(dir);
    } catch (e) {
      throw osError(e, dir);
    }
    for (const name of names.sort(cmpCodePoints)) {
      await step();
      const r = join(rel, name);
      const { kind, size } = isDevice(name) ? { kind: "other", size: 0 } : lstatOf(io, join(top, r));
      if (kind === "link") throw new Precondition("src_symlink", `the source contains a symlink or junction: ${r}`);
      if (kind !== "dir" && kind !== "file") throw new Precondition("src_not_regular", `the source contains a special file: ${r}`);
      if (kind === "dir") stack.push(r);
      else if ((total += BigInt(size)) > cap) throw tooLarge(cap);
      entries.push({ rel: r, dir: kind === "dir" });
    }
  }
  return entries;
}
const tooLarge = (cap: bigint): Precondition => new Precondition("size_cap", `the source is larger than copyMaxBytes (${cap})`);

/** A list of absolute paths at the top level of the request, never from `args`. */
function rootList(req: D, key: string): string[] {
  const roots = req.get(key) ?? [];
  if (!Array.isArray(roots) || !roots.every((r): r is string => typeof r === "string" && r !== "" && !r.includes("\0") && pathText(process.platform).isabs(r))) {
    throw new Precondition("bad_request", `${key} must be a list of absolute paths`);
  }
  return roots;
}
const realRoots = (io: PathIo, req: D, key: string): string[] => rootList(req, key).filter((r) => isDir(io, r)).map((r) => realpath(io, r));

export async function opCopy(ctx: GitContext, req: D): Promise<D> {
  const { io } = ctx;
  const srcRoots = [...rootList(req, "pinnedSrcRoots"), ...realRoots(io, req, "srcRoots")]; // a pinned root is taken as it is
  const p = await checkedPaths(ctx, req, srcRoots, realRoots(io, req, "dstRoots"));
  const cap = opsConfig(req.get("config")).copyMaxBytes;
  const { kind, size } = lstatOf(io, p.src);
  if (kind === "link") throw new Precondition("src_symlink", "the source is a symlink or junction");
  if (kind === "file") {
    if (BigInt(size) > cap) throw tooLarge(cap);
    const { bytes } = copyFile(io, p.src, destination(io, p.dst, p.relDst), cap, "copy");
    return answerOf("copy_file", p, [["bytes", BigInt(bytes)]]);
  }
  if (kind !== "dir") throw new Precondition("src_not_regular", "the source is neither a regular file nor a directory");
  const dst = destination(io, p.dst, p.relDst);
  const step = stepper(io);
  const entries = await scan(io, p.src, cap, step);
  checkAbort(io);
  try {
    mkdirExclusive(io.fs, p.dst, undefined, dst); // fails if it exists
  } catch (e) {
    checkCopyError(io, e, dst);
    throw codeOf(e) === "EEXIST" ? appeared("copy") : osError(e, p.dst);
  }
  const top = noticeFolder(io, dst);
  const created = new Map<string, Created>([[top.path, top]]);
  let budget = cap;
  try {
    for (const { rel, dir } of entries) {
      await step();
      const target = join(p.dst, rel);
      const item: Destination = { path: target, display: join(p.relDst, rel), parent: created.get(dirname(target))!.entry };
      if (dir) {
        change(io, () => mkdirExclusive(io.fs, target, undefined, item), [target], item);
        created.set(target, noticeFolder(io, item));
      } else {
        const { bytes, entry } = copyFile(io, join(p.src, rel), item, budget);
        budget -= BigInt(bytes);
        created.set(target, { ...item, entry });
      }
    }
    for (const { rel, dir } of entries.toReversed()) { // deepest first, so that the times of the folders stay
      if (!dir) continue;
      await step();
      copyFacts(io, join(p.src, rel), created.get(join(p.dst, rel))!);
    }
    copyFacts(io, p.src, top);
  } catch (e) {
    let changed: CopyChanged | undefined;
    for (const item of [...created.values()].reverse()) {
      try {
        checkCreated(io, item);
        if (item.entry.kind === "dir") rmdirEntry(io.fs, item.path, true, item);
        else unlink(io.fs, item.path, { ...item, plainParent: true });
      } catch (failure) {
        if (failure instanceof CopyChanged) changed ??= failure;
        else if (failure instanceof EntryChanged) changed ??= new CopyChanged(item.display);
        // The delete itself is best effort; always attempt the remaining entries.
      }
    }
    if (changed && !(e instanceof CopyChanged) && (e instanceof ActionError || e instanceof PyOSError || e instanceof PyUncaught)) throw changed;
    throw e instanceof PyOSError || e instanceof PyUncaught ? new ActionError("copy_failed", `${e.message} (partial copy rolled back)`) : e;
  }
  return answerOf("copy_dir", p, [["files", BigInt(entries.filter((e) => !e.dir).length)]]);
}
