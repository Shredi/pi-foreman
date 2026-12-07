// The guarded read of a served file (show.ts rules), shared by the page server and the share server; pageserver.ts re-exports both functions.
import * as fs from "node:fs";
import * as path from "node:path";
import { sameFileId } from "./fileid.ts";

export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export type RootKind = "dir" | "file";

const win = process.platform === "win32";
const realOf = (p: string): string => fs.realpathSync.native(p);
const samePath = (a: string, b: string): boolean => (win ? a.toLowerCase() === b.toLowerCase() : a === b);

/** The opened handle is the lstat'ed file: exact dev/ino, an unknown id does not match. */
export function openedMatches(lst: fs.BigIntStats, st: fs.BigIntStats): boolean {
  return sameFileId(st, lst);
}

/** Opens `target` under the guarded-read rules of show.ts: no symlink in the last component, real path inside the root, one hard link, regular file, dev/ino of the opened handle equal to the lstat. */
export function readGuarded(rootReal: string, kind: RootKind, target: string): Buffer | null {
  let fd = -1;
  try {
    const lst = fs.lstatSync(target, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const real = realOf(target);
    if (kind === "file" ? !samePath(real, rootReal) : !(win ? real.toLowerCase() : real).startsWith((win ? rootReal.toLowerCase() : rootReal) + path.sep)) return null;
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.size > BigInt(MAX_FILE_BYTES)) return null;
    if (!openedMatches(lst, st)) return null;
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return off === buf.length ? buf : null;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // closed
      }
    }
  }
}
