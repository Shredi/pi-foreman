// The file metadata the two ledger guards need and the kit's FileRoot does not offer (step 06 of the ts move): modification time, touch, read access and the
// symlink-resolving path. Each call resolves its path through `root.resolve(p)` first, so the sandbox of the file root still applies, and then asks node:fs.
// This is the one file of the two guard ports that imports node:fs; the io-only test exempts it by name.
// Temporary migration code: the kit gets FileRoot.mtime/utime/realpath/isFile (parent decision), and this file is then deleted.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FileRoot } from "./paritykit.ts";

// The resolution works on BYTES, like the kernel and like Python: a path is held as a "latin1" string (one char per byte; only the ASCII bytes "/", "." and NUL have a
// meaning), links are read as Buffers and every fs call gets the Buffer, so a link target that is not valid UTF-8 is followed as the kernel follows it.
// A path TEXT may carry Python's surrogateescape: a lone U+DC80..U+DCFF stands for the raw byte 0x80..0xFF (what `os.fsdecode` gives for a name that is not UTF-8).
const bytesOf = (s: string): string => {
  let out = "";
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xdc80 || c > 0xdcff) continue;
    const prev = i > 0 ? s.charCodeAt(i - 1) : 0;
    if (prev >= 0xd800 && prev <= 0xdbff) continue; // the low half of a real pair
    out += Buffer.from(s.slice(from, i), "utf8").toString("latin1") + String.fromCharCode(c - 0xdc00);
    from = i + 1;
  }
  return out + Buffer.from(s.slice(from), "utf8").toString("latin1");
};
const toBuf = (s: string): Buffer => Buffer.from(s, "latin1");

/** The bytes as path text, like `os.fsdecode`: valid UTF-8 is decoded, each other byte becomes the lone surrogate U+DC00 + byte (surrogateescape). */
function textOfBytes(b: Buffer): string {
  const dec = new TextDecoder("utf-8", { fatal: true });
  let out = "";
  let i = 0;
  while (i < b.length) {
    const c = b[i]!;
    const n = c < 0x80 ? 1 : c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
    let ok = false;
    if (n > 0 && i + n <= b.length) {
      try {
        out += dec.decode(b.subarray(i, i + n));
        i += n;
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      out += String.fromCharCode(0xdc00 + c);
      i += 1;
    }
  }
  return out;
}

const insideRoot = (base: string, p: string): boolean => p === base || p.startsWith(base.endsWith("/") ? base : `${base}/`);

/**
 * The path as the kernel must see it: the sandbox check first (the real resolution must stay inside the root, like `root.resolve`), then the RAW text as written, so the
 * kernel decides as in Python: `a/missing/../b` fails, a link target with `..`, a trailing `/` or a chain of more than 40 links fails with ENOENT, ENOTDIR or ELOOP.
 * Known gap: check and open are two steps (a link swapped between them is followed); step 05's kit closes it.
 * Windows: the lexical check is `root.resolve`, then the kernel gets the absolute raw text (a trailing separator or `.` part kept; `path.win32.resolve` would drop it).
 */
function actual(root: FileRoot, p: string): string | Buffer {
  root.resolve(p);
  if (path.sep !== "/") return path.isAbsolute(p) ? p : `${root.resolve(".")}${path.sep}${p}`;
  const raw = path.isAbsolute(p) ? p : `${root.resolve(".")}/${p}`;
  if (!insideRoot(bytesOf(root.root), posixRealpath(bytesOf(raw)))) throw new Error(`file access outside the sandbox: ${p}`);
  return toBuf(bytesOf(raw));
}

/** `os.path.getmtime` in seconds, as CPython computes the float (whole seconds plus nanoseconds times 1e-9); null where Python raises OSError (or the path is outside the root). */
// switch to FileRoot.mtime/utime once the kit has them (parent decision pending)
export function mtime(root: FileRoot, p: string): number | null {
  try {
    const st = fs.statSync(actual(root, p), { bigint: true });
    return Number(st.mtimeNs / 1_000_000_000n) + Number(st.mtimeNs % 1_000_000_000n) * 1e-9;
  } catch {
    return null;
  }
}

/** `os.utime(p, None)`: the modification and access time become `nowSeconds` (the io clock). Throws where Python raises OSError. */
// switch to FileRoot.mtime/utime once the kit has them (parent decision pending)
export function utime(root: FileRoot, p: string, nowSeconds: number): void {
  fs.utimesSync(actual(root, p), nowSeconds, nowSeconds);
}

/** `os.access(p, os.R_OK)`; false for a path outside the root. */
// switch to FileRoot.readable once the kit has it (parent decision pending)
export function readable(root: FileRoot, p: string): boolean {
  try {
    fs.accessSync(actual(root, p), fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** `os.path.isfile` (follows links); false for anything else and for a path outside the root. */
// switch to FileRoot.isFile after step 05 merges
export function isFile(root: FileRoot, p: string): boolean {
  try {
    return fs.statSync(actual(root, p)).isFile();
  } catch {
    return false;
  }
}

/** `open(p, "a+")` then close: creates a missing file; throws where Python raises OSError (read-only file, directory, missing parent, outside the root). */
export function openAppendPlus(root: FileRoot, p: string): void {
  const fd = fs.openSync(actual(root, p), "a+");
  try {
    // Node on Windows opens a directory without error; Python's open() raises PermissionError there (POSIX raises EISDIR in openSync itself)
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("EISDIR: illegal operation on a directory, open"), { code: "EISDIR" });
  } finally {
    fs.closeSync(fd);
  }
}

/** `open(p, "a")` + `write(bytes)`: a real append (O_APPEND), so two writers at once do not lose a line. Throws where Python raises OSError. */
export function appendBytes(root: FileRoot, p: string, bytes: Uint8Array): void {
  fs.appendFileSync(actual(root, p), bytes);
}

/** `os.makedirs(p, exist_ok=True)`: the path as written, so `a/b/../c` creates `a/b` and `a/c`; throws where Python raises OSError (a part is a file, outside the root). */
export function makedirs(root: FileRoot, p: string): void {
  fs.mkdirSync(actual(root, p), { recursive: true });
}

/** `os.path.exists` (follows links); false for a missing path and for one outside the root. */
export function exists(root: FileRoot, p: string): boolean {
  try {
    return fs.existsSync(actual(root, p));
  } catch {
    return false;
  }
}

/** `open(p, "rb").read()`; throws where Python raises. */
export function readBytes(root: FileRoot, p: string): Buffer {
  return fs.readFileSync(actual(root, p));
}

/** The home directory of the passwd entry of the current user (`pwd.getpwuid(os.getuid()).pw_dir`); null where there is none. POSIX only. */
// temporary like the rest of this file: the kit gets an expanduser helper after step 05
export function passwdHome(): string | null {
  try {
    return os.userInfo().homedir;
  } catch {
    return null;
  }
}

/**
 * `os.path.realpath(p)` (non-strict): symlinks resolved component by component like `posixpath._joinrealpath`, `..` after a link going up from the link's target, a
 * missing tail kept as written, a link loop left as it is; the result is absolute. Throws when `p` lies outside the root (the sandbox check).
 * Windows: the existing prefix by `realpath.native`, the rest as written (ntpath differs in detail).
 */
// switch to FileRoot.realpath after step 05 merges
export function realpath(root: FileRoot, p: string): string {
  const abs = root.resolve(p);
  if (path.sep !== "/") {
    // Python 3.13 ntpath.realpath does not raise on an embedded NUL (it returns the normpath); the ValueError comes later from os.listdir in active_ledger_in, which `except OSError` does not catch, so the guard fails open. Throwing here gives the same outcome; the POSIX walk below raises too
    if (p.includes("\0")) throw new Error("ValueError: embedded null byte");
    return realpathOfExisting(abs);
  }
  actual(root, p);
  return textOfBytes(toBuf(posixRealpath(bytesOf(path.isAbsolute(p) ? p : `${root.resolve(".")}/${p}`))));
}

/** `os.listdir(p)`: the names as path text (surrogateescape for a name that is not UTF-8); throws where Python raises OSError. */
export function readdir(root: FileRoot, p: string): string[] {
  return fs.readdirSync(actual(root, p), { encoding: "buffer" }).map(textOfBytes);
}

function realpathOfExisting(p: string): string {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function posixRealpath(filename: string): string {
  const seen = new Map<string, string | null>();
  const [res] = joinRealpath("", filename, seen);
  return posixAbspath(res);
}

function posixAbspath(p: string): string {
  const joined = p.startsWith("/") ? p : `/${p}`;
  return joined.startsWith("//") && !joined.startsWith("///") ? `/${path.posix.normalize(joined)}` : path.posix.normalize(joined);
}

const pyJoin = (a: string, b: string): string => (b.startsWith("/") || a === "" ? b : a.endsWith("/") ? a + b : `${a}/${b}`);

function pySplit(p: string): [string, string] {
  const i = p.lastIndexOf("/") + 1;
  let head = p.slice(0, i);
  const tail = p.slice(i);
  if (head && head !== "/".repeat(head.length)) head = head.replace(/\/+$/, "");
  return [head, tail];
}

function joinRealpath(start: string, rest0: string, seen: Map<string, string | null>): [string, boolean] {
  let cur = start;
  let rest = rest0;
  if (rest.startsWith("/")) {
    rest = rest.slice(1);
    cur = "/";
  }
  while (rest) {
    const at = rest.indexOf("/");
    const name = at < 0 ? rest : rest.slice(0, at);
    rest = at < 0 ? "" : rest.slice(at + 1);
    if (!name || name === ".") continue;
    if (name === "..") {
      if (cur) {
        const [head, tail] = pySplit(cur);
        cur = head;
        if (tail === "..") cur = pyJoin(pyJoin(cur, ".."), "..");
      } else cur = "..";
      continue;
    }
    const newpath = pyJoin(cur, name);
    if (newpath.includes("\0")) throw new Error("ValueError: embedded null byte");
    let isLink = false;
    try {
      isLink = fs.lstatSync(toBuf(newpath)).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (!isLink) {
      cur = newpath;
      continue;
    }
    if (seen.has(newpath)) {
      const done = seen.get(newpath);
      if (done !== null && done !== undefined) {
        cur = done;
        continue;
      }
      return [pyJoin(newpath, rest), false];
    }
    seen.set(newpath, null);
    const [r, ok] = joinRealpath(cur, fs.readlinkSync(toBuf(newpath), { encoding: "buffer" }).toString("latin1"), seen);
    cur = r;
    if (!ok) return [pyJoin(cur, rest), false];
    seen.set(newpath, cur);
  }
  return [cur, true];
}
