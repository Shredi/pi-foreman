// The file operations on an entry itself (a link, never its target) that FileRoot (paritykit.ts) lacked: what `safe_ops.py`, `foreman_trust.py` and the session
// registry need of Python's `os` and `shutil`. createFileRoot spreads them into the root; fsroot-compat.ts has the wrappers for a root without them.
//
// - Every path goes through the root's check with the last name unresolved: a link that points out of the root can be looked at, moved and removed, while a path
//   *through* such a link throws. The older `lexists`, `rename` and `rmdir` check the target of the last link too and stay as they are for the other ports.
// - Errors carry the errno code Python has. Where Node differs on Windows (fixtures/safeops-os-probe.win32.jsonl) the member acts as Python: a rename never replaces
//   an existing entry, a read-only entry is not deleted, `rmdir` of a file link is ENOTDIR. "Access denied" stays libuv's EPERM (Python: EACCES): same text in pytext.ts.
// - A path goes through a step only when the system says what the step is (`walkStat`): only "does not exist" means that no link is there.
// - Windows: whether an entry is a link comes from the listing of its parent. Only a Dirent shows every reparse mark (link, junction, mounted volume, a mark of
//   another program), and `lstat` fails with EACCES on a mark no driver handles.
//
// Differences from Python that stay:
// - Windows: a file that appears at the target between the check and the rename can be replaced.
// - `rmtree` works by path (Node has no openat): it checks each folder on both sides of the listing, but does not hold it open. Right before each
//   unlink and rmdir it checks that the folder holding the entry is still the one it listed (one `lstat`; a link inside the root above the top must still be the
//   same link to the same folder). A folder swapped for a link between that check and the system call (one call apart) still lets that one call act behind the
//   link: one entry of that name, or one empty folder, outside the root. Before the walk the root checks the path of the top again; a link on it pointed out
//   at the first looks, back for that check and out again before the walk's first look (three swaps, each in the gap between two calls) still lets the walk run
//   behind it.
// - An untracked folder that changes during recursive removal can report `untracked_outside` here and `os_error` in Python. A swap between the final check and
//   the call stays possible in both versions. The archive checks the open source file and its snapshotted parent before reading; it does not pin the archive
//   destination or the identity of the whole notes folder across archive and removal.
// - `writeTempExclusive` after a failure removes the new file only when the folder at its path is still the one it was made in and the entry is still that file;
//   otherwise it stays (Python unlinks whatever the path names then).
// - Windows `rmtree`: a folder with a foreign mark is refused at the top and never entered inside (Python walks into it when a driver answers): less is removed.
// - Windows `writeTempExclusive`: any existing entry at the target is EEXIST; Python creates the missing target of a dangling link.
// - Windows, an entry access is denied to: `lstat`, `scandir` and `rmtree` refuse with EACCES where Python takes the facts from the listing; it always counts as there.
// - A path that leads through an entry `lstat` fails on (ClosedStep) is refused with a sandbox refusal, never with the errno: ports go on after an EACCES or EPERM of a
//   call (worktree setup, trust, registry), and Python lets the system try.
// - `copyStat` with expected ids checks them again between the times and the mode; Python checks once, before `shutil.copystat`. A swap in between is refused here only.
// - Copied times go through Node's float seconds: up to 2 microseconds off (`copyTimes`).
import { randomInt } from "node:crypto";
import * as fs from "node:fs";
import { fileIdOf, sameFileId } from "./fileid.ts";
import type { Effect, FileRoot } from "./paritykit.ts";
import { rawPath as path } from "./rawpath.ts";

export type EntryKind = "file" | "dir" | "link" | "fifo" | "socket" | "other";

/** `os.lstat`, reduced; `link` is what `safe_ops.is_link` calls one. A Windows entry whose mark no driver handles has zeros. */
export interface EntryStat {
  kind: EntryKind;
  size: number;
  /** Permission and special bits. */
  mode: number;
  mtimeNs: bigint;
  /** The identity of the file (fileid.ts), equal for its hard links; null or missing when it is not known. */
  id?: string | null;
  /** Decimal `st_dev`, even when the file system gives no inode. */
  dev?: string;
}

export type EntryId = Pick<EntryStat, "dev" | "id">;
/** The checked entry can also carry its kind, so a change of kind is detectable without an inode. */
export interface ExpectedIds {
  parent: EntryId;
  entry: EntryId & { kind?: EntryKind };
  /** For `unlink`: the holding folder must also still be its own real path. */
  plainParent?: boolean;
}
/** The identity of the holding folder, which must be a plain folder at its own real path for the calls of a copy; a successful `copyExclusive` fills in the one of the new file. */
export type CopyIds = Pick<ExpectedIds, "parent"> & Partial<Pick<ExpectedIds, "entry">>;
export const sameEntryId = (a: EntryId, b: EntryId): boolean => a.dev === b.dev && (a.id ?? null) === (b.id ?? null);

export interface EntryOps {
  lstat(p: string): EntryStat;
  /** Up to `maxBytes` from the start of a file, with the path checks of `readFile`. */
  readPrefix(p: string, maxBytes: number): Buffer;
  /** Reads only a regular file whose open handle still matches its path and whose plain parent still matches the snapshot. */
  readChecked(p: string, ids: ExpectedIds): Buffer;
  /** `os.scandir(p)` in the OS order with the `lstat` of each entry; a failed look throws. */
  scandir(p: string): ({ name: string } & EntryStat)[];
  /** `os.scandir(p)` in the OS order. Keep the listed names and kinds, even if they can no longer be looked at. Null flags mean the kind is unknown. */
  scanNames(p: string): { name: string; dir: boolean | null; file: boolean | null }[];
  /** `os.path.lexists(p)`. */
  entryExists(p: string): boolean;
  /** `os.link`: fails when the target exists. */
  link(from: string, to: string): void;
  /** `os.rename`. */
  renameEntry(from: string, to: string): void;
  /** `os.unlink`: never recursive; a folder link or junction on Windows is removed as a link. */
  unlink(p: string, ids?: ExpectedIds): void;
  /** `os.rmdir`, optionally only through a parent that is still its own real path. */
  rmdirEntry(p: string, plainParent?: boolean, ids?: ExpectedIds): void;
  /** `os.mkdir(p, mode)`: fails when `p` exists. */
  mkdirExclusive(p: string, mode?: number, ids?: Pick<ExpectedIds, "parent">): void;
  /** Copies a regular file exclusively, with its mode and times; returns bytes, and fills ids.entry when given. A failure rolls back only the entry it made. */
  copyExclusive(from: string, to: string, budget?: number, ids?: CopyIds): number;
  /** `shutil.copystat` between two files or two folders: times, then mode (no file flags, no extended attributes). */
  copyStat(from: string, to: string, ids?: ExpectedIds): void;
  /** `tempfile.mkstemp` plus the write: a new file `<dir>/<prefix><random><suffix>` with mode 0600; returns its path. A failed write removes it. */
  writeTempExclusive(dir: string, prefix: string, suffix: string, data: string | Uint8Array): string;
  /** `shutil.rmtree`: links are leaves, the first error stops it. `step` runs before each removal; it may wait or throw. */
  rmtree(p: string, step?: () => void | Promise<void>, ids?: ExpectedIds): Promise<void>;
}

/** A checked path no longer names the expected parent or entry. It has no system errno. */
export class EntryChanged extends Error {
  override name = "EntryChanged";
}

/** The source of `copyExclusive` holds more bytes than the budget. */
export class SizeCapError extends Error {
  override name = "SizeCapError";
}

/** The closures of createFileRoot. */
export interface EntryContext {
  win: boolean;
  /** The real path of the root: known to be no link. */
  root: string;
  resolve(p: string, write: boolean): string;
  resolveEntry(p: string, write: boolean): string;
  /** `os.path.realpath(p)`. */
  realpath(p: string): string;
  normalized(p: string): string;
  note(e: Effect): void;
  /** Someone listens to `note`: only then is a copy read back for its bytes. */
  recording: boolean;
  fsArg(p: string): string | Buffer;
  fsdecode(b: Buffer): string;
  blobOfBytes(b: Buffer): string | { b64: string };
}

/** `st` is null for a Windows entry that is there but cannot be looked at: no driver handles its mark, or access is denied. */
interface Look { st: fs.BigIntStats | null; link: boolean }

const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | undefined)?.code;
const errnoError = (code: string, syscall: string, p: string): Error => Object.assign(new Error(`${code}: ${syscall} '${p}'`), { code, syscall, path: p });
const NAME_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** Node takes a negative number as "now" but accepts negative numeric strings. Format exact decimal seconds from ns. */
export function utimeSeconds(ns: bigint): string {
  const neg = ns < 0n ? "-" : "";
  const abs = ns < 0n ? -ns : ns;
  const frac = abs % 1_000_000_000n;
  return frac === 0n ? `${neg}${abs / 1_000_000_000n}` : `${neg}${abs / 1_000_000_000n}.${String(frac).padStart(9, "0")}`;
}

/** An error of the system, not of Node. */
export const errnoCode = (e: unknown): boolean => /^E[A-Z0-9]+$/.test(codeOf(e) ?? "");

/** The system says that nothing is there. */
const isMissing = (e: unknown): boolean => /^(ENOENT|ENOTDIR)$/.test(codeOf(e) ?? "");
/** `isMissing`, or a NUL in the name: no entry can have such a name. */
const isAbsent = (e: unknown): boolean => isMissing(e) || codeOf(e) === "ERR_INVALID_ARG_VALUE";

/** A step below the root that cannot be looked at: it may be a link to any place, so nothing is done with the path. A sandbox refusal; `askPath` and `readPath` tell it from the others. */
export class ClosedStep extends Error {
  readonly at: string;
  readonly errno: string;
  constructor(at: string, errno = "UNKNOWN") {
    super(`file access outside the sandbox: an entry that cannot be looked at: ${at}`);
    this.at = at;
    this.errno = errno;
  }
}

/**
 * The path of a plain question (`exists`, `isFile` and the like), null behind a closed step: the answer is then false or null, and the system is not asked. That answer
 * holds no path and nothing of what lies there, and it opens no way: no member takes it as leave to act, each judges its own path from the start. A root that is a
 * whole drive needs it: it holds folders of other users.
 */
export function askPath(place: () => string): string | null {
  try {
    return place();
  } catch (e) {
    if (e instanceof ClosedStep) return null;
    throw e;
  }
}

/** The path of a call that reads content or a listing. A closed step throws the system's error: nothing is read, and a port reports it as Python does. */
export function readPath(place: () => string): string {
  try {
    return place();
  } catch (e) {
    throw e instanceof ClosedStep ? errnoError(e.errno, "lstat", e.at) : e;
  }
}

/**
 * `lstat` of one step of the walks in paritykit.ts (`arg`: the step as Node takes it), undefined when nothing is there. Any other error stops the path, on every system
 * and whatever its code: the step may be a link, and nobody can say where to. What a later call on the path would do is no reason to go on. At or above the root (not
 * `within`) an error is null: these steps are the root's own real path, so none is a link.
 */
export function walkStat(step: string, arg: string | Buffer, within: boolean): fs.BigIntStats | null | undefined {
  try {
    return fs.lstatSync(arg, { bigint: true });
  } catch (e) {
    if (isAbsent(e)) return undefined;
    if (!within) return null;
    throw new ClosedStep(step, codeOf(e));
  }
}

/** `walkStat` for Windows, where the real path and the listing may still tell of a way out: the error that stops the path comes back beside a null. */
export function winLook(step: string, within: boolean): [st: ReturnType<typeof walkStat>, closed?: Error] {
  try {
    return [walkStat(step, step, within)];
  } catch (e) {
    return [null, e as Error];
  }
}

/**
 * The link mark of a Windows entry in the listing of its parent, undefined when it is not listed. A name spelled in another way (case, short name) is found by its file
 * id; throws when it is not found and an entry could not be compared.
 */
function winMark(abs: string, st: fs.BigIntStats | null): boolean | undefined {
  const name = path.basename(abs);
  const all = fs.readdirSync(path.dirname(abs), { withFileTypes: true });
  let failed: Error | undefined;
  const same = (e: fs.Dirent): boolean => {
    try {
      const it = fs.lstatSync(path.join(path.dirname(abs), e.name), { bigint: true });
      return it.ino === st!.ino && it.dev === st!.dev;
    } catch (err) {
      if (!isAbsent(err)) failed ??= err as Error;
      return false;
    }
  };
  const hit = all.find((e) => e.name === name) ?? all.find((e) => e.name.toLowerCase() === name.toLowerCase()) ?? (st ? all.find(same) : undefined);
  if (!hit && failed) throw failed;
  return hit?.isSymbolicLink();
}

/**
 * The real path of one step of the walk in paritykit.ts on Windows, for an entry `lstat` shows as no link, or fails on (`st` null: below the root the caller stops the path
 * after this). It restores disk casing, expands short names and follows a mounted volume; the caller checks the answer. Without an answer the spelling stays
 * - at or above the root (not `within`): these steps are the root's own real path, and their folders are not ours to list;
 * - for an entry the listing shows without a link mark: it leads nowhere else;
 * - for one the listing lacks, when the real path says too that nothing is there: it was deleted after `lstat` found it.
 * With a link mark, or when neither tells what the entry is, the step is refused.
 */
export function winRealStep(abs: string, st: fs.BigIntStats | null, within: boolean): string {
  try {
    return fs.realpathSync.native(abs);
  } catch (e) {
    if (!within) return abs;
    let mark: boolean | undefined;
    try {
      mark = winMark(abs, st);
    } catch {
      mark = st !== null; // null: nothing at all is known, the caller's stop says that
    }
    if (mark ?? (st === null || !isMissing(e))) throw new Error(`file access outside the sandbox: a link without a known target: ${abs}`);
    return abs;
  }
}

export function createEntryOps(c: EntryContext): EntryOps & ThisType<FileRoot & EntryOps> {
  const { win } = c;
  const fsArg = (p: string): string | Buffer => c.fsArg(p);

  type ListedKind = "dir" | "file" | "other";
  const listedKind = (e: fs.Dirent): ListedKind => e.isSymbolicLink() ? "other" : e.isDirectory() ? "dir" : e.isFile() ? "file" : "other";
  /** Names in the OS order (`readdir` would sort them), on Windows with the link mark. */
  const list = (abs: string): { name: string; mark: boolean; kind?: ListedKind }[] => {
    const dir = fs.opendirSync(fsArg(abs), { encoding: (win ? "utf8" : "buffer") as BufferEncoding });
    try {
      const out: ReturnType<typeof list> = [];
      for (let e = dir.readSync() as fs.Dirent | Buffer | null; e; e = dir.readSync()) {
        const name = (Buffer.isBuffer(e) ? e : e.name) as string | Buffer; // Bun gives the bare name for the buffer encoding
        out.push({ name: Buffer.isBuffer(name) ? c.fsdecode(name) : name, mark: win && (e as fs.Dirent).isSymbolicLink(), kind: Buffer.isBuffer(e) ? undefined : listedKind(e) });
      }
      return out;
    } finally {
      dir.closeSync();
    }
  };

  const stat = (abs: string): fs.BigIntStats | null => {
    try {
      return fs.lstatSync(fsArg(abs), { bigint: true });
    } catch (e) {
      if (win && (codeOf(e) === "EACCES" || codeOf(e) === "EPERM")) return null;
      throw e;
    }
  };

  /** Bun's raw listing has only names. Use its text listing for kinds; for a raw-only name use lstat, but keep the name if that look fails. */
  const kinds = (abs: string): ReturnType<typeof list> => {
    const text = new Map<string, ListedKind>();
    if (process.versions.bun && !win) {
      // Do not decode a raw folder path just to ask for its text listing.
      if (!/[\udc80-\udcff]/.test(abs)) for (const e of fs.readdirSync(abs, { withFileTypes: true })) text.set(e.name, listedKind(e));
    }
    return list(abs).map((e) => {
      if (e.kind !== undefined) return e;
      const kind = text.get(e.name);
      if (kind !== undefined) return { ...e, kind };
      try {
        const st = stat(path.join(abs, e.name));
        return { ...e, kind: st?.isDirectory() ? "dir" : st?.isFile() ? "file" : "other" };
      } catch (error) {
        if (!errnoCode(error)) throw error;
        return e;
      }
    });
  };

  /** `winMark`, not asked for the root: its parent lies outside. */
  const marked = (abs: string, st: fs.BigIntStats | null): boolean => {
    if (path.dirname(abs) === abs || abs.toLowerCase() === c.root.toLowerCase()) return false;
    const mark = winMark(abs, st);
    if (mark === undefined) throw errnoError(st ? "ENOENT" : "EACCES", "lstat", abs);
    return mark;
  };

  const look = (abs: string): Look => {
    const st = stat(abs);
    if (!win || st?.isSymbolicLink()) return { st, link: st!.isSymbolicLink() };
    const link = marked(path.resolve(abs), st);
    if (!st && !link) throw errnoError("EACCES", "lstat", abs);
    return { st, link };
  };
  /**
   * Something is there, on Windows also when it cannot be looked at: the callers that act take a free name from this. On POSIX only `entryExists` asks, and any error is
   * false, as in Python: the entry lies in the root, the walk has passed every step before it, and the members that act on an entry never follow it.
   */
  const exists = (abs: string): boolean => {
    try {
      stat(abs);
      return true;
    } catch (e) {
      return win && !isAbsent(e);
    }
  };

  const entryStat = ({ st, link }: Look): EntryStat => ({
    kind: link ? "link" : st!.isDirectory() ? "dir" : st!.isFile() ? "file" : st!.isFIFO() ? "fifo" : st!.isSocket() ? "socket" : "other",
    size: Number(st?.size ?? 0),
    mode: Number(st?.mode ?? 0) & 0o7777,
    mtimeNs: st?.mtimeNs ?? 0n,
    id: st && fileIdOf(st),
    dev: st?.dev.toString(),
  });

  const listedLook = (full: string, mark: boolean): Look => {
    const st = stat(full);
    if (!st && !mark) throw errnoError("EACCES", "lstat", full);
    // The listed mark is not leave to rmdir a plain folder that has replaced a link. Mounted volumes need the live mark: their stat shows a folder.
    return { st, link: Boolean(st?.isSymbolicLink()) || (mark && (!st || marked(full, st))) };
  };

  // On POSIX a listed leaf is unlinked without a stat. On Windows the look is for the read-only and link handling, not a reason to drop a missing leaf.
  const children = (abs: string): ({ path: string; folder: boolean; seen: Look | null })[] => kinds(abs).map(({ name, mark, kind }) => {
    const full = path.join(abs, name);
    const folder = kind === "dir" && !mark;
    if (!win && !folder) return { path: full, folder, seen: null };
    let seen: Look | null = null;
    try {
      seen = listedLook(full, mark);
    } catch (e) {
      if (codeOf(e) !== "ENOENT") throw e;
    }
    return { path: full, folder, seen };
  });

  /** The read-only mark of a Windows entry: libuv takes it off and deletes, Python's calls refuse. */
  const readOnly = (st: fs.BigIntStats | null): st is fs.BigIntStats => win && st !== null && (st.mode & 0o200n) === 0n;

  /** `os.unlink` for an entry already looked at; `checkParent` runs directly before each system call that deletes. */
  const unlinkAt = (abs: string, { st, link }: Look, checkParent?: () => void): void => {
    if (win && st) {
      if (readOnly(st) && !st.isDirectory()) throw errnoError("EACCES", "unlink", abs);
      if (link && !st.isFile()) {
        checkParent?.();
        try {
          fs.rmdirSync(abs); // a folder link, a junction or a mounted volume: takes the entry, never what lies behind it
          return;
        } catch (e) {
          if (!st.isSymbolicLink() || (codeOf(e) !== "ENOENT" && codeOf(e) !== "ENOTDIR")) throw e; // else a file link
        }
      }
    }
    checkParent?.();
    fs.unlinkSync(fsArg(abs));
  };

  /** A read-only folder, folder link or junction. Not a mounted volume: there `lstat` shows the mode of the volume's root, not of the entry. */
  const readOnlyFolder = (abs: string): boolean => {
    if (!win || !exists(abs)) return false; // a missing entry has no mark
    const st = stat(abs);
    if (!readOnly(st)) return false; // also for an entry access is denied to: `rmdir` takes the entry itself, never what lies behind it
    if (st.isDirectory()) return !look(abs).link;
    try {
      fs.accessSync(abs, fs.constants.W_OK); // for a read-only entry this passes only when it is of the folder kind, which `lstat` does not tell of a link
      return true;
    } catch {
      return false; // a file link, or unknown: `rmdir` takes the entry itself, never what lies behind it
    }
  };

  const rmdirAt = (abs: string, checkParent?: () => void): void => {
    if (readOnlyFolder(abs)) throw errnoError("EACCES", "rmdir", abs);
    checkParent?.();
    try {
      fs.rmdirSync(fsArg(abs));
    } catch (e) {
      if (win && codeOf(e) === "ENOENT" && exists(abs)) throw errnoError("ENOTDIR", "rmdir", abs);
      throw e;
    }
  };

  const topLink = (): EntryChanged => new EntryChanged("Cannot call rmtree on a symbolic link");

  /** The same file by `ino` and `dev`. Inode zero is unknown: two unknown inodes still compare by device and kind. */
  const sameId = (a: fs.BigIntStats, b: fs.BigIntStats): boolean => a.ino === b.ino && a.dev === b.dev;

  /**
   * A folder and its identity when it was looked at. With `behind` the path is a link (allowed inside the root) at the time of the look: `st` is the link's own
   * identity and `behind` the folder it led to. null: the folder above the root, which could not be looked at.
   */
  type Held = { path: string; st: fs.BigIntStats; behind?: fs.BigIntStats } | null;
  /**
   * The check right before a delete: the folder that holds the entry is still the folder that was looked at, by one `lstat` of its path (and a `stat` for a held
   * link). A link, junction or mounted volume put in its place, or in the place of a folder above it, is another file and has another identity; a held link must
   * be the same link and lead to the same folder. A folder that is gone lets the delete fail as before.
   */
  const sameFolder = (held: Held, strict = false) => (): void => {
    if (!held) return;
    let now: fs.BigIntStats;
    try {
      now = fs.lstatSync(fsArg(held.path), { bigint: true });
      if (held.behind) {
        if (!now.isSymbolicLink() || !sameId(now, held.st)) throw topLink();
        now = fs.statSync(fsArg(held.path), { bigint: true });
      } else if (now.isSymbolicLink()) throw topLink();
    } catch (e) {
      if (isMissing(e)) {
        if (strict) throw errnoError("ENOENT", "lstat", held.path);
        return;
      }
      if (strict) throw topLink();
      throw e;
    }
    if (!now.isDirectory() || !sameId(now, held.behind ?? held.st)) throw topLink();
  };

  /** The folder that holds the entry of a call (the folder above the top of `rmtree`, the folder of a new file); a link there is held with the folder it leads to. */
  const holdFolder = (dir: string): NonNullable<Held> => {
    const st = fs.lstatSync(fsArg(dir), { bigint: true });
    return st.isSymbolicLink() ? { path: dir, st, behind: fs.statSync(fsArg(dir), { bigint: true }) } : { path: dir, st };
  };

  /** The holding folder is checked by its target when links are allowed, otherwise it must itself be a plain folder. */
  const checkParentId = (abs: string, expected: EntryId, plain = false): void => {
    const dir = path.dirname(abs);
    let current: EntryStat;
    try {
      if (plain) current = entryStat(look(dir));
      else {
        const held = holdFolder(dir);
        current = entryStat({ st: held.behind ?? held.st, link: false });
      }
    } catch (e) {
      throw new EntryChanged("the holding folder changed", { cause: e });
    }
    if (current.kind !== "dir" || !sameEntryId(current, expected)) throw new EntryChanged("the holding folder changed");
  };

  /** Is the folder that holds `abs` still its own real path: did no link take its place or that of a folder above it? Only for a path whose parent was resolved before. */
  const parentIsReal = (abs: string, realpath = (p: string): string => c.realpath(p)): boolean => {
    const parent = path.dirname(abs);
    const real = realpath(parent);
    return win ? real.toLowerCase() === parent.toLowerCase() : real === parent;
  };

  /** The holding folder of a path that was resolved before: the plain folder that was looked at, still at its own real path. An error is a mismatch. */
  const checkRealParent = (abs: string, expected: EntryId, realpath?: EntryContext["realpath"]): void => {
    checkParentId(abs, expected, true);
    let real: boolean;
    try {
      real = parentIsReal(abs, realpath);
    } catch (e) {
      throw new EntryChanged("the holding folder changed", { cause: e });
    }
    if (!real) throw new EntryChanged("the holding folder changed");
  };

  const entryForChange = (abs: string): Look => {
    try {
      return look(abs);
    } catch (e) {
      if (codeOf(e) === "ENOENT") throw e;
      throw new EntryChanged("the entry changed", { cause: e });
    }
  };
  const checkEntryId = (found: Look, expected: ExpectedIds["entry"]): void => {
    const current = entryStat(found);
    if ((expected.kind !== undefined && current.kind !== expected.kind) || !sameEntryId(current, expected)) throw new EntryChanged("the entry changed");
  };
  const lookBeforeChange = (abs: string, ids?: ExpectedIds): Look => {
    if (!ids) return look(abs);
    let found: Look;
    try {
      found = entryForChange(abs);
    } catch (e) {
      if (codeOf(e) === "ENOENT") (ids.plainParent ? checkRealParent : checkParentId)(abs, ids.parent);
      throw e;
    }
    checkEntryId(found, ids.entry);
    return found;
  };
  const checkIds = (abs: string, ids: ExpectedIds, plain = false): void => {
    checkParentId(abs, ids.parent, plain);
    checkEntryId(entryForChange(abs), ids.entry);
  };

  const checkRealIds = (abs: string, ids: ExpectedIds, realpath?: EntryContext["realpath"]): void => {
    checkRealParent(abs, ids.parent, realpath);
    checkEntryId(entryForChange(abs), ids.entry);
  };

  /** For the calls of a copy, whose target is resolved before its folder is noted: a missing entry is a mismatch too. */
  const checkCopyIds = (abs: string, ids: ExpectedIds): void => {
    try {
      checkRealIds(abs, ids);
    } catch (e) {
      if (codeOf(e) === "ENOENT") throw new EntryChanged("the entry changed", { cause: e });
      throw e;
    }
  };

  /** Creates a file at a free name. An exclusive create on Windows follows a dangling link: any entry there is refused first. */
  const createNew = (abs: string, mode?: number, ids?: Pick<ExpectedIds, "parent">): number => {
    let occupied = false;
    if (win && ids) {
      try {
        fs.lstatSync(fsArg(abs));
        occupied = true;
      } catch (e) {
        if (codeOf(e) !== "ENOENT") throw new EntryChanged("the entry changed", { cause: e });
      }
    } else if (win) occupied = exists(abs);
    if (ids) checkRealParent(abs, ids.parent);
    if (occupied) throw errnoError("EEXIST", "open", abs);
    return fs.openSync(fsArg(abs), "wx", mode);
  };

  /** Rollback holds the folder from before the create, and the file from the open handle. */
  const madeAt = (abs: string): { parent: Held; file: fs.BigIntStats | null } => {
    try {
      return { parent: holdFolder(path.dirname(abs)), file: null };
    } catch {
      return { parent: null, file: null }; // unknown: `discard` removes nothing
    }
  };
  type Made = ReturnType<typeof madeAt>;

  const openedAt = (fd: number, checked = false): fs.BigIntStats | null => {
    try {
      return fs.fstatSync(fd, { bigint: true });
    } catch (e) {
      if (checked) throw new EntryChanged("the entry changed", { cause: e });
      return null;
    }
  };

  /** Writes all of `data`: a write may take less than it was given. */
  const writeAll = (fd: number, data: Uint8Array): void => {
    for (let at = 0; at < data.length;) at += fs.writeSync(fd, data, at);
  };

  /**
   * Closes and removes a file this call created; the caller's error is the one to report. Right before the unlink the folder at the path must still be the one
   * the file was made in (by identity, so that a link to another folder, also one inside the root, is refused) and the entry the file made (another file put at
   * its name stays). Last the root checks the path again: on a file system without file ids the identities hold only the kind, and a link on the path that was
   * pointed out of the root would pass them. Otherwise nothing is removed and no removal is noted.
   */
  const discard = (fd: number | null, abs: string, p: string, made: Made, ids?: ExpectedIds): void => {
    c.note({ op: "write", path: c.normalized(p), blob: "", unknown: true });
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch { /* the first error counts */ }
    if (ids) checkCopyIds(abs, ids);
    try {
      unlinkAt(abs, look(abs), () => {
        if (ids) {
          c.resolveEntry(p, true);
          checkCopyIds(abs, ids);
        } else {
          if (!made.parent) throw new Error("the folder of the new file is unknown");
          sameFolder(made.parent)();
          if (made.file && fileIdOf(made.file) !== null && !sameFileId(fs.lstatSync(fsArg(abs), { bigint: true }), made.file)) {
            throw new Error("another file is at the name of the new file");
          }
          c.resolveEntry(p, true);
        }
      });
      c.note({ op: "remove", path: c.normalized(p) });
    } catch (e) {
      if (ids && e instanceof EntryChanged) throw e;
      // The removal itself is best effort, as in Python.
    }
  };

  const gone = (e: unknown): void => {
    if (codeOf(e) !== "ENOENT") throw e;
  };

  /** Python's order: on POSIX the files of a folder, then its folders from the last to the first; on Windows (`os.walk` bottom-up) its folders, then its files. */
  const removeTree = async (top: string, topSt: fs.BigIntStats, above: Held, step: () => void | Promise<void>): Promise<void> => {
    type Todo = { dir: string; seen: Look | null; parent: Held } | { rmdir: string; parent: Held } | { files: ReturnType<typeof children>; parent: Held };
    const stack: Todo[] = [...(win ? [{ rmdir: top, parent: above }] : []), { dir: top, seen: { st: topSt, link: false }, parent: above }];
    for (let todo = stack.pop(); todo; todo = stack.pop()) {
      try {
        if ("rmdir" in todo) {
          await step();
          rmdirAt(todo.rmdir, sameFolder(todo.parent));
          continue;
        }
        let files: ReturnType<typeof children>;
        let holder = todo.parent;
        if ("files" in todo) files = todo.files;
        else {
          const { dir, seen } = todo;
          const checkParent = sameFolder(todo.parent, true);
          checkParent();
          let found: Look;
          try {
            found = look(dir);
          } finally {
            checkParent();
          }
          const { st: now, link } = found;
          if (link || seen?.link || (seen?.st && (!now || !sameId(now, seen.st)))) throw topLink(); // swapped since it was seen
          if (!now?.isDirectory()) throw errnoError("ENOTDIR", "scandir", dir);
          holder = { path: dir, st: now }; // also the first identity for a folder missing at its listing look
          const all = children(dir);
          sameFolder(holder, true)();
          checkParent();
          const dirs = all.filter((e) => e.folder);
          files = all.filter((e) => !e.folder);
          const parent = holder;
          if (win) {
            stack.push({ files, parent }, ...dirs.map((d) => ({ rmdir: d.path, parent })).reverse(), ...dirs.map((d) => ({ dir: d.path, seen: d.seen, parent })).reverse());
            continue;
          }
          stack.push({ rmdir: dir, parent: todo.parent }, ...dirs.map((d) => ({ dir: d.path, seen: d.seen, parent })));
        }
        const check = sameFolder(holder);
        for (const f of files) {
          await step();
          try {
            unlinkAt(f.path, f.seen ?? (win ? look(f.path) : { st: null, link: false }), check);
          } catch (e) {
            gone(e);
          }
        }
      } catch (e) {
        if ("files" in todo || (!win && ("rmdir" in todo ? todo.rmdir : todo.dir) === top)) throw e; // Python on POSIX reports a vanished top
        gone(e);
      }
    }
  };

  return {
    lstat: (p) => entryStat(look(c.resolveEntry(p, false))),
    readPrefix(p, maxBytes) {
      const abs = readPath(() => c.resolve(p, false));
      const buf = Buffer.allocUnsafe(maxBytes);
      const fd = fs.openSync(fsArg(abs), "r");
      try {
        let at = 0;
        while (at < buf.length) {
          const n = fs.readSync(fd, buf, at, buf.length - at, null);
          if (n === 0) break;
          at += n;
        }
        return buf.subarray(0, at);
      } finally {
        fs.closeSync(fd);
      }
    },
    readChecked(p, ids) {
      const abs = c.resolveEntry(p, false);
      let fd: number;
      try {
        fd = fs.openSync(fsArg(abs), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      } catch (e) {
        if (codeOf(e) === "ENOENT" || codeOf(e) === "ELOOP") throw new EntryChanged("the entry changed", { cause: e });
        try {
          checkIds(abs, ids, true);
        } catch (checkError) {
          throw new EntryChanged("the entry changed", { cause: checkError });
        }
        throw e;
      }
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile()) throw new EntryChanged("the entry changed");
        try {
          // A note saved by rename before open can still be copied. Inspect the handle, not the pre-open look.
          checkIds(abs, { parent: ids.parent, entry: entryStat({ st: opened, link: false }) }, true);
        } catch (e) {
          throw new EntryChanged("the entry changed", { cause: e });
        }
        return fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    },
    scandir(p) {
      const abs = c.resolve(p, false);
      return list(abs).map(({ name, mark }) => ({ name, ...entryStat(listedLook(path.join(abs, name), mark)) }));
    },
    scanNames: (p) => kinds(readPath(() => c.resolve(p, false))).map(({ name, kind }) => ({ name, dir: kind === undefined ? null : kind === "dir", file: kind === undefined ? null : kind === "file" })),
    entryExists: (p) => exists(c.resolveEntry(p, false)),
    // link(2) on macOS follows `from`, Linux takes the link itself: the target is checked everywhere. The recorder has no effect for a hard link (as for a symlink).
    link(from, to) {
      fs.linkSync(fsArg(c.resolve(from, false)), fsArg(c.resolveEntry(to, true)));
    },
    renameEntry(from, to) {
      const a = c.resolveEntry(from, true);
      const b = c.resolveEntry(to, true);
      if (win && a.toLowerCase() !== b.toLowerCase()) {
        look(a); // a missing source comes first, as in Python
        if (exists(b)) throw errnoError("EEXIST", "rename", b);
      }
      fs.renameSync(fsArg(a), fsArg(b));
      c.note({ op: "rename", from: c.normalized(from), to: c.normalized(to) });
    },
    unlink(p, ids) {
      const abs = c.resolveEntry(p, true);
      unlinkAt(abs, lookBeforeChange(abs, ids), ids && (() => (ids.plainParent ? checkRealIds : checkIds)(abs, ids)));
      c.note({ op: "remove", path: c.normalized(p) });
    },
    rmdirEntry(p, plainParent, ids) {
      const abs = c.resolveEntry(p, true);
      const realpath = (parent: string): string => this.realpathRaw?.(parent) ?? this.realpath(parent); // through the root, so that a member put in its place is asked
      rmdirAt(abs, plainParent || ids ? () => {
        if (ids && plainParent) checkRealIds(abs, ids, realpath);
        else if (ids) checkIds(abs, ids);
        else if (!fs.lstatSync(fsArg(path.dirname(abs))).isDirectory() || !parentIsReal(abs, realpath)) throw errnoError("ENOTDIR", "rmdir", abs);
      } : undefined);
      c.note({ op: "rmdir", path: c.normalized(p) });
    },
    mkdirExclusive(p, mode = 0o777, ids) {
      const abs = c.resolveEntry(p, true);
      if (ids) checkRealParent(abs, ids.parent);
      fs.mkdirSync(fsArg(abs), { mode });
      c.note({ op: "mkdir", path: c.normalized(p) });
    },
    copyExclusive(from, to, budget, ids) {
      // Windows cannot refuse a link at open: there the target of a link is checked too.
      const src = win ? c.resolve(from, false) : c.resolveEntry(from, false);
      const dst = c.resolveEntry(to, true);
      const fin = fs.openSync(fsArg(src), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const made = madeAt(dst);
        let fout: number | null = createNew(dst, undefined, ids);
        let copied = 0;
        let facts: ExpectedIds | undefined;
        try {
          made.file = openedAt(fout, ids !== undefined);
          if (ids) {
            if (!made.file?.isFile()) throw new EntryChanged("the entry changed");
            facts = { parent: ids.parent, entry: entryStat({ st: made.file, link: false }) };
            checkCopyIds(dst, facts);
          }
          const chunk = Buffer.allocUnsafe(1024 * 1024);
          for (let n = fs.readSync(fin, chunk, 0, chunk.length, null); n > 0; n = fs.readSync(fin, chunk, 0, chunk.length, null)) {
            copied += n;
            if (budget !== undefined && copied > budget) throw new SizeCapError("the source grew past the size cap during the copy");
            writeAll(fout, chunk.subarray(0, n));
          }
          const fd = fout;
          fout = null;
          fs.closeSync(fd);
          this.copyStat(from, to, facts);
        } catch (e) {
          if (!ids || facts) {
            try {
              discard(fout, dst, to, made, facts);
            } catch (changed) {
              if (!(e instanceof EntryChanged)) throw changed;
            }
          } else if (fout !== null) {
            try { fs.closeSync(fout); } catch { /* the first error counts */ }
          }
          throw e;
        }
        if (ids && facts) ids.entry = facts.entry;
        if (c.recording) c.note({ op: "write", path: c.normalized(to), blob: c.blobOfBytes(fs.readFileSync(fsArg(dst))) });
        return copied;
      } finally {
        fs.closeSync(fin);
      }
    },
    copyStat(from, to, ids) {
      const src = fsArg(c.resolve(from, false));
      if (!ids) {
        const { mode } = fs.statSync(src);
        this.copyTimes!(from, to);
        fs.chmodSync(fsArg(c.resolve(to, true)), mode & 0o7777);
        return;
      }
      const dst = c.resolveEntry(to, true);
      const arg = fsArg(dst);
      checkCopyIds(dst, ids); // first, as in Python: a changed target counts before an error of the source
      const { atimeNs, mtimeNs, mode } = fs.statSync(src, { bigint: true });
      const atime = utimeSeconds(atimeNs), mtime = utimeSeconds(mtimeNs);
      checkCopyIds(dst, ids);
      fs.utimesSync(arg, atime, mtime);
      checkCopyIds(dst, ids);
      fs.chmodSync(arg, Number(mode & 0o7777n));
    },
    writeTempExclusive(dir, prefix, suffix, data) {
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      for (let tries = 0; ; tries++) {
        const p = path.join(dir, `${prefix}${Array.from({ length: 8 }, () => NAME_CHARS[randomInt(NAME_CHARS.length)]).join("")}${suffix}`);
        const abs = c.resolveEntry(p, true);
        const made = madeAt(abs);
        let fd: number | null;
        try {
          fd = createNew(abs, 0o600);
        } catch (e) {
          if (codeOf(e) === "EEXIST" && tries < 100) continue;
          throw e;
        }
        made.file = openedAt(fd);
        try {
          writeAll(fd, bytes);
          const done = fd;
          fd = null;
          fs.closeSync(done);
        } catch (e) {
          discard(fd, abs, p, made);
          throw e;
        }
        c.note({ op: "write", path: c.normalized(p), blob: c.blobOfBytes(Buffer.from(bytes)) });
        return p;
      }
    },
    async rmtree(p, step = () => {}, ids) {
      const abs = c.resolveEntry(p, true);
      const { st, link } = lookBeforeChange(abs, ids);
      if (link) throw topLink();
      if (!st!.isDirectory()) throw errnoError("ENOTDIR", "scandir", abs);
      let above: Held = null;
      try {
        above = holdFolder(path.dirname(abs));
      } catch { /* only the folder above the root can fail here: the root's own real path, never a link */ }
      // The looks went by path after the root's check. The root checks the path again: a link on it pointed out of the root before or during the looks is
      // refused here, before the note; one pointed back by now leaves the top that was looked at with another identity, which the walk's first look refuses.
      c.resolveEntry(p, true);
      if (ids) checkIds(abs, ids);
      c.note({ op: "rmtree", path: c.normalized(p) });
      await removeTree(abs, st!, above, step);
    },
  };
}
