// Replay kit for the TypeScript move (net 2, production since step N4): the `io` contract every port takes, the record format, a sandbox
// builder, a replay spawner, the comparison of the net-2 table, the outcomes, the translator of the recorder's files (`fromHookRecord`)
// and the temp-name map. The shadow worker uses it, so it imports nothing from test/; test/_parity.ts re-exports it and adds the live runner.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { askPath, createEntryOps, isAbsent, isPosixLink, readPath, winRealStep, type EntryOps } from "./fsroot-ops.ts";
import type { SpawnOptions, SpawnResult, Spawner } from "./spawn.ts";

// ---------------------------------------------------------------------------------------------------------------------------------
// 1. The io contract and the port shape
// ---------------------------------------------------------------------------------------------------------------------------------

export type Effect =
  /** `unknown`: the final bytes were not recorded (a temp file that was renamed away); `blob` is then empty and the bytes are not compared. */
  | { op: "write"; path: string; blob: Blob; unknown?: true }
  | { op: "remove"; path: string }
  | { op: "rename"; from: string; to: string }
  | { op: "mkdir"; path: string }
  | { op: "rmdir"; path: string }
  | { op: "rmtree"; path: string }
  | { op: "copyfile"; from: string; to: string }
  | { op: "move"; from: string; to: string };

/**
 * File access rooted in a directory: a path outside the root throws (symlinks out of it included). So does a path through an entry that cannot be looked at, except that
 * a question (`exists`, `isDir`, `lexists`, `readlink`, `statfs`, `isExecutable`, `isFile`, `mode`) answers false or null and `readFile`, `readdir`, `mtime` throw its errno.
 */
export interface FileRoot extends Partial<EntryOps> {
  readonly root: string;
  /** The absolute path of `p` (relative paths start at the cwd of the port); throws outside the root. */
  resolve(p: string): string;
  readFile(p: string): Buffer;
  exists(p: string): boolean;
  /**
   * `Path.is_dir()`: true for a directory, or a symlink to one; false for anything else and on any file-system error (missing, no permission). A path outside
   * the root throws like every member (a symlink inside the root whose target leaves it included). Optional: a root built elsewhere may lack it
   * (fsroot-compat.ts has the fallback).
   */
  isDir?(p: string): boolean;
  /** `os.path.lexists()`: true when the path itself exists, a broken symlink included (no link is followed). Same escape rule and optionality as `isDir`. */
  lexists?(p: string): boolean;
  /**
   * `os.readlink(p)` that answers null instead of raising: the target text when `p` itself is a symbolic link, null for anything else (missing, not a link, any
   * error). No link is followed, not even for the last name; the parent directories are resolved, so a path that leaves the root through a link throws like
   * every member. Optional; fsroot-compat.ts builds `realpath` on it.
   */
  readlink?(p: string): string | null;
  symlink?(target: string, dest: string): void;
  statfs?(p: string): { bavail: number; bsize: number } | null;
  isExecutable?(p: string): boolean;
  /** The names in a directory, in the order the OS gives them (sort them yourself for `sorted(Path.iterdir())`; `isDir` tells directories from files). */
  readdir(p: string): string[];
  writeFile(p: string, data: string | Uint8Array, opts?: { mode?: number }): void;
  remove(p: string, opts?: { recursive?: boolean }): void;
  rename(from: string, to: string): void;
  mkdir(p: string, opts?: { recursive?: boolean }): void;
  rmdir(p: string): void;
  /** Copies a file (effects `copyfile`, then `write` of the copy, like the recorder sees `shutil.copyfile`). */
  copyFile(from: string, to: string): void;
  /** Moves a file or directory (effect `move`; no separate `rename` follows, like the recorder after its file-shape collapse). */
  move(from: string, to: string): void;
  /**
   * `os.path.realpath(p)`, non-strict: every symlink on the way is followed (a dangling one too), the part that does not exist is kept as written. Throws outside the
   * root like `resolve`, and when the answer lies outside it (a symlink pointing out). Read-only.
   */
  realpath(p: string): string;
  /** Like realpath, allowing surrogateescaped POSIX link targets. */
  realpathRaw?(p: string): string;
  /**
   * `os.path.isfile(p)`: true only for an existing regular file after following symlinks; false for a directory, a missing path and any I/O error. A path outside the
   * root throws (a sandbox refusal is no I/O error, same as `exists`). Read-only.
   */
  isFile(p: string): boolean;
  /** `os.path.getmtime(p)`: the modification time in float seconds (CPython's `sec + nsec * 1e-9`); null when the path is missing. Read-only. */
  mtime(p: string): number | null;
  /**
   * `os.utime(p, None)`: sets the access and modification time to now. A write like `writeFile`: throws outside the root, a symlink out of it included. No effect is
   * noted: `Effect` is the vocabulary of file content and structure, the recorder (scripts/parity_hook.py) has no utime op, and the comparison ignores times.
   */
  utime(p: string): void;
  /** Copies access and modification times. With copyFile, snapshots the times before copying the file through the normal effect-recording operation. */
  copyTimes?(from: string, to: string, opts?: { followSymlinks?: boolean; copyFile?: never } | { followSymlinks?: true; copyFile: true }): void;
  /** Permission and special mode bits, or null if stat fails. Follows links within the root. */
  mode?(p: string): number | null;
  /** Like utime, this sandbox-checked metadata change records no effect. */
  chmod?(p: string, mode: number): void;
}

/** What every port takes: no spawn, file access, clock, stdin, environment or network outside it. */
export interface PortIo {
  spawn: Spawner;
  fs: FileRoot;
  now(): number;
  stdin: string;
  env: Record<string, string>;
  cwd: string;
  /** Node's built-in fetch behind the seam (Ruling 3). */
  fetch: typeof fetch;
  signal?: AbortSignal;
  /** Use Python's stdout surrogateescape error handler rather than strict UTF-8. */
  stdoutSurrogateEscape?: boolean;
  /**
   * The package root (the directory with `config/`, `scripts/`, ...) as `fs` can read it, for a port that reads the package's own files. Optional: when
   * unset the port uses the real package root, which is right where `fs` is rooted at the file-system root (the live runner, `boardIo`). The shadow and
   * replay runner (`runPortOnRecord`) sets it to where a recording of the package root lands in the sandbox, by the same mapping as a recorded read
   * (`Sandbox.mapPath`): under the sandbox home, the repo top, or `other/`, whichever the record's roots make of it.
   */
  packageRoot?: string;
}

export interface PortOutput {
  exit: number;
  stdout: string;
  stderr: string;
  /** The exact stdout bytes when they are not valid UTF-8. */
  rawStdout?: Buffer;
}

/** The shape a port module exports as `main`. */
export type PortMain = (argv: string[], io: PortIo) => Promise<PortOutput>;

/**
 * A path with a lone surrogate Node cannot be given: Node would turn it into U+FFFD and reach an entry really named so, another file.
 * On POSIX that is U+D800..U+DC7F ("unencodable": Python's `os.fsencode` raises UnicodeEncodeError); U+DC80..U+DCFF (`surrogateescape`, a raw byte 0x80..0xFF, what
 * `os.fsdecode` gives for a name that is not UTF-8) is encoded to its byte and handed to Node as a Buffer. On Windows every lone surrogate is refused (kind "rawbyte" for
 * U+DC80..U+DCFF). Not a sandbox refusal (`isSandboxRefusal` is false): the hooks decide per kind, anything else is a bug.
 */
export class LoneSurrogatePathError extends Error {
  readonly kind: "unencodable" | "rawbyte";
  constructor(p: string, cp: number) {
    super(`file access refused: lone surrogate U+${cp.toString(16).toUpperCase()} in the path ${JSON.stringify(p)}`);
    this.name = "LoneSurrogatePathError";
    this.kind = cp >= 0xdc80 && cp <= 0xdcff ? "rawbyte" : "unencodable";
  }
}

/** Throws LoneSurrogatePathError for a path with a lone surrogate Node cannot be given (the first one decides the kind); U+DC80..U+DCFF pass on POSIX (see `fsArg`). */
export function refuseLoneSurrogate(p: string, platform: string = process.platform): void {
  for (const ch of p) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0xd800 || cp > 0xdfff) continue;
    if (platform !== "win32" && cp >= 0xdc80 && cp <= 0xdcff) continue;
    throw new LoneSurrogatePathError(p, cp);
  }
}

/** Python UTF-8 with surrogateescape: each lone U+DC80..U+DCFF is its raw byte. The caller must reject other lone surrogates first. */
export function encodeSurrogateEscapes(s: string): Buffer {
  const parts: Buffer[] = [];
  let from = 0;
  let i = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xdc80 && cp <= 0xdcff) {
      parts.push(Buffer.from(s.slice(from, i), "utf8"), Buffer.from([cp - 0xdc00]));
      from = i + 1;
    }
    i += ch.length;
  }
  parts.push(Buffer.from(s.slice(from), "utf8"));
  return Buffer.concat(parts);
}

/** `os.fsdecode` on POSIX: valid UTF-8 is decoded, each other byte becomes the lone surrogate U+DC00 + byte (surrogateescape). */
function fsdecode(b: Buffer): string {
  const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let out = "";
  let i = 0;
  while (i < b.length) {
    const c = b[i]!;
    const n = c < 0x80 ? 1 : c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
    if (n > 0 && i + n <= b.length) {
      try {
        out += dec.decode(b.subarray(i, i + n));
        i += n;
        continue;
      } catch {
        // not a whole character: escape the byte below
      }
    }
    out += String.fromCharCode(0xdc00 + c);
    i += 1;
  }
  return out;
}

/** What Node gets for a checked path: the string, or on POSIX a Buffer when it carries surrogate escapes (so no raw byte becomes U+FFFD). */
function fsArg(p: string): string | Buffer {
  return process.platform !== "win32" && /[\ud800-\udfff]/.test(p) ? encodeSurrogateEscapes(p) : p;
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

type CheckPrefix = (prefix: string, mustBeInside: boolean) => void;

function readCheckedLink(p: string, rawLinkTargets = false): string {
  let raw: Buffer;
  try {
    raw = fs.readlinkSync(fsArg(p), { encoding: "buffer" });
  } catch {
    throw new Error(`file access outside the sandbox: link cannot be read: ${p}`);
  }
  if (rawLinkTargets) return fsdecode(raw);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    throw new Error(`file access outside the sandbox: link target is not valid UTF-8: ${p}`);
  }
}

class WinLinkLoop extends Error {}

/** Win32 folds dot components before following reparse points, including in relative link targets. A step below `base` never leaves it, not even to a folder above it. */
function walkWinRealpath(p: string, base: string, check: CheckPrefix, entry: boolean, hops: { n: number }): string {
  const volume = path.parse(p).root;
  const parts = p.slice(volume.length).split(path.sep).filter(Boolean);
  let at = volume;
  for (const [i, part] of parts.entries()) {
    const next = path.join(at, part);
    const last = entry && i === parts.length - 1;
    const inRoot = inside(base, next);
    check(next, last);
    if (last) return next;
    let st: fs.BigIntStats | null | undefined; // null: not known, any error but "does not exist"; undefined: missing, its spelling is kept
    try { st = fs.lstatSync(next, { bigint: true }); } catch (e) { if (!isAbsent(e)) st = null; }
    // A mounted volume is no link for lstat, and a link by volume name (`\??\Volume{...}`) has no path to walk: for both the system tells the place.
    const target = st?.isSymbolicLink() ? readCheckedLink(next) : "\\??\\";
    if (!target.startsWith("\\??\\")) {
      // Windows allows up to 63 reparse points, not the POSIX 40-hop budget.
      if (++hops.n > 63) throw new WinLinkLoop();
      at = walkWinRealpath(path.resolve(at, target), base, check, false, hops);
    } else {
      at = st === undefined ? next : winRealStep(next, st, inRoot && next.toLowerCase() !== base.toLowerCase());
      check(at, inRoot);
    }
  }
  check(at, true);
  return at;
}

function winRealpath(p: string, base: string, check: CheckPrefix, write: boolean, entry = false): string {
  try {
    return walkWinRealpath(p, base, check, entry, { n: 0 });
  } catch (e) {
    if (!(e instanceof WinLinkLoop)) throw e;
    if (write) throw new Error(`file access outside the sandbox: too many links: ${p}`);
    check(p, true);
    return p;
  }
}

const errnoCode = (e: unknown): boolean => {
  const c = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof c === "string" && /^E[A-Z0-9]+$/.test(c) && !c.startsWith("ERR_");
};

/**
 * Walk an absolute POSIX path as written (`..` after a symlink goes up from its target), checking each component. Missing components are kept, like Python's
 * non-strict realpath. A link we cannot read, or a step that may be one (isPosixLink), is refused rather than trusting its unresolved spelling.
 */
function posixRealpath(filename: string, base: string, check: CheckPrefix, entry: boolean, rawLinkTargets: boolean): string {
  const rest: (string | null)[] = filename.split("/").reverse();
  let partCount = rest.length;
  let p = "/";
  const seen = new Map<string, string | null>();
  while (partCount) {
    const name = rest.pop();
    if (name === null) {
      check(p, true); // Even a link to an ancestor must not leave the sandbox and re-enter through its suffix.
      seen.set(rest.pop() as string, p);
      continue;
    }
    partCount--;
    if (!name || name === ".") continue;
    if (name === "..") {
      p = p.slice(0, p.lastIndexOf("/")) || "/";
      check(p, true);
      continue;
    }
    const newpath = p === "/" ? `/${name}` : `${p}/${name}`;
    check(newpath, false);
    if (newpath.includes("\0") || (entry && partCount === 0) || !isPosixLink(newpath, fsArg(filename), fsArg(newpath), !inside(newpath, base))) {
      p = newpath;
      continue;
    }
    if (seen.has(newpath)) {
      p = seen.get(newpath) ?? newpath; // a link that is still being resolved is a loop: kept as it is
      continue;
    }
    const target = readCheckedLink(newpath, rawLinkTargets);
    if (target.startsWith("/")) p = "/";
    seen.set(newpath, null);
    rest.push(newpath, null);
    const parts = target.split("/").reverse();
    rest.push(...parts);
    partCount += parts.length;
  }
  check(p, true);
  return p;
}

/** A real file root on a directory; `onEffect` sees every change in call order. */
export function createFileRoot(root: string, opts: { cwd?: string; onEffect?: (e: Effect) => void } = {}): FileRoot {
  const base = fs.realpathSync.native(root);
  const cwd = opts.cwd ?? base;
  const win = process.platform === "win32";
  const checked = (p: string, write: boolean, entry = false, rawLinkTargets = true): { raw: string; real: string } => {
    const abs = path.resolve(cwd, p);
    const check = (prefix: string, mustBeInside: boolean): void => {
      if (!inside(base, prefix) && (mustBeInside || !inside(prefix, base))) throw new Error(`file access outside the sandbox: ${p}`);
    };
    const checkAccess: CheckPrefix = (prefix, mustBeInside) => {
      check(prefix, mustBeInside);
      try { refuseLoneSurrogate(prefix); }
      catch (e) { refuseLoneSurrogate(p); throw e; }
    };
    check(abs, true);
    const drive = win ? path.parse(p).root : "";
    const absolute = win
      ? `${path.resolve(cwd, drive)}${path.sep}${p.slice(drive.length)}`
      : path.isAbsolute(p) ? p : `${cwd}/${p}`;
    const volume = path.parse(absolute).root;
    const parts = absolute.slice(volume.length).split(win ? /[\\/]/ : "/");
    let prefix = volume;
    for (const part of parts) {
      if (!part || part === ".") continue;
      // Still check escapes in canceled components, but Windows never traverses a loop canceled by '..'.
      if (win && part === "..") winRealpath(prefix, base, checkAccess, false);
      prefix = path.join(prefix, part);
      check(prefix, part === "..");
    }
    if (!win) return { raw: p === "" ? p : absolute, real: posixRealpath(absolute, base, checkAccess, entry, rawLinkTargets) };
    // Win32 folds dot components before following reparse points. Keep the trailing separator for native I/O.
    const real = winRealpath(abs, base, checkAccess, write, entry && !/[\\/]$/.test(p));
    refuseLoneSurrogate(p);
    const raw = /[\\/]$/.test(p) && !abs.endsWith(path.sep) ? abs + path.sep : abs;
    return { raw, real };
  };
  const resolve = (p: string, write = true): string => checked(p, write).raw;
  const resolveEntry = (p: string, write = false): string => checked(p, write, true).raw;
  // The questions below answer false or null on an error, like Python's. That is safe for the reason askPath gives: no content, and whoever acts walks the path again.
  const asked = (p: string): string | null => askPath(() => resolve(p, false));
  const readable = (p: string): string => readPath(() => resolve(p, false));
  const isKind = (p: string, kind: "isFile" | "isDirectory"): boolean => {
    const abs = asked(p);
    try {
      return abs !== null && fs.statSync(fsArg(abs))[kind]();
    } catch {
      return false;
    }
  };
  const note = (e: Effect): void => opts.onEffect?.(e);
  const normalized = (p: string): string => path.resolve(cwd, p);
  const realpath = (p: string, rawLinkTargets: boolean): string => {
    const { raw, real } = checked(p, false, false, rawLinkTargets);
    if (!win && raw.includes("\0")) fs.lstatSync(fsArg(raw)); // Python realpath raises on NUL, unlike a missing path.
    return real;
  };
  return {
    ...createEntryOps({ win, root: base, resolve, resolveEntry, normalized, note, recording: opts.onEffect !== undefined, fsArg, fsdecode, blobOfBytes }),
    root: base,
    resolve(p) {
      checked(p, true);
      return normalized(p);
    },
    realpath: (p) => realpath(p, false),
    realpathRaw: (p) => realpath(p, true),
    isFile: (p) => isKind(p, "isFile"),
    mtime(p) {
      const abs = readable(p);
      let st: fs.BigIntStats;
      try {
        st = fs.statSync(fsArg(abs), { bigint: true });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return null;
        throw e;
      }
      // Python uses the OS timespec (floor seconds, nonnegative nanoseconds).
      const ns = (st.mtimeNs % 1_000_000_000n + 1_000_000_000n) % 1_000_000_000n;
      return Number((st.mtimeNs - ns) / 1_000_000_000n) + Number(ns) * 1e-9;
    },
    utime(p) {
      const t = String(Date.now() / 1000);
      fs.utimesSync(fsArg(resolve(p)), t, t);
    },
    copyTimes(from, to, { followSymlinks = true, copyFile = false } = {}) {
      const a = fsArg(followSymlinks ? resolve(from, false) : resolveEntry(from));
      const st = (followSymlinks ? fs.statSync : fs.lstatSync)(a, { bigint: true });
      if (copyFile) this.copyFile(from, to); // also checks for special files before opening either path
      const b = fsArg(followSymlinks ? resolve(to) : resolveEntry(to, true));
      // Node treats a negative number as "now" but accepts negative numeric strings. Format exact decimal seconds from ns to avoid JS double rounding.
      const seconds = (ns: bigint): string => {
        const neg = ns < 0n ? "-" : "";
        const abs = ns < 0n ? -ns : ns;
        const frac = abs % 1_000_000_000n;
        return frac === 0n ? `${neg}${abs / 1_000_000_000n}` : `${neg}${abs / 1_000_000_000n}.${String(frac).padStart(9, "0")}`;
      };
      try {
        (followSymlinks ? fs.utimesSync : fs.lutimesSync)(b, seconds(st.atimeNs), seconds(st.mtimeNs));
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (followSymlinks || (code !== "ENOTSUP" && code !== "EPERM" && code !== "ENOSYS")) throw e;
      }
    },
    mode(p) {
      const abs = asked(p);
      try {
        return abs === null ? null : fs.statSync(fsArg(abs)).mode & 0o7777;
      } catch (e) {
        if (!errnoCode(e)) throw e;
        return null;
      }
    },
    chmod(p, mode) {
      fs.chmodSync(fsArg(resolve(p, true)), mode);
    },
    readFile: (p) => fs.readFileSync(fsArg(readable(p))),
    exists(p) {
      const abs = asked(p);
      return abs !== null && fs.existsSync(fsArg(abs));
    },
    isDir: (p) => isKind(p, "isDirectory"),
    lexists(p) {
      const abs = asked(p);
      if (abs === null) return false;
      try {
        fs.lstatSync(fsArg(abs));
        return true;
      } catch {
        return false;
      }
    },
    readlink(p) {
      const abs = askPath(() => resolveEntry(p));
      if (abs === null) return null;
      try {
        return win ? fs.readlinkSync(abs) : fsdecode(fs.readlinkSync(fsArg(abs), { encoding: "buffer" }));
      } catch {
        return null;
      }
    },
    symlink(target, dest) {
      refuseLoneSurrogate(target);
      const abs = resolveEntry(dest, true);
      if (win) {
        const parent = checked(path.dirname(abs), true).real;
        const targetAbs = resolve(path.resolve(parent, target), false);
        let type: "file" | "dir" = "file";
        try {
          if (fs.statSync(targetAbs).isDirectory()) type = "dir";
        } catch (e) {
          if (!errnoCode(e)) throw e; // else unknown: a file link. Where it leads was checked above, the type only decides how Windows opens it.
        }
        fs.symlinkSync(target, abs, type);
      } else {
        fs.symlinkSync(fsArg(target), fsArg(abs));
      }
      // The Python recorder has no symlink effect in its comparison vocabulary.
    },
    statfs(p) {
      const abs = asked(p);
      if (abs === null) return null;
      try {
        const st = fs.statfsSync(fsArg(abs));
        return { bavail: st.bavail, bsize: st.bsize };
      } catch (e) {
        if (!errnoCode(e)) throw e;
        return null;
      }
    },
    isExecutable(p) {
      const abs = asked(p);
      try {
        if (abs === null || !fs.statSync(fsArg(abs)).isFile()) return false;
        if (!win) fs.accessSync(fsArg(abs), fs.constants.X_OK);
        return true;
      } catch (e) {
        if (!errnoCode(e)) throw e;
        return false;
      }
    },
    readdir(p) {
      // libuv's scandir sorts names; opendir/readdir retains the OS order, like Python's os.scandir.
      // Node accepts the buffer encoding here too, though OpenDirOptions omits it.
      const dir = fs.opendirSync(fsArg(readable(p)), { encoding: (win ? "utf8" : "buffer") as BufferEncoding });
      try {
        const names: string[] = [];
        for (let e = dir.readSync(); e; e = dir.readSync()) names.push(Buffer.isBuffer(e.name) ? fsdecode(e.name) : e.name);
        return names;
      } finally {
        dir.closeSync();
      }
    },
    writeFile(p, data, opts) {
      const abs = resolve(p);
      fs.writeFileSync(fsArg(abs), data, opts?.mode === undefined ? undefined : { mode: opts.mode });
      note({ op: "write", path: normalized(p), blob: typeof data === "string" ? data : { b64: Buffer.from(data).toString("base64") } });
    },
    remove(p, o) {
      const abs = resolve(p);
      const dir = fs.lstatSync(fsArg(abs)).isDirectory();
      fs.rmSync(fsArg(abs), { recursive: o?.recursive ?? false });
      note({ op: o?.recursive && dir ? "rmtree" : "remove", path: normalized(p) });
    },
    rename(from, to) {
      const a = resolve(from);
      const b = resolve(to);
      fs.renameSync(fsArg(a), fsArg(b));
      note({ op: "rename", from: normalized(from), to: normalized(to) });
    },
    mkdir(p, opts) {
      const recursive = opts?.recursive ?? true;
      const abs = recursive ? resolve(p) : resolveEntry(p, true);
      fs.mkdirSync(fsArg(abs), { recursive });
      note({ op: "mkdir", path: normalized(p) });
    },
    rmdir(p) {
      const abs = resolve(p);
      fs.rmdirSync(fsArg(abs));
      note({ op: "rmdir", path: normalized(p) });
    },
    copyFile(from, to) {
      const a = fsArg(resolve(from));
      const b = fsArg(resolve(to));
      // shutil.copyfile checks both entries before opening either: opening a FIFO could block.
      const inputs = [[a, from], [b, to]] as const;
      const stats = inputs.map(([p]) => {
        try {
          return fs.statSync(p, { throwIfNoEntry: false });
        } catch {
          return undefined; // both paths were checked above; the copy below meets the error itself
        }
      });
      for (const [i, [, name]] of inputs.entries()) {
        if (stats[i]?.isFIFO()) throw Object.assign(new Error(`\`${name}\` is a named pipe`), { code: "ESPECIALFILE", path: name });
      }
      for (const [i, [, name]] of inputs.entries()) {
        if (!stats[i]?.isSocket()) continue;
        // Python opens the socket as a file; libuv on macOS reports its open errno as unknown.
        const code = process.platform === "darwin" ? "EOPNOTSUPP" : process.platform === "linux" ? "ENXIO" : undefined;
        if (code) throw Object.assign(new Error(code), { code, errno: -os.constants.errno[code], syscall: "copyfile", path: name });
      }
      fs.copyFileSync(a, b);
      note({ op: "copyfile", from: normalized(from), to: normalized(to) });
      note({ op: "write", path: normalized(to), blob: blobOfBytes(fs.readFileSync(b)) });
    },
    move(from, to) {
      const a = resolve(from);
      const b = resolve(to);
      fs.renameSync(fsArg(a), fsArg(b));
      note({ op: "move", from: normalized(from), to: normalized(to) });
    },
  };
}

/** A spawner that fails every call: a port must not start a process outside a replay. */
export const throwingSpawner: Spawner = async (command) => {
  throw new Error(`spawn outside io: ${command}`);
};

/** A `fetch` that fails every call. */
export const throwingFetch: typeof fetch = async () => {
  throw new Error("fetch outside io");
};

/** An io whose spawner and fetch throw and whose file root is the sandbox: the base of every stub-port test. */
export function guardedIo(sandbox: string, over: Partial<PortIo> = {}): PortIo {
  const root = fs.realpathSync.native(sandbox);
  return {
    spawn: throwingSpawner,
    fs: createFileRoot(root, { cwd: root }),
    now: () => 0,
    stdin: "",
    env: {},
    cwd: root,
    fetch: throwingFetch,
    ...over,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The record format (plan, "Record format")
// ---------------------------------------------------------------------------------------------------------------------------------

/** Inline content: UTF-8 text, or base64 for bytes that are not text. */
export type Blob = string | { b64: string };

/** Text when the bytes are valid UTF-8, else base64. */
export function blobOfBytes(b: Buffer): Blob {
  return isUtf8(b) ? b.toString("utf8") : { b64: b.toString("base64") };
}

export function blobBytes(b: Blob): Buffer {
  return typeof b === "string" ? Buffer.from(b, "utf8") : Buffer.from(b.b64, "base64");
}

export function blobText(b: Blob): string {
  return typeof b === "string" ? b : decodeBytes(Buffer.from(b.b64, "base64"));
}

/** The bytes of a blob when they are not valid UTF-8, else undefined. */
export function rawOfBlob(b: Blob): Buffer | undefined {
  if (typeof b === "string") return undefined;
  const bytes = Buffer.from(b.b64, "base64");
  return isUtf8(bytes) ? undefined : bytes;
}

export function isUtf8(b: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

/** UTF-8 text when the bytes are valid UTF-8 (so roots with non-ASCII letters map), else latin1 (bytes stay exact). */
export function decodeBytes(b: Buffer): string {
  return isUtf8(b) ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(b) : b.toString("latin1");
}

export interface RecordRoots {
  home: string;
  agentDir: string;
  cwd: string;
  repoTop: string;
  tmp: string;
}

export const ROOT_NAMES = ["home", "agentDir", "cwd", "repoTop", "tmp"] as const;

export interface RecordedChild {
  /** `argv[0]` is the program. */
  argv: string[];
  cwd: string;
  stdin: Blob;
  /** Keys whose value differs from the parent env of the call. */
  env: Record<string, string>;
  /** Null when the call raised an exception without a return code. */
  exit: number | null;
  stdout: Blob;
  stderr: Blob;
  /** A raw Popen: no output was captured. */
  output?: "none";
  /** The type name of the exception the call raised (`FileNotFoundError`, `TimeoutExpired`, ...). */
  error?: string;
}

export interface ParityRecord {
  v: 1;
  module: string;
  scriptHash: string;
  /** `adapter` or `launcher:<name>`. */
  entry: string;
  /** Interpreter flags of the entry, for example `["-X", "utf8", "-E", "-s"]`. */
  flags: string[];
  python?: string;
  os?: string;
  argv: string[];
  stdin: Blob;
  env: Record<string, string>;
  cwd: string;
  roots: RecordRoots;
  /** Start time, ms since the epoch. */
  clock: number;
  /** The content at first open, or `absent` when the path did not exist. */
  reads: { path: string; blob?: Blob; absent?: true }[];
  lists: { dir: string; names: string[] }[];
  children: RecordedChild[];
  effects: Effect[];
  exit: number;
  stdout: Blob;
  stderr: Blob;
  ms?: number;
  flags2: { masked?: boolean; capped?: boolean; interactive?: boolean; detached?: boolean; network?: boolean; partialIO?: boolean };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Root mapping and normalisation
// ---------------------------------------------------------------------------------------------------------------------------------

const winForm = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p);
const fwd = (p: string): string => p.replace(/\\/g, "/");
const keyOf = (p: string): string => (winForm(p) ? fwd(p).toLowerCase() : fwd(p)).replace(/\/+$/, "");

/** A root starts at a path start: not right behind a name character (`x/REPO/y` does not hold root `/REPO`). */
const ROOT_START = "(?<![\\p{L}\\p{N}_~./\\\\-])";
/** A root matches only when the next character does not continue a path name (`/REPO` is not inside `/REPOSITORY` or `/REPO.bak`). */
const ROOT_END = "(?![\\p{L}\\p{N}_~-]|\\.+[\\p{L}\\p{N}_])";

/**
 * Replaces every root form in ONE pass over the text (one alternation, longest form first), so text that was just rewritten is never
 * mapped again (a sandbox below a record root stays a sandbox path). A Windows drive path (`C:\\`, `c:/`) and every path on win32 compare
 * case-insensitively (the file system does); POSIX stays exact.
 */
export function replaceRoots(text: string, pairs: readonly { form: string; repl: string }[], end: string = ROOT_END): string {
  // A root written inside JSON text has its backslashes doubled (`C:\\Users`); match that spelling too and answer with an equally escaped target.
  const dbl = (x: string): string => x.replace(/\\/g, "\\\\");
  const withJson = pairs.flatMap((p) => (p.form.includes("\\") ? [p, { form: dbl(p.form), repl: dbl(p.repl) }] : [p]));
  const list = withJson.filter((p) => p.form).sort((a, b) => b.form.length - a.form.length);
  if (list.length === 0) return text;
  const esc = (c: string): string => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Case-insensitive roots expand each letter to a class (`[cC]`): inline `(?i:...)` modifiers are a SyntaxError on Node 22.
  const fold = (f: string): string =>
    Array.from(f)
      .map((c) => {
        const lo = c.toLowerCase();
        const up = c.toUpperCase();
        return lo !== up && lo.length === c.length && up.length === c.length ? `[${lo}${up}]` : esc(c);
      })
      .join("");
  const alts = list.map((p) => {
    const form = winForm(p.form) || process.platform === "win32" ? fold(p.form) : Array.from(p.form).map(esc).join("");
    return `${ROOT_START}(${form})${end}`;
  });
  const re = new RegExp(alts.join("|"), "gu");
  return text.replace(re, (...m: unknown[]) => {
    for (let i = 0; i < list.length; i++) if (m[i + 1] !== undefined) return list[i]!.repl;
    return m[0] as string;
  });
}

/** One side's root paths and their placeholders (`<home>`, `<agentDir>`, ...). Longest path first. */
export class Normaliser {
  readonly pairs: { root: string; placeholder: string }[];
  constructor(roots: Record<string, string>) {
    const seen = new Set<string>();
    const pairs: { root: string; placeholder: string }[] = [];
    for (const name of Object.keys(roots)) {
      const root = roots[name]!;
      const k = keyOf(root);
      if (seen.has(k)) continue;
      seen.add(k);
      pairs.push({ root, placeholder: `<${name}>` });
    }
    pairs.sort((a, b) => b.root.length - a.root.length);
    this.pairs = pairs;
  }

  /** Replace root paths in a text by their placeholders (forward and backslash spelling of the root); a root ends at a path boundary. */
  text(s: string): string {
    const forms: { form: string; repl: string }[] = [];
    for (const { root, placeholder } of this.pairs) {
      const f = fwd(root).replace(/\/+$/, "");
      const b = f.replace(/\//g, "\\");
      for (const form of new Set([root.replace(/[\\/]+$/, ""), f, b])) forms.push({ form, repl: placeholder });
    }
    return replaceRoots(s, forms);
  }
}

/** A volatile field of a module (`parity-volatile.json` entry): a pattern replaced by `<name>` on both sides. */
export interface VolatileField {
  name: string;
  pattern: RegExp;
  reason: string;
}

export function applyVolatile(s: string, fields: readonly VolatileField[]): string {
  let out = s;
  for (const f of fields) {
    const re = f.pattern.global ? f.pattern : new RegExp(f.pattern.source, `${f.pattern.flags}g`);
    out = out.replace(re, `<${f.name}>`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 2. Sandbox builder
// ---------------------------------------------------------------------------------------------------------------------------------

export interface Sandbox {
  /** The throw-away directory (real path). */
  dir: string;
  /** Record root name -> sandbox path (a root that shares a path with an earlier one shares its directory). */
  roots: RecordRoots;
  /** Record path -> sandbox path. */
  mapPath(recordPath: string): string;
  /** Record text with every record root path replaced by the sandbox path (argv, env values, stdin, file contents). */
  mapIn(text: string): string;
  /** Normaliser for texts of the record side (record roots). */
  recordNorm: Normaliser;
  /** Normaliser for texts of the sandbox side (sandbox roots). */
  sandboxNorm: Normaliser;
  /** Record paths read or listed outside the five roots: the sandbox keeps them under `other/`, where a port does not look. */
  outside: string[];
  remove(): void;
}

/** A record path with `..` segments resolved lexically, by its own spelling (drive letter or backslash: win32, else posix). Other paths stay as spelled. */
function resolveDots(p: string): string {
  if (!/(^|[\\/])\.\.([\\/]|$)/.test(p)) return p;
  return winForm(p) || p.includes("\\") ? path.win32.normalize(p) : path.posix.normalize(p);
}

function relUnder(root: string, p: string): string | null {
  const r = keyOf(root);
  const q = keyOf(p);
  if (q === r) return "";
  if (q.startsWith(`${r}/`)) return fwd(p).slice(fwd(root).replace(/\/+$/, "").length + 1);
  return null;
}

/** A record root with the sandbox directory it maps to. */
export interface RootPair {
  rec: string;
  sb: string;
}

/**
 * Record text -> sandbox text in ONE pass. Only the outermost root of a path is a form: its record spelling (forward, backslash, doubled in
 * JSON) is replaced by its sandbox spelling, and the text after it stays byte for byte as recorded. A nested root (`/REPO/work` under
 * `/REPO`) therefore maps through its outer root (`${sb}/work`): no separator is rewritten, on win32 too, where the nested sandbox
 * directory is built with `path.join`. Duplicate roots are not in `pairs` (the caller dedupes them).
 */
export function mapRootText(text: string, pairs: readonly RootPair[]): string {
  const outer = pairs.filter((p) => !pairs.some((q) => keyOf(q.rec) !== keyOf(p.rec) && relUnder(q.rec, p.rec) !== null));
  const forms = outer.flatMap((p) =>
    [...new Set([p.rec.replace(/[\\/]+$/, ""), fwd(p.rec).replace(/\/+$/, "")])].map((form) => ({ form, repl: p.sb })),
  );
  return replaceRoots(text, forms);
}

/**
 * The sandbox spelling of every record root, pure (no fs). One rule: a root with no outer root is `outer(name)`; a nested root is
 * `mapRootText(record root text)`: the outer sandbox root plus the record's own tail, no separator rewritten. That one string is the root
 * the port gets (`io.cwd`, env), the directory built on disk (a mixed-separator path is valid on win32) and the nested form in the
 * sandbox-side Normaliser, so a record-side `<cwd>/a` and the sandbox side normalise alike and `mapIn(record root) === roots[name]`.
 */
export function deriveSandboxRoots(recRoots: RecordRoots, outer: (name: string) => string): { target: Record<string, string>; placed: (RootPair & { name: string })[] } {
  const target: Record<string, string> = {};
  // Parents first: a nested root (agentDir below home) is placed after the root that contains it.
  const names = [...ROOT_NAMES].sort((a, b) => keyOf(recRoots[a]).length - keyOf(recRoots[b]).length);
  const placed: (RootPair & { name: string })[] = [];
  for (const name of names) {
    const rec = recRoots[name];
    const dup = placed.find((p) => keyOf(p.rec) === keyOf(rec));
    if (dup) {
      target[name] = dup.sb;
      continue;
    }
    const under = placed.some((p) => relUnder(p.rec, rec) !== null);
    const sb = under ? mapRootText(rec, placed) : outer(name);
    placed.push({ name, rec, sb });
    target[name] = sb;
  }
  const sandboxDir = outer("");
  for (const name of ROOT_NAMES) {
    const rec = recRoots[name];
    if (typeof rec !== "string" || rec.trim() === "" || /^([A-Za-z]:)?[\\/]*$/.test(rec)) throw new UnsafeRootError(`root ${name} is empty or a file-system root`);
    if (!strictlyInside(sandboxDir, target[name]!)) throw new UnsafeRootError(`root ${name} does not map below the sandbox`);
  }
  return { target, placed };
}

/** A record whose roots do not all map strictly below the sandbox directory: nothing is built. */
export class UnsafeRootError extends Error {
  constructor(detail: string) {
    super(`unsafe-root: ${detail}`);
    this.name = "UnsafeRootError";
  }
}

/** True when `p` resolves strictly below `dir` (separator-bounded prefix; drive forms and case folded for a win32 path). */
export function strictlyInside(dir: string, p: string): boolean {
  const win = winForm(dir) || dir.includes("\\") || winForm(p);
  const m = win ? path.win32 : path.posix;
  const fold = (x: string): string => (win ? x.toLowerCase() : x);
  const a = fold(m.resolve(dir));
  const b = fold(m.resolve(p));
  if (a === b) return false;
  return b.startsWith(a.endsWith(m.sep) ? a : a + m.sep);
}

/** Refuses a record whose roots escape: pure, runs before any directory exists. */
function assertSafeRoots(recRoots: RecordRoots, outerDir: string): void {
  deriveSandboxRoots(recRoots, (name) => path.join(outerDir, name));
}

/** Where a sandbox lives: `make` returns a fresh empty directory, `remove` deletes it again. The worker passes a folder under `parity/shadow/tmp/`. */
export interface TmpBase {
  make(prefix: string): string;
  remove(dir: string): void;
}

export const osTmpBase: TmpBase = {
  make: (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix)),
  remove: (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }),
};

/** Build a sandbox directory from a record: roots, then the files it read and the directories it listed. */
export function buildSandbox(record: ParityRecord, base: TmpBase = osTmpBase): Sandbox {
  const recRoots = record.roots;
  assertSafeRoots(recRoots, path.resolve(path.sep, "pf-parity-sentinel"));
  const dir = fs.realpathSync.native(base.make("pf-parity-"));
  try {
    return buildSandboxIn(record, base, dir, recRoots);
  } catch (e) {
    base.remove(dir);
    throw e;
  }
}

function buildSandboxIn(record: ParityRecord, base: TmpBase, dir: string, recRoots: RecordRoots): Sandbox {
  const { target, placed } = deriveSandboxRoots(recRoots, (name) => path.join(dir, name));
  for (const n of ROOT_NAMES) if (!strictlyInside(dir, target[n]!)) throw new UnsafeRootError(`root ${n} does not map below the sandbox`);
  for (const p of placed) fs.mkdirSync(p.sb, { recursive: true });
  const roots = target as unknown as RecordRoots;
  const byLength = [...placed].sort((a, b) => keyOf(b.rec).length - keyOf(a.rec).length);
  const mapPath0 = (raw: string): string => {
    const p = resolveDots(raw);
    for (const r of byLength) {
      const rel = relUnder(r.rec, p);
      if (rel !== null) return rel === "" ? r.sb : path.join(r.sb, ...rel.split("/"));
    }
    return path.join(dir, "other", ...fwd(p).replace(/^([A-Za-z]):/, "$1").split("/").filter(Boolean));
  };
  // Final invariant: every path the builder or the replay derives lies strictly inside the sandbox directory.
  const mapPath = (raw: string): string => {
    const m = mapPath0(raw);
    if (!strictlyInside(dir, m)) throw new UnsafeRootError("a mapped path leaves the sandbox");
    return m;
  };
  const mapIn = (text: string): string => mapRootText(text, placed);
  const inRoots = (p: string): boolean => byLength.some((r) => relUnder(r.rec, resolveDots(p)) !== null);
  const outside = [...new Set([...record.reads.map((r) => r.path), ...record.lists.map((l) => l.dir)].filter((p) => !inRoots(p)))];
  const dirPaths = new Set<string>();
  for (const l of record.lists) dirPaths.add(keyOf(resolveDots(l.dir)));
  const isDir = (p: string): boolean => {
    const k = keyOf(resolveDots(p));
    if (dirPaths.has(k)) return true;
    return record.reads.some((r) => keyOf(resolveDots(r.path)).startsWith(`${k}/`));
  };
  // Listed names: a directory when something else in the record lists or reads below it, else an empty file.
  for (const l of record.lists) {
    fs.mkdirSync(mapPath(l.dir), { recursive: true });
    for (const n of l.names) {
      const child = `${fwd(l.dir).replace(/\/+$/, "")}/${n}`;
      const abs = mapPath(child);
      if (isDir(child)) fs.mkdirSync(abs, { recursive: true });
      else if (!fs.existsSync(abs)) fs.writeFileSync(abs, ""); // our own new folder, strictly inside it, and it holds no links
    }
  }
  for (const r of record.reads) {
    if (r.absent || r.blob === undefined) continue;
    const abs = mapPath(r.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof r.blob === "string" ? mapIn(r.blob) : blobBytes(r.blob));
  }
  const recSide: Record<string, string> = {};
  const sbSide: Record<string, string> = {};
  for (const n of ROOT_NAMES) {
    recSide[n] = recRoots[n];
    sbSide[n] = target[n]!;
  }
  return {
    dir,
    roots,
    mapPath,
    mapIn,
    recordNorm: new Normaliser(recSide),
    sandboxNorm: new Normaliser(sbSide),
    outside,
    remove: () => base.remove(dir),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Observed behaviour (one side of a comparison)
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ChildCall {
  argv: string[];
  cwd: string;
  stdin: string;
  env: Record<string, string>;
}

export interface Observed {
  exit: number;
  stdout: string;
  stderr: string;
  /** The exact bytes of a stream that is not valid UTF-8 (the text is then latin1 and only for display): compared as bytes, never normalised. */
  rawStdout?: Buffer;
  rawStderr?: Buffer;
  /** Files written: path -> final bytes. */
  writes: Map<string, Buffer>;
  /** Paths of `writes` whose bytes were not recorded: they are compared by presence only. */
  unknownWrites?: ReadonlySet<string>;
  /** Removes, renames, mkdir, rmdir, rmtree, copyfile, move in call order (after the file-operation shape collapse of `finalState`). */
  ops: Exclude<Effect, { op: "write" }>[];
  /** The ordered effects behind `writes` and `ops`; with a temp root they give the temp-name map of this side. */
  effects?: readonly Effect[];
  children: ChildCall[];
}

const under = (p: string, dir: string): boolean => p === dir || p.startsWith(`${dir.replace(/[\\/]+$/, "")}/`) || p.startsWith(`${dir.replace(/[\\/]+$/, "")}\\`);

/**
 * The final state of an ordered effect list: the bytes each file holds at the end, at its final path, and the removes, renames and
 * directory changes in call order. File-operation shape, applied to both sides so a port's single operation equals the recorder's steps:
 * the `remove`/`rmdir` entries that directly follow an `rmtree` are its own steps and are dropped (their relative paths are wrong anyway);
 * the `rename` that follows a `move` of the same pair is dropped; an atomic write (a `write` of a file that a later `rename` moves to its
 * target, the temp file written nowhere after) collapses to one `write` of the target with the final bytes: the `rename` is dropped, so a
 * random temp name never reaches the comparison. A write after a `copyfile` of the same target keeps its bytes in `writes`.
 */
export function finalState(effects: readonly Effect[]): { writes: Map<string, Buffer>; ops: Observed["ops"]; unknown: Set<string> } {
  const drop = new Set<number>();
  const probe = new Set<number>();
  for (let i = 0; i < effects.length; i++) {
    const e = effects[i]!;
    if (e.op === "rmtree") {
      for (let j = i + 1; j < effects.length; j++) {
        const n = effects[j]!;
        if (n.op !== "remove" && n.op !== "rmdir") break;
        drop.add(j);
      }
    } else if (e.op === "move") {
      const n = effects[i + 1];
      if (n && n.op === "rename" && n.from === e.from && n.to === e.to) drop.add(i + 1);
    } else if (e.op === "remove") {
      // a file that did not exist before the run, written and removed again (a writability probe such as tempfile's): no net effect
      if (effects.slice(0, i).some((w) => w.op === "write" && w.path === e.path && w.unknown === true)) probe.add(i);
    } else if (e.op === "rename") {
      const wrote = effects.slice(0, i).some((w) => w.op === "write" && w.path === e.from);
      const again = effects.slice(i + 1).some((w) => w.op === "write" && w.path === e.from);
      if (wrote && !again) drop.add(i);
    }
  }
  const writes = new Map<string, Buffer>();
  const unknown = new Set<string>();
  const ops: Observed["ops"] = [];
  const moveWrites = (from: string, to: string): void => {
    for (const p of [...writes.keys()]) {
      if (!under(p, from)) continue;
      const b = writes.get(p)!;
      const was = unknown.has(p);
      writes.delete(p);
      unknown.delete(p);
      const np = to + p.slice(from.length);
      writes.set(np, b);
      if (was) unknown.add(np);
    }
  };
  const dropWrites = (dir: string): void => {
    for (const p of [...writes.keys()]) {
      if (under(p, dir)) {
        writes.delete(p);
        unknown.delete(p);
      }
    }
  };
  for (let i = 0; i < effects.length; i++) {
    const e = effects[i]!;
    if (e.op === "write") {
      writes.set(e.path, blobBytes(e.blob));
      if (e.unknown) unknown.add(e.path);
      else unknown.delete(e.path);
      continue;
    }
    const dropped = drop.has(i) || probe.has(i);
    if (e.op === "remove" || e.op === "rmdir" || e.op === "rmtree") {
      if (!drop.has(i)) dropWrites(e.path);
    } else if (e.op === "rename" || e.op === "move") {
      moveWrites(e.from, e.to);
    }
    if (!dropped) ops.push(e);
  }
  return { writes, ops, unknown };
}

export function rawFields(out: Buffer | undefined, err: Buffer | undefined): { rawStdout?: Buffer; rawStderr?: Buffer } {
  return { ...(out ? { rawStdout: out } : {}), ...(err ? { rawStderr: err } : {}) };
}

/** A record effect with its paths' `..` segments resolved, as the port file root reports them. */
function effectResolved(e: Effect): Effect {
  if (e.op === "rename" || e.op === "copyfile" || e.op === "move") return { ...e, from: resolveDots(e.from), to: resolveDots(e.to) };
  return { ...e, path: resolveDots(e.path) };
}

/** The recorded (Python) side of a record, as an Observed. */
export function observedOfRecord(r: ParityRecord): Observed {
  const effects = r.effects.map(effectResolved);
  const { writes, ops, unknown } = finalState(effects);
  return {
    effects,
    ...(unknown.size > 0 ? { unknownWrites: unknown } : {}),
    exit: r.exit,
    stdout: blobText(r.stdout),
    stderr: blobText(r.stderr),
    ...rawFields(rawOfBlob(r.stdout), rawOfBlob(r.stderr)),
    writes,
    ops,
    children: r.children.map((c) => ({ argv: c.argv, cwd: c.cwd, stdin: blobText(c.stdin), env: c.env })),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 3. Replay spawner
// ---------------------------------------------------------------------------------------------------------------------------------

export interface Replay {
  spawn: Spawner;
  /** The calls the port made, in order. */
  calls: ChildCall[];
  /** `diverged at child k` once a call differed from the record or the record held no such call. */
  diverged(): string | undefined;
  /** Like `diverged()`, and also reports a record that holds more calls than the port made. */
  finish(): string | undefined;
}

/** A mapped temp name ends at a path separator, a quote, whitespace or the end of the text (so `<tmp:1>2` cannot arise). */
const TEMP_END = "(?=$|[/\\\\'\"\\s])";

/** The paths one run created under its temp root, numbered in creation order: a random temp name never decides a match or a comparison. */
export interface TempMap {
  /** The created paths in order; `names[i]` is `<tmp:i+1>`. */
  names: string[];
  /** Replaces each created path (longest first, also inside a longer string, ending at a boundary) by its `<tmp:n>`. */
  text(s: string): string;
}

const trimSep = (p: string): string => {
  const t = p.replace(/[\\/]+$/, "");
  return t === "" ? p : t;
};

/** Is `p` below `root` (not equal)? A trailing separator is ignored; a Windows path compares case-insensitively with both slash forms. */
function belowRoot(p: string, root: string): boolean {
  const ci = winForm(root) || winForm(p) || process.platform === "win32";
  const k = (x: string): string => {
    const y = trimSep(ci ? fwd(x) : x).replace(/\/+$/, "");
    return ci ? y.toLowerCase() : y;
  };
  const a = k(p);
  const r = k(root);
  return a !== r && a.startsWith(`${r}/`);
}

/** `mkdir` and `write` effects under `tmpRoot`, first appearance, in effect order. */
export function tempMap(effects: readonly Effect[], tmpRoot: string, withProbes = false): TempMap {
  const names: string[] = [];
  const seen = new Set<string>();
  // a probe (a file that did not exist, written and removed again: tempfile's writability check) has no net effect and is not numbered
  const probes = new Set<string>();
  if (!withProbes) {
    effects.forEach((e, i) => {
      if (e.op === "remove" && effects.slice(0, i).some((w) => w.op === "write" && w.path === e.path && w.unknown === true)) probes.add(keyOf(e.path));
    });
  }
  if (tmpRoot) {
    for (const e of effects) {
      if (e.op !== "mkdir" && e.op !== "write") continue;
      if (probes.has(keyOf(e.path))) continue;
      const k = keyOf(e.path);
      if (seen.has(k) || !belowRoot(e.path, tmpRoot)) continue;
      seen.add(k);
      names.push(e.path);
    }
  }
  const forms = names.flatMap((n, i) => [...new Set([trimSep(n), fwd(trimSep(n)), trimSep(n).replace(/\//g, "\\")])].map((form) => ({ form, repl: `<tmp:${i + 1}>` })));
  return { names, text: (t) => (forms.length === 0 ? t : replaceRoots(t, forms, TEMP_END)) };
}

const NO_TEMP: TempMap = { names: [], text: (t) => t };

export interface ReplayOptions {
  /** Maps the text of a recorded child answer (stdout, stderr) into the sandbox; a binary answer stays as recorded. Without it answers are returned as recorded. */
  mapOut?: (text: string) => string;
  /** Normaliser of the record's roots. */
  recordNorm: Normaliser;
  /** Normaliser of the sandbox roots (what the port passes). */
  sandboxNorm: Normaliser;
  /** Env the port sees: the delta of a call is taken against it. */
  baseEnv: Record<string, string>;
  /** The cwd a call without `cwd` runs in. */
  cwd: string;
  /** Volatile rules applied to both sides of a call match. */
  volatile?: readonly VolatileField[];
  /**
   * Temp names: the record's effects and temp root, the sandbox's temp root and the live effect list of the run (read at every call).
   * Each side's created temp paths are replaced by `<tmp:n>` in the call match, and a recorded answer's record temp names become the live ones.
   */
  temp?: { recordEffects: readonly Effect[]; recordTmp: string; sandboxTmp: string; live: () => readonly Effect[] };
}

function envDelta(env: Record<string, string> | undefined, base: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(env ?? {}).sort()) if (env![k] !== base[k]) out[k] = env![k]!;
  return out;
}

function canonCall(c: ChildCall, n: Normaliser, tm: TempMap = NO_TEMP, vol: readonly VolatileField[] = []): string {
  const t = (x: string): string => applyVolatile(n.text(tm.text(x)), vol);
  const env: Record<string, string> = {};
  for (const k of Object.keys(c.env).sort()) env[k] = t(c.env[k]!);
  return JSON.stringify({ argv: c.argv.map(t), cwd: t(c.cwd), stdin: t(c.stdin), env });
}

/** Answers child calls from the record in order. Starts no process. The first unequal call ends the replay. */
export function replaySpawner(children: readonly RecordedChild[], o: ReplayOptions): Replay {
  const calls: ChildCall[] = [];
  let diverged: string | undefined;
  const stop = (k: number): never => {
    diverged ??= `diverged at child ${k}`;
    throw new Error(diverged);
  };
  const recTemp = o.temp ? tempMap(o.temp.recordEffects, o.temp.recordTmp) : NO_TEMP;
  const spawn: Spawner = async (command: string, args: string[], options: SpawnOptions): Promise<SpawnResult> => {
    const k = calls.length;
    const call: ChildCall = {
      argv: [command, ...args],
      cwd: options.cwd ?? o.cwd,
      stdin: options.input ?? "",
      env: envDelta(options.env, o.baseEnv),
    };
    calls.push(call);
    if (diverged) return stop(k);
    const rec = children[k];
    if (!rec) return stop(k);
    const want: ChildCall = { argv: rec.argv, cwd: rec.cwd, stdin: blobText(rec.stdin), env: rec.env };
    const liveTemp = o.temp ? tempMap(o.temp.live(), o.temp.sandboxTmp) : NO_TEMP;
    if (canonCall(call, o.sandboxNorm, liveTemp, o.volatile) !== canonCall(want, o.recordNorm, recTemp, o.volatile)) return stop(k);
    // A record temp name inside an answer is the run's own temp name at the same position.
    const toLive = recTemp.names.length > 0 && liveTemp.names.length > 0
      ? recTemp.names.flatMap((n, i) => (liveTemp.names[i] ? [{ form: trimSep(n), repl: liveTemp.names[i]! }] : []))
      : [];
    const mapTemp = (t: string): string => (toLive.length === 0 ? t : replaceRoots(t, toLive, TEMP_END));
    if (rec.error === "FileNotFoundError" || rec.error === "PermissionError") {
      const e = Object.assign(new Error(`${rec.error}: ${command}`), { code: rec.error === "FileNotFoundError" ? "ENOENT" : "EACCES" });
      return { code: null, stdout: "", stderr: "", error: e, timedOut: false };
    }
    const timedOut = rec.error === "TimeoutExpired";
    if (rec.error && rec.error !== "CalledProcessError" && !timedOut) return stop(k);
    if (rec.output === "none") return { code: timedOut ? null : rec.exit, stdout: "", stderr: "", timedOut };
    const rawStdout = rawOfBlob(rec.stdout), rawStderr = rawOfBlob(rec.stderr);
    const answer = (b: Blob, raw: Buffer | undefined): string => {
      const text = blobText(b);
      return o.mapOut && !raw ? o.mapOut(mapTemp(text)) : text;
    };
    return {
      code: timedOut ? null : rec.exit,
      stdout: answer(rec.stdout, rawStdout),
      stderr: answer(rec.stderr, rawStderr),
      ...(rawStdout ? { rawStdout } : {}), ...(rawStderr ? { rawStderr } : {}),
      timedOut,
    };
  };
  return {
    spawn,
    calls,
    diverged: () => diverged,
    finish: () => diverged ?? (calls.length < children.length ? `diverged at child ${calls.length}` : undefined),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 4. Comparison (the net-2 table)
// ---------------------------------------------------------------------------------------------------------------------------------

export type DiffKind = "exit" | "stdout" | "stderr" | "traceback" | "files" | "ops" | "children" | "guard";

export interface Difference {
  kind: DiffKind;
  /** The path, program or `child k` the difference is about. */
  at?: string;
  expected: string;
  actual: string;
}

export interface CompareOptions {
  expectedNorm: Normaliser;
  actualNorm: Normaliser;
  volatile?: readonly VolatileField[];
  /** Temp roots of each side: with the sides' ordered effects (`Observed.effects`) they give the temp-name maps. */
  expectedTmpRoot?: string;
  actualTmpRoot?: string;
  /** A guard verdict: stdout, stderr (the reason text) and the exit code are compared as bytes, no normalisation. */
  guard?: boolean;
  /** Child calls are not observable on one side (the live runner): skip that comparison. */
  skipChildren?: boolean;
}

export interface Comparison {
  equal: boolean;
  diffs: Difference[];
  /** A Python traceback on the expected side: listed as "crash" for the parity-exception rule. */
  crash: boolean;
  /** `diverged at child k`, when the children differ. */
  diverged?: string;
}

const TRACEBACK = "Traceback (most recent call last):";
/** stderr ends with a traceback: the header, indented frames, and a final exception line. */
const endsWithTraceback = (s: string): boolean => {
  const lines = s.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const at = lines.lastIndexOf(TRACEBACK);
  if (at < 0) return false;
  // After the header only frame lines (indented, or `File ...`) and the exception line(s) follow; the exception line is the last unindented line.
  const rest = lines.slice(at + 1);
  const exc = rest.findIndex((l) => l !== "" && !/^\s/.test(l));
  return exc >= 0;
};
const lastLine = (s: string): string => s.split(/\r?\n/).filter((l) => l.trim() !== "").pop() ?? "";
const clip = (s: string): string => (s.length > 300 ? `${s.slice(0, 300)}...` : s);
const isArgparse = (o: Observed): boolean => o.exit === 2 && /^usage: /m.test(o.stderr);

export function compareObserved(expected: Observed, actual: Observed, o: CompareOptions): Comparison {
  const diffs: Difference[] = [];
  const vol = o.volatile ?? [];
  const tmE = o.expectedTmpRoot ? tempMap(expected.effects ?? [], o.expectedTmpRoot) : NO_TEMP;
  const tmA = o.actualTmpRoot ? tempMap(actual.effects ?? [], o.actualTmpRoot) : NO_TEMP;
  const normE = (s: string): string => applyVolatile(o.expectedNorm.text(tmE.text(s)), vol);
  const normA = (s: string): string => applyVolatile(o.actualNorm.text(tmA.text(s)), vol);
  const push = (kind: DiffKind, expectedText: string, actualText: string, at?: string): void => {
    diffs.push({ kind, ...(at === undefined ? {} : { at }), expected: clip(expectedText), actual: clip(actualText) });
  };
  // Python crashed: an uncaught exception exits non-zero and its traceback ends stderr. A traceback printed with exit 0 is ordinary stderr.
  const crash = expected.exit !== 0 && !expected.rawStderr && endsWithTraceback(expected.stderr);
  // A stream that is not valid UTF-8 on either side: exact bytes, nothing normalised (a text side is its UTF-8 bytes).
  const bytesOf = (raw: Buffer | undefined, text: string): Buffer => raw ?? Buffer.from(text, "utf8");
  const rawDiff = (name: "stdout" | "stderr", ex: Observed["rawStdout"], ac: Observed["rawStdout"], et: string, at: string): boolean => {
    if (!ex && !ac) return false;
    if (!bytesOf(ex, et).equals(bytesOf(ac, at))) push(name, bytesOf(ex, et).toString("latin1"), bytesOf(ac, at).toString("latin1"));
    return true;
  };

  if (expected.exit !== actual.exit) push("exit", String(expected.exit), String(actual.exit));

  // Each stream follows its own row; a traceback relaxes the stderr comparison only.
  // A guard verdict is bytes on both streams (known limit for N4: no root mapping of paths inside a verdict); argparse only on stderr.
  const bytes = o.guard || (!crash && isArgparse(expected));
  const kind = o.guard ? "guard" : undefined;
  if (!o.guard && rawDiff("stdout", expected.rawStdout, actual.rawStdout, expected.stdout, actual.stdout)) {
    // compared as bytes above
  } else if (o.guard) {
    if (expected.stdout !== actual.stdout) push(kind ?? "stdout", expected.stdout, actual.stdout, kind && "stdout");
  } else {
    const so = normE(expected.stdout);
    const sa = normA(actual.stdout);
    if (so !== sa) push("stdout", so, sa);
  }
  if (!o.guard && !crash && rawDiff("stderr", expected.rawStderr, actual.rawStderr, expected.stderr, actual.stderr)) {
    // compared as bytes above
  } else if (crash) {
    // Traceback body is not compared: exit code (above) and the last line (exception type), roots mapped.
    const a = normE(lastLine(expected.stderr));
    const b = normA(lastLine(actual.stderr));
    if (a !== b) push("traceback", a, b);
  } else if (bytes) {
    if (expected.stderr !== actual.stderr) push(kind ?? "stderr", expected.stderr, actual.stderr, kind && "stderr");
  } else {
    const eo = normE(expected.stderr);
    const ea = normA(actual.stderr);
    if (eo !== ea) push("stderr", eo, ea);
  }

  // Files written: same set of paths, same bytes (no modes, no times).
  const unknownE = new Set<string>();
  const unknownA = new Set<string>();
  const files = (w: Map<string, Buffer>, norm: (s: string) => string, unk: ReadonlySet<string> | undefined, mark: Set<string>): Map<string, string> => {
    const m = new Map<string, string>();
    for (const [p, b] of w) {
      const key = norm(p);
      m.set(key, norm(decodeBytes(b)));
      if (unk?.has(p)) mark.add(key);
    }
    return m;
  };
  const fe = files(expected.writes, normE, expected.unknownWrites, unknownE);
  const fa = files(actual.writes, normA, actual.unknownWrites, unknownA);
  for (const p of [...new Set([...fe.keys(), ...fa.keys()])].sort()) {
    const x = fe.get(p);
    const y = fa.get(p);
    if (x === undefined) push("files", "(not written)", "written", p);
    else if (y === undefined) push("files", "written", "(not written)", p);
    else if (x !== y && !unknownE.has(p) && !unknownA.has(p)) push("files", x, y, p);
  }

  const opText = (op: Observed["ops"][number], t: (s: string) => string): string => {
    return op.op === "rename" || op.op === "copyfile" || op.op === "move" ? `${op.op} ${t(op.from)} -> ${t(op.to)}` : `${op.op} ${t(op.path)}`;
  };
  const oe = expected.ops.map((x) => opText(x, normE));
  const oa = actual.ops.map((x) => opText(x, normA));
  if (JSON.stringify(oe) !== JSON.stringify(oa)) push("ops", oe.join("\n"), oa.join("\n"));

  let diverged: string | undefined;
  if (!o.skipChildren) {
    const n = Math.max(expected.children.length, actual.children.length);
    for (let k = 0; k < n; k++) {
      const x = expected.children[k];
      const y = actual.children[k];
      const cx = x ? canonCall(x, o.expectedNorm, tmE, vol) : "(none)";
      const cy = y ? canonCall(y, o.actualNorm, tmA, vol) : "(none)";
      if (cx !== cy) {
        diverged = `diverged at child ${k}`;
        push("children", cx, cy, `child ${k}`);
        break;
      }
    }
  }
  return { equal: diffs.length === 0, diffs, crash, ...(diverged ? { diverged } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// 5. Outcomes
// ---------------------------------------------------------------------------------------------------------------------------------

/** `stale`: the script changed since the recording, so the Python replay differs from the record; assigned by the shadow worker (N4), not by `judge`. */
export type Outcome = "equal" | "explained" | "unfaithful" | "masked" | "skipped" | "unexplained" | "stale";

/** A committed explained-difference rule: a difference it covers is "explained". */
export interface ExplainRule {
  id: string;
  reason: string;
  kind: DiffKind;
  /** Narrows the rule; no `match` covers every difference of the kind. */
  match?: (d: Difference) => boolean;
}

export interface Judgement {
  outcome: Outcome;
  diffs: Difference[];
  /** Ids of the rules that covered the differences (outcome `explained`). */
  rules: string[];
  crash: boolean;
  diverged?: string;
  reason?: string;
}

export interface JudgeInput {
  record: ParityRecord;
  /** The sandbox the run happened in. */
  sandbox: Sandbox;
  /** What the TypeScript port did. */
  actual: Observed;
  /**
   * What the Python replay did, when it was run: a difference from the record makes the record `unfaithful`. A replay equal to the record
   * shows the sandbox is faithful, so a read outside the roots no longer makes a port difference `unfaithful`.
   */
  pythonReplay?: Observed;
  /**
   * The Python replay is the expected side (the shadow worker: faithful to the record already, its OS-level streams are the reference): the
   * port is compared with it, in its own sandbox. The record's own checks (flags) still apply. Implies `faithful`.
   */
  expectedSide?: { observed: Observed; norm: Normaliser; tmpRoot: string };
  /** The Python replay was checked equal to the record: a read outside the roots no longer makes a port difference `unfaithful`. */
  faithful?: boolean;
  volatile?: readonly VolatileField[];
  rules?: readonly ExplainRule[];
  guard?: boolean;
}

/** One record, one outcome. */
export function judge(i: JudgeInput): Judgement {
  const f = i.record.flags2;
  if (f.interactive || f.detached || f.capped || f.network) {
    const why = f.interactive ? "interactive" : f.detached ? "detached" : f.capped ? "capped" : "network";
    return { outcome: "skipped", diffs: [], rules: [], crash: false, reason: why };
  }
  if (f.masked) return { outcome: "masked", diffs: [], rules: [], crash: false };
  const expected = i.expectedSide ? i.expectedSide.observed : observedOfRecord(i.record);
  const base = {
    expectedNorm: i.expectedSide ? i.expectedSide.norm : i.sandbox.recordNorm,
    expectedTmpRoot: i.expectedSide ? i.expectedSide.tmpRoot : i.record.roots.tmp,
    actualTmpRoot: i.sandbox.roots.tmp,
    volatile: i.volatile,
    guard: i.guard,
  };
  if (i.pythonReplay) {
    const p = compareObserved(expected, i.pythonReplay, { ...base, actualNorm: i.sandbox.sandboxNorm });
    if (!p.equal) return { outcome: "unfaithful", diffs: p.diffs, rules: [], crash: p.crash, ...(p.diverged ? { diverged: p.diverged } : {}) };
  }
  const c = compareObserved(expected, i.actual, { ...base, actualNorm: i.sandbox.sandboxNorm });
  const res = { diffs: c.diffs, crash: c.crash, ...(c.diverged ? { diverged: c.diverged } : {}) };
  if (c.equal) return { outcome: "equal", rules: [], ...res };
  // The record holds an input outside the five roots that the sandbox cannot give the port: the run is not faithful, not a port difference.
  if (i.sandbox.outside.length > 0 && !i.pythonReplay && !i.faithful && !i.expectedSide) {
    return { outcome: "unfaithful", rules: [], ...res, reason: `record read outside the roots: ${i.sandbox.outside.join(", ")}` };
  }
  const used = new Set<string>();
  for (const d of c.diffs) {
    const rule = (i.rules ?? []).find((r) => r.kind === d.kind && (!r.match || r.match(d)));
    if (!rule) return { outcome: "unexplained", rules: [], ...res };
    used.add(rule.id);
  }
  return { outcome: "explained", rules: [...used].sort(), ...res };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Running a port on a record (the shadow run, in process)
// ---------------------------------------------------------------------------------------------------------------------------------

export interface PortRun {
  observed: Observed;
  diverged?: string;
  sandbox: Sandbox;
}

export interface RunOptions {
  /** Where the sandbox lives (default: a folder under the OS temp dir). */
  base?: TmpBase;
  /** Gives the port's env the host's PATH (the recorded PATH is a hash and never reaches a port). */
  hostPath?: boolean;
  /** Volatile rules of the module, applied to the child-call match. */
  volatile?: readonly VolatileField[];
  /** Runs the port instead of calling it directly (the worker adds a deadline). */
  run?: (main: PortMain, argv: string[], io: PortIo) => Promise<PortOutput>;
}

/** CPython 3.13's default stdout error handler for adapter and CLI launches (no PYTHONIOENCODING override). */
export function pythonStdoutSurrogateEscape(flags: readonly string[], env: Record<string, string | undefined>, platform: string = process.platform): boolean {
  // config_get_stdio_errors: Windows uses surrogateescape even when UTF-8 Mode is off.
  if (platform === "win32") return true;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!;
    if (!flag.startsWith("-X")) continue;
    const option = flag === "-X" ? flags[++i] : flag.slice(2);
    if (option === "utf8" || option === "utf8=1") return true;
    if (option === "utf8=0") break;
  }
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "C";
  if (["C", "POSIX", "C.UTF-8", "C.utf8", "UTF-8"].includes(locale)) return true;
  // A conventional language locale is strict when installed, regardless of its codeset.
  // Step 12 locale exception (brief-9.md): under -E -s Node cannot query libc's installed locales or use their legacy encodings.
  // A conventional but uninstalled name stays strict here; only a malformed name falls back to C.
  return !/^[a-z]{2,3}(?:_[A-Z]{2})?(?:\.[\w-]+)?(?:@[\w-]+)?$/.test(locale);
}

/** The package root of this checkout (paritykit.ts is in `extensions/core-adapter/`): the path a recording's reads of the package files carry. */
const KIT_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Run `main` on a record: file access in the sandbox, child calls answered by the record, the recorded clock. The caller removes the sandbox. */
export async function runPortOnRecord(main: PortMain, record: ParityRecord, o: RunOptions = {}): Promise<PortRun> {
  const sandbox = buildSandbox(record, o.base);
  // The sandbox redirects (home, agent dir, temp: the same as the live runner) first; the recorded env on top, so a key the record names keeps
  // its recorded value, with root paths mapped into the sandbox.
  const env: Record<string, string> = { ...sandboxEnv(sandbox.roots), ...homeEnv(sandbox.roots.home), ...(o.hostPath ? hostPathEnv() : {}) };
  for (const [k, v] of Object.entries(record.env)) env[k] = sandbox.mapIn(v);
  const cwd = sandbox.mapPath(record.cwd);
  fs.mkdirSync(cwd, { recursive: true });
  const effects: Effect[] = [];
  const replay = replaySpawner(record.children, {
    recordNorm: sandbox.recordNorm,
    sandboxNorm: sandbox.sandboxNorm,
    baseEnv: env,
    cwd,
    mapOut: (t) => sandbox.mapIn(t),
    ...(o.volatile ? { volatile: o.volatile } : {}),
    temp: { recordEffects: record.effects, recordTmp: record.roots.tmp, sandboxTmp: sandbox.roots.tmp, live: () => effects },
  });
  const io: PortIo = {
    spawn: replay.spawn,
    fs: createFileRoot(sandbox.dir, { cwd, onEffect: (e) => effects.push(e) }),
    now: () => record.clock,
    stdin: sandbox.mapIn(blobText(record.stdin)),
    env,
    cwd,
    fetch: throwingFetch,
    stdoutSurrogateEscape: pythonStdoutSurrogateEscape(record.flags, record.env, record.os),
    packageRoot: sandbox.mapPath(KIT_PACKAGE_ROOT),
  };
  let out: PortOutput;
  try {
    out = await (o.run ? o.run(main, record.argv.map((a) => sandbox.mapIn(a)), io) : main(record.argv.map((a) => sandbox.mapIn(a)), io));
  } catch (e) {
    out = { exit: 70, stdout: "", stderr: `port threw: ${(e as Error).message}\n` };
  }
  const observed = observedOfEffects(out, effects, replay.calls);
  const div = replay.finish();
  return { observed, ...(div ? { diverged: div } : {}), sandbox };
}

function observedOfEffects(out: PortOutput, effects: Effect[], children: ChildCall[]): Observed {
  const { writes, ops, unknown } = finalState(effects);
  return { exit: out.exit, stdout: out.stdout, stderr: out.stderr, ...rawFields(out.rawStdout, undefined), writes, ...(unknown.size > 0 ? { unknownWrites: unknown } : {}), ops, effects, children };
}


/** The temp redirects of tests/_isolation.py, pointed into a sandbox. */
export function sandboxEnv(roots: RecordRoots): Record<string, string> {
  return {
    FOREMAN_TEST_TMP_ROOT: roots.tmp,
    PI_FOREMAN_TEST_TMP: roots.tmp,
    PI_FOREMAN_TEST_AGENT_DIR: roots.agentDir,
    PI_CODING_AGENT_DIR: roots.agentDir,
    TMPDIR: roots.tmp,
    TEMP: roots.tmp,
    TMP: roots.tmp,
  };
}

/** The host's PATH (and, on Windows, SystemRoot) as env entries: a port or a replay needs a PATH that exists, and the record holds only its hash. */
export function hostPathEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (k.toUpperCase() === "PATH" || (process.platform === "win32" && k.toUpperCase() === "SYSTEMROOT"))) out[k] = v;
  }
  return out;
}

/** The variables Python's `expanduser` reads (HOME on POSIX; USERPROFILE, then HOMEDRIVE+HOMEPATH on Windows), all pointed at the sandbox home. */
export function homeEnv(home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, USERPROFILE: home };
  if (process.platform === "win32") {
    const root = path.parse(home).root;
    env.HOMEDRIVE = root.replace(/[\\/]+$/, "");
    env.HOMEPATH = home.slice(root.length - 1);
  }
  return env;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The recorder's file (scripts/parity_hook.py `build_record`) -> ParityRecord
// ---------------------------------------------------------------------------------------------------------------------------------

/** A translated record; `skip` names why it can not be replayed (`unreadable-input`, `partial-io`, `envelope`, `format`, `malformed`). */
export interface Hooked {
  record: ParityRecord;
  skip?: string;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const strOf = (v: unknown): string => (typeof v === "string" ? v : "");

/** Interpreter flags of the hook's `sys.flags` dict as a command line, in the order of PY_FLAGS (`-X utf8 -E -s`). */
export function flagsArgv(f: unknown): string[] {
  if (!isObj(f)) return [];
  const on = (k: string): boolean => (typeof f[k] === "number" ? (f[k] as number) > 0 : f[k] === true);
  const out: string[] = [];
  if (on("utf8_mode")) out.push("-X", "utf8");
  if (on("dev_mode")) out.push("-X", "dev");
  if (on("isolated")) out.push("-I");
  else {
    if (on("ignore_environment")) out.push("-E");
    if (on("no_user_site")) out.push("-s");
  }
  if (on("no_site")) out.push("-S");
  if (on("dont_write_bytecode")) out.push("-B");
  if (on("safe_path") && !on("isolated")) out.push("-P");
  if (on("optimize")) out.push("-O");
  if (on("quiet")) out.push("-q");
  return out;
}

/**
 * Translates the recorder's JSON (and its blob store) into the kit's record. The eleven mismatches of the two formats: (1) `clock` ISO text ->
 * ms; (2) `flags` dict -> argv flags; (3) null `repoTop` (-> the cwd), null streams -> empty forms and a null child `cwd` (inherited) -> the script's own cwd; (4) blob references -> inline
 * `Blob`; (5) a read with `hash`/`capped`/`hashOnly`/`error` is unknown content -> `skip: unreadable-input`; (6) `lists.path` -> `dir`;
 * (7) child `envDelta` -> `env`, null streams, a raw Popen without `exit`, `error`/`output` kept; (8) rename/move/copyfile `path`+`to` ->
 * `from`+`to`, plus `rmtree`; (9) env `PATH` is a hash: dropped; (10) `exit` null (an envelope record) -> `skip: envelope`; (11)
 * `flags2.partialIO` -> `skip: partial-io`.
 */
export function fromHookRecord(json: unknown, blobsDir: string): Hooked {
  const empty = (skip: string): Hooked => ({ record: emptyRecord(), skip });
  if (!isObj(json) || json.v !== 1) return empty("format");
  let skip: string | undefined;
  const note = (why: string): void => {
    skip ??= why;
  };
  const blob = (ref: unknown, required: boolean): Blob => {
    if (ref === null || ref === undefined) return "";
    if (!isObj(ref)) {
      note("malformed");
      return "";
    }
    if (typeof ref.blob === "string" && /^[0-9a-f]{8,128}$/.test(ref.blob) && ref.capped !== true) {
      try {
        return blobOfBytes(fs.readFileSync(path.join(blobsDir, ref.blob)));
      } catch {
        note("unreadable-input");
        return "";
      }
    }
    if (required || ref.capped !== undefined || ref.hash !== undefined) note("unreadable-input");
    return "";
  };
  try {
    const f2 = isObj(json.flags2) ? json.flags2 : {};
    if (f2.partialIO === true) note("partial-io");
    if (typeof json.exit !== "number") note("envelope");
    const rootsIn = isObj(json.roots) ? json.roots : {};
    const cwd = strOf(json.cwd);
    const roots: RecordRoots = {
      home: strOf(rootsIn.home),
      agentDir: strOf(rootsIn.agentDir),
      cwd: strOf(rootsIn.cwd) || cwd,
      repoTop: strOf(rootsIn.repoTop) || strOf(rootsIn.cwd) || cwd,
      tmp: strOf(rootsIn.tmp),
    };
    const clock = Date.parse(strOf(json.clock));
    if (!Number.isFinite(clock)) note("malformed");
    const env: Record<string, string> = {};
    if (isObj(json.env)) for (const [k, v] of Object.entries(json.env)) if (typeof v === "string" && !(k.toUpperCase() === "PATH" && v.startsWith("sha256:"))) env[k] = v;
    const reads: ParityRecord["reads"] = [];
    for (const r of Array.isArray(json.reads) ? json.reads : []) {
      if (!isObj(r) || typeof r.path !== "string") {
        note("malformed");
        continue;
      }
      if (r.absent === true) reads.push({ path: r.path, absent: true });
      else if (r.blob !== undefined && r.capped !== true && r.hashOnly !== true) reads.push({ path: r.path, blob: blob(r, true) });
      else note("unreadable-input");
    }
    const lists: ParityRecord["lists"] = [];
    for (const l of Array.isArray(json.lists) ? json.lists : []) {
      if (!isObj(l) || typeof l.path !== "string" || !Array.isArray(l.names) || l.capped === true) {
        note("unreadable-input");
        continue;
      }
      lists.push({ dir: l.path, names: l.names.filter((n): n is string => typeof n === "string") });
    }
    const children: RecordedChild[] = [];
    for (const c of Array.isArray(json.children) ? json.children : []) {
      if (!isObj(c) || !Array.isArray(c.argv)) {
        note("malformed");
        continue;
      }
      const raw = c.output === "none";
      children.push({
        argv: c.argv.map(String),
        cwd: strOf(c.cwd) || cwd, // null: the child inherits the script's own working directory
        stdin: blob(c.stdin, false),
        env: isObj(c.envDelta) ? Object.fromEntries(Object.entries(c.envDelta).filter((kv): kv is [string, string] => typeof kv[1] === "string")) : {},
        exit: typeof c.exit === "number" ? c.exit : null,
        stdout: raw ? "" : blob(c.stdout, false),
        stderr: raw ? "" : blob(c.stderr, false),
        ...(raw ? { output: "none" as const } : {}),
        ...(typeof c.error === "string" && c.error !== "" ? { error: c.error } : {}),
      });
    }
    const effects: Effect[] = [];
    for (const e of Array.isArray(json.effects) ? json.effects : []) {
      if (!isObj(e) || typeof e.op !== "string") {
        note("malformed");
        continue;
      }
      const p = strOf(e.path);
      const to = strOf(e.to);
      switch (e.op) {
        case "write":
          if (e.absent === true) effects.push({ op: "write", path: p, blob: "", unknown: true });
          else if (e.blob !== undefined && e.capped !== true) effects.push({ op: "write", path: p, blob: blob(e, true) });
          else note("unreadable-input");
          break;
        case "remove":
        case "rmdir":
        case "mkdir":
        case "rmtree":
          effects.push({ op: e.op, path: p });
          break;
        case "rename":
        case "move":
        case "copyfile":
          if (!p || !to) note("malformed");
          else effects.push({ op: e.op, from: p, to });
          break;
        default:
          note("malformed");
      }
    }
    const stdout = blob(json.stdout, false);
    const stderr = blob(json.stderr, false);
    const record: ParityRecord = {
      v: 1,
      module: strOf(json.module),
      scriptHash: strOf(json.scriptHash),
      entry: strOf(json.entry),
      flags: flagsArgv(json.flags),
      ...(typeof json.python === "string" ? { python: json.python } : {}),
      ...(typeof json.os === "string" ? { os: json.os } : {}),
      argv: Array.isArray(json.argv) ? json.argv.map(String) : [],
      stdin: blob(json.stdin, false),
      env,
      cwd,
      roots,
      clock,
      reads,
      lists,
      children,
      effects,
      exit: typeof json.exit === "number" ? json.exit : 0,
      stdout,
      stderr,
      ...(typeof json.ms === "number" ? { ms: json.ms } : {}),
      flags2: {
        ...(f2.masked === true ? { masked: true } : {}),
        ...(f2.capped === true ? { capped: true } : {}),
        ...(f2.interactive === true ? { interactive: true } : {}),
        ...(f2.detached === true ? { detached: true } : {}),
        ...(f2.network === true ? { network: true } : {}),
        ...(f2.partialIO === true ? { partialIO: true } : {}),
      },
    };
    return { record, ...(skip ? { skip } : {}) };
  } catch {
    return empty("malformed");
  }
}

export function emptyRecord(): ParityRecord {
  const roots: RecordRoots = { home: "", agentDir: "", cwd: "", repoTop: "", tmp: "" };
  return { v: 1, module: "", scriptHash: "", entry: "", flags: [], argv: [], stdin: "", env: {}, cwd: "", roots, clock: 0, reads: [], lists: [], children: [], effects: [], exit: 0, stdout: "", stderr: "", flags2: {} };
}
