// The file operations on an entry itself (a link, never its target) that FileRoot (paritykit.ts) lacked: what `safe_ops.py`, `foreman_trust.py` and the session
// registry need of Python's `os` and `shutil`. createFileRoot spreads them into the root; fsroot-compat.ts has the wrappers for a root without them.
//
// - Every path goes through the root's check with the last name unresolved: a link that points out of the root can be looked at, moved and removed, while a path
//   *through* such a link throws. The older `lexists`, `rename` and `rmdir` check the target of the last link too and stay as they are for the other ports.
// - Errors carry the errno code Python has. Where Node differs on Windows (fixtures/safeops-os-probe.win32.jsonl) the member acts as Python: a rename never replaces
//   an existing entry, a read-only entry is not deleted, `rmdir` of a file link is ENOTDIR. "Access denied" stays libuv's EPERM (Python: EACCES): same text in pytext.ts.
// - Windows: whether an entry is a link comes from the listing of its parent. Only a Dirent shows every reparse mark (link, junction, mounted volume, a mark of
//   another program), and `lstat` fails with EACCES on a mark no driver handles.
//
// Differences from Python that stay:
// - Windows: a file that appears at the target between the check and the rename can be replaced.
// - `rmtree` works by path (Node has no openat): like Python on Windows it checks each folder again before it lists it, but does not hold it open.
// - Windows `rmtree`: a folder with a foreign mark is refused at the top and never entered inside (Python walks into it when a driver answers): less is removed.
// - Windows `copyExclusive` and `writeTempExclusive`: any existing entry at the target is EEXIST; Python creates the missing target of a dangling link.
// - Windows, an entry access is denied to: `lstat`, `scandir` and `rmtree` refuse with EACCES where Python takes the facts from the listing; it always counts as there.
// - A path that leads through an entry nobody can look at (ClosedStep) is refused, where Python lets the system try.
// - Copied times go through Node's float seconds: up to 2 microseconds off (`copyTimes`).
import { randomInt } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Effect, FileRoot } from "./paritykit.ts";

export type EntryKind = "file" | "dir" | "link" | "fifo" | "socket" | "other";

/** `os.lstat`, reduced; `link` is what `safe_ops.is_link` calls one. A Windows entry whose mark no driver handles has zeros. */
export interface EntryStat {
  kind: EntryKind;
  size: number;
  /** Permission and special bits. */
  mode: number;
  mtimeNs: bigint;
}

export interface EntryOps {
  lstat(p: string): EntryStat;
  /** `os.scandir(p)` in the OS order with the `lstat` of each entry; one that vanished meanwhile is left out. */
  scandir(p: string): ({ name: string } & EntryStat)[];
  /** `os.path.lexists(p)`. */
  entryExists(p: string): boolean;
  /** `os.link`: fails when the target exists. */
  link(from: string, to: string): void;
  /** `os.rename`. */
  renameEntry(from: string, to: string): void;
  /** `os.unlink`: never recursive; a folder link or junction on Windows is removed as a link. */
  unlink(p: string): void;
  /** `os.rmdir`. */
  rmdirEntry(p: string): void;
  /** `os.mkdir(p, mode)`: fails when `p` exists. */
  mkdirExclusive(p: string, mode?: number): void;
  /** Copies a regular file to a name that must be free, with its mode and times; returns the bytes. More than `budget` bytes throw SizeCapError. A failure removes the copy again. */
  copyExclusive(from: string, to: string, budget?: number): number;
  /** `shutil.copystat` between two files or two folders: times, then mode (no file flags, no extended attributes). */
  copyStat(from: string, to: string): void;
  /** `tempfile.mkstemp` plus the write: a new file `<dir>/<prefix><random><suffix>` with mode 0600; returns its path. A failed write removes it. */
  writeTempExclusive(dir: string, prefix: string, suffix: string, data: string | Uint8Array): string;
  /** `shutil.rmtree`: links are leaves, the first error stops it. `step` runs before each removal; it may wait or throw. */
  rmtree(p: string, step?: () => void | Promise<void>): Promise<void>;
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

/** Nothing is there. A NUL in the name (ERR_INVALID_ARG_VALUE) is no answer of the system, but no call takes such a name either. */
export const isAbsent = (e: unknown): boolean => /^(ENOENT|ENOTDIR|ERR_INVALID_ARG_VALUE)$/.test(codeOf(e) ?? "");

/** A step below the root that cannot be looked at: it may be a link to any place, so nothing is done with the path. A sandbox refusal; `askPath` and `readPath` tell it from the others. */
class ClosedStep extends Error {
  readonly at: string;
  readonly errno: string;
  constructor(at: string, errno: string) {
    super(`file access outside the sandbox: an entry that cannot be looked at: ${at}`);
    this.at = at;
    this.errno = errno;
  }
}

/**
 * The path of a plain question (`exists`, `isFile` and the like), null behind a closed step: the answer is then false or null, and the system is not asked. That answer
 * cannot be used to act outside the root: it tells nothing of what lies there, and each member that acts walks the path again and refuses. A root that is a whole
 * drive needs it: it holds folders of other users.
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
 * Whether a step of the POSIX walk is a link. An error is "no link" only where the calls on `raw`, the path as the caller wrote it, must fail as well:
 * - ENOENT, ENOTDIR: nothing is there.
 * - EACCES: a folder on the way may not be searched. The system goes through the same folders for `raw`.
 * - ELOOP: a loop before this step; the walk leaves only a loop unresolved.
 * - ENAMETOOLONG, when `raw` gives it too. The resolved spelling can be too long while a shorter one through links is not.
 * At or above the root (not `within`) no step is a link: the root is a real path.
 */
export function isPosixLink(step: string, raw: string | Buffer, arg: string | Buffer, within: boolean): boolean {
  try {
    return fs.lstatSync(arg).isSymbolicLink();
  } catch (e) {
    const code = codeOf(e) ?? "";
    if (!/^E[A-Z0-9]+$/.test(code)) throw e;
    if (!within || /^(ENOENT|ENOTDIR|EACCES|ELOOP)$/.test(code) || (code === "ENAMETOOLONG" && tooLong(raw))) return false;
    throw new ClosedStep(step, code);
  }
}
function tooLong(raw: string | Buffer): boolean {
  try {
    fs.statSync(raw);
    return false;
  } catch (e) {
    return codeOf(e) === "ENAMETOOLONG";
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
 * The real path of one step of the walk in paritykit.ts on Windows, for an entry `lstat` shows as no link or not at all (`st` null). It restores disk casing, expands
 * short names and follows a mounted volume; the caller checks the answer. Without an answer the spelling stays
 * - at or above the root (not `within`): these steps are the root's own real path, and their folders are not ours to list;
 * - for an entry the listing shows without a link mark: it leads nowhere else;
 * - for one that `lstat` found and the listing lacks: it was deleted meanwhile and counts as missing.
 * With a link mark, or when the mark cannot be read, the step is refused.
 */
export function winRealStep(abs: string, st: fs.BigIntStats | null, within: boolean): string {
  try {
    return fs.realpathSync.native(abs);
  } catch {
    if (!within) return abs;
    let mark: boolean;
    try {
      mark = winMark(abs, st) ?? !st;
    } catch {
      if (!st) throw new ClosedStep(abs, "EACCES");
      mark = true;
    }
    if (mark) throw new Error(`file access outside the sandbox: a link without a known target: ${abs}`);
    return abs;
  }
}

export function createEntryOps(c: EntryContext): EntryOps & ThisType<FileRoot & EntryOps> {
  const { win } = c;
  const fsArg = (p: string): string | Buffer => c.fsArg(p);

  /** Names in the OS order (`readdir` would sort them), on Windows with the link mark. */
  const list = (abs: string): { name: string; mark: boolean }[] => {
    const dir = fs.opendirSync(fsArg(abs), { encoding: (win ? "utf8" : "buffer") as BufferEncoding });
    try {
      const out: { name: string; mark: boolean }[] = [];
      for (let e = dir.readSync() as fs.Dirent | Buffer | null; e; e = dir.readSync()) {
        const name = (Buffer.isBuffer(e) ? e : e.name) as string | Buffer; // Bun gives the bare name for the buffer encoding
        out.push({ name: Buffer.isBuffer(name) ? c.fsdecode(name) : name, mark: win && (e as fs.Dirent).isSymbolicLink() });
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
  /** Something is there, on Windows also when it cannot be looked at: the callers that act take a free name from this. On POSIX any error is false, as in Python; only `entryExists` asks there. */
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
  });

  const children = (abs: string): ({ name: string; path: string } & Look)[] => list(abs).flatMap(({ name, mark }) => {
    const full = path.join(abs, name);
    try {
      const st = stat(full);
      if (!st && !mark) throw errnoError("EACCES", "lstat", full);
      return [{ name, path: full, st, link: win ? mark : st!.isSymbolicLink() }];
    } catch (e) {
      if (codeOf(e) === "ENOENT") return []; // vanished: nothing is done with it
      throw e;
    }
  });

  /** The read-only mark of a Windows entry: libuv takes it off and deletes, Python's calls refuse. */
  const readOnly = (st: fs.BigIntStats | null): st is fs.BigIntStats => win && st !== null && (st.mode & 0o200n) === 0n;

  /** `os.unlink` for an entry already looked at. */
  const unlinkAt = (abs: string, { st, link }: Look): void => {
    if (win && st) {
      if (readOnly(st) && !st.isDirectory()) throw errnoError("EACCES", "unlink", abs);
      if (link && !st.isFile()) {
        try {
          fs.rmdirSync(abs); // a folder link, a junction or a mounted volume: takes the entry, never what lies behind it
          return;
        } catch (e) {
          if (!st.isSymbolicLink() || (codeOf(e) !== "ENOENT" && codeOf(e) !== "ENOTDIR")) throw e; // else a file link
        }
      }
    }
    fs.unlinkSync(fsArg(abs));
  };

  /** A read-only folder, folder link or junction. Not a mounted volume: there `lstat` shows the mode of the volume's root, not of the entry. */
  const readOnlyFolder = (abs: string): boolean => {
    if (!win || !exists(abs)) return false; // a missing entry: `rmdir` reports it
    const st = stat(abs);
    if (!readOnly(st)) return false; // also for an entry access is denied to: `rmdir` takes the entry itself, never what lies behind it
    if (st.isDirectory()) return !look(abs).link;
    try {
      fs.accessSync(abs, fs.constants.W_OK); // for a read-only entry this passes only when it is of the folder kind, which `lstat` does not tell of a link
      return true;
    } catch {
      return false; // a file link, or unknown: `rmdir` takes the link itself or fails
    }
  };

  const rmdirAt = (abs: string): void => {
    if (readOnlyFolder(abs)) throw errnoError("EACCES", "rmdir", abs);
    try {
      fs.rmdirSync(fsArg(abs));
    } catch (e) {
      if (win && codeOf(e) === "ENOENT" && exists(abs)) throw errnoError("ENOTDIR", "rmdir", abs);
      throw e;
    }
  };

  /** Creates a file at a free name. An exclusive create on Windows follows a dangling link: any entry there is refused first. */
  const createNew = (abs: string, mode?: number): number => {
    if (win && exists(abs)) throw errnoError("EEXIST", "open", abs);
    return fs.openSync(fsArg(abs), "wx", mode);
  };

  /** Writes all of `data`: a write may take less than it was given. */
  const writeAll = (fd: number, data: Uint8Array): void => {
    for (let at = 0; at < data.length;) at += fs.writeSync(fd, data, at);
  };

  /** Closes and removes a file this call created; the caller's error is the one to report. */
  const discard = (fd: number | null, abs: string, p: string): void => {
    c.note({ op: "write", path: c.normalized(p), blob: "", unknown: true });
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch { /* the first error counts */ }
    try {
      unlinkAt(abs, look(abs));
      c.note({ op: "remove", path: c.normalized(p) });
    } catch { /* best effort, as in Python */ }
  };

  const gone = (e: unknown): void => {
    if (codeOf(e) !== "ENOENT") throw e;
  };
  const topLink = (): Error => new Error("Cannot call rmtree on a symbolic link");

  /** Python's order: on POSIX the files of a folder, then its folders from the last to the first; on Windows (`os.walk` bottom-up) its folders, then its files. */
  const removeTree = async (top: string, topSt: fs.BigIntStats, step: () => void | Promise<void>): Promise<void> => {
    type Todo = { dir: string; st: fs.BigIntStats } | { rmdir: string } | { files: ReturnType<typeof children> };
    const stack: Todo[] = [{ rmdir: top }, { dir: top, st: topSt }];
    for (let todo = stack.pop(); todo; todo = stack.pop()) {
      try {
        if ("rmdir" in todo) {
          await step();
          rmdirAt(todo.rmdir);
          continue;
        }
        let files: ReturnType<typeof children>;
        if ("files" in todo) files = todo.files;
        else {
          const { dir, st } = todo;
          const now = stat(dir);
          if (!now?.isDirectory() || now.ino !== st.ino || now.dev !== st.dev) throw topLink(); // swapped since it was seen
          const all = children(dir);
          const folder = (e: Look): boolean => !e.link && e.st!.isDirectory();
          const dirs = all.filter(folder);
          files = all.filter((e) => !folder(e));
          if (win) {
            stack.push({ files }, ...dirs.map((d) => ({ rmdir: d.path })).reverse(), ...dirs.map((d) => ({ dir: d.path, st: d.st! })).reverse());
            continue;
          }
          stack.push(...dirs.flatMap((d) => [{ rmdir: d.path }, { dir: d.path, st: d.st! }]));
        }
        for (const f of files) {
          await step();
          try {
            unlinkAt(f.path, f);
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
    scandir: (p) => children(c.resolve(p, false)).map((e) => ({ name: e.name, ...entryStat(e) })),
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
    unlink(p) {
      const abs = c.resolveEntry(p, true);
      unlinkAt(abs, look(abs));
      c.note({ op: "remove", path: c.normalized(p) });
    },
    rmdirEntry(p) {
      rmdirAt(c.resolveEntry(p, true));
      c.note({ op: "rmdir", path: c.normalized(p) });
    },
    mkdirExclusive(p, mode = 0o777) {
      fs.mkdirSync(fsArg(c.resolveEntry(p, true)), { mode });
      c.note({ op: "mkdir", path: c.normalized(p) });
    },
    copyExclusive(from, to, budget) {
      // Windows cannot refuse a link at open: there the target of a link is checked too.
      const src = win ? c.resolve(from, false) : c.resolveEntry(from, false);
      const dst = c.resolveEntry(to, true);
      const fin = fs.openSync(fsArg(src), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        let fout: number | null = createNew(dst);
        let copied = 0;
        try {
          const chunk = Buffer.allocUnsafe(1024 * 1024);
          for (let n = fs.readSync(fin, chunk, 0, chunk.length, null); n > 0; n = fs.readSync(fin, chunk, 0, chunk.length, null)) {
            copied += n;
            if (budget !== undefined && copied > budget) throw new SizeCapError("the source grew past the size cap during the copy");
            writeAll(fout, chunk.subarray(0, n));
          }
          const fd = fout;
          fout = null;
          fs.closeSync(fd);
          this.copyStat(from, to);
        } catch (e) {
          discard(fout, dst, to);
          throw e;
        }
        if (c.recording) c.note({ op: "write", path: c.normalized(to), blob: c.blobOfBytes(fs.readFileSync(fsArg(dst))) });
        return copied;
      } finally {
        fs.closeSync(fin);
      }
    },
    copyStat(from, to) {
      const { mode } = fs.statSync(fsArg(c.resolve(from, false)));
      this.copyTimes!(from, to);
      fs.chmodSync(fsArg(c.resolve(to, true)), mode & 0o7777);
    },
    writeTempExclusive(dir, prefix, suffix, data) {
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      for (let tries = 0; ; tries++) {
        const p = path.join(dir, `${prefix}${Array.from({ length: 8 }, () => NAME_CHARS[randomInt(NAME_CHARS.length)]).join("")}${suffix}`);
        const abs = c.resolveEntry(p, true);
        let fd: number | null;
        try {
          fd = createNew(abs, 0o600);
        } catch (e) {
          if (codeOf(e) === "EEXIST" && tries < 100) continue;
          throw e;
        }
        try {
          writeAll(fd, bytes);
          const done = fd;
          fd = null;
          fs.closeSync(done);
        } catch (e) {
          discard(fd, abs, p);
          throw e;
        }
        c.note({ op: "write", path: c.normalized(p), blob: c.blobOfBytes(Buffer.from(bytes)) });
        return p;
      }
    },
    async rmtree(p, step = () => {}) {
      const abs = c.resolveEntry(p, true);
      const { st, link } = look(abs);
      if (link) throw topLink();
      if (!st!.isDirectory()) throw errnoError("ENOTDIR", "scandir", abs);
      c.note({ op: "rmtree", path: c.normalized(p) });
      await removeTree(abs, st!, step);
    },
  };
}
