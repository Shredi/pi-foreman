// The file metadata the two ledger guards need and the kit's FileRoot does not offer (step 06 of the ts move): modification time, touch, read access and the
// symlink-resolving path. Each call resolves its path through `root.resolve(p)` first, so the sandbox of the file root still applies, and then asks node:fs.
// This is the one file of the two guard ports that imports node:fs; the io-only test exempts it by name.
// Temporary migration code: the kit gets FileRoot.mtime/utime/realpath/isFile (parent decision), and this file is then deleted.
import * as fs from "node:fs";
import * as path from "node:path";
import type { FileRoot } from "./paritykit.ts";

/** `os.path.getmtime` in seconds, as CPython computes the float (whole seconds plus nanoseconds times 1e-9); null where Python raises OSError (or the path is outside the root). */
// switch to FileRoot.mtime/utime once the kit has them (parent decision pending)
export function mtime(root: FileRoot, p: string): number | null {
  try {
    const st = fs.statSync(root.resolve(p), { bigint: true });
    return Number(st.mtimeNs / 1_000_000_000n) + Number(st.mtimeNs % 1_000_000_000n) * 1e-9;
  } catch {
    return null;
  }
}

/** `os.utime(p, None)`: the modification and access time become now. Throws where Python raises OSError. */
// switch to FileRoot.mtime/utime once the kit has them (parent decision pending)
export function utime(root: FileRoot, p: string): void {
  const now = new Date();
  fs.utimesSync(root.resolve(p), now, now);
}

/** `os.access(p, os.R_OK)`; false for a path outside the root. */
// switch to FileRoot.readable once the kit has it (parent decision pending)
export function readable(root: FileRoot, p: string): boolean {
  try {
    fs.accessSync(root.resolve(p), fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** `os.path.isfile` (follows links); false for anything else and for a path outside the root. */
// switch to FileRoot.isFile after step 05 merges
export function isFile(root: FileRoot, p: string): boolean {
  try {
    return fs.statSync(root.resolve(p)).isFile();
  } catch {
    return false;
  }
}

/** `open(p, "a+")` then close: creates a missing file; throws where Python raises OSError (read-only file, directory, missing parent, outside the root). */
export function openAppendPlus(root: FileRoot, p: string): void {
  fs.closeSync(fs.openSync(root.resolve(p), "a+"));
}

/** `open(p, "a")` + `write(bytes)`: a real append (O_APPEND), so two writers at once do not lose a line. Throws where Python raises OSError. */
export function appendBytes(root: FileRoot, p: string, bytes: Uint8Array): void {
  fs.appendFileSync(root.resolve(p), bytes);
}

/** `os.path.exists` (follows links); false for a missing path and for one outside the root. */
export function exists(root: FileRoot, p: string): boolean {
  try {
    return root.exists(p);
  } catch {
    return false;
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
  if (path.sep !== "/") return realpathOfExisting(abs);
  return posixRealpath(path.isAbsolute(p) ? p : path.posix.join(root.resolve("."), p));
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
    let isLink = false;
    try {
      isLink = fs.lstatSync(newpath).isSymbolicLink();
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
    const [r, ok] = joinRealpath(cur, fs.readlinkSync(newpath), seen);
    cur = r;
    if (!ok) return [pyJoin(cur, rest), false];
    seen.set(newpath, cur);
  }
  return [cur, true];
}
