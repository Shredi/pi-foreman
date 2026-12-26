import * as fs from "node:fs";
import * as path from "node:path";

/** Append to a plain result file in a plain handoff directory; ancestors of that directory may be aliases. */
export function appendRemoteResult(result: string, text: string): void {
  const dir = path.dirname(result);
  const beforeDir = fs.lstatSync(dir, { bigint: true });
  if (beforeDir.isSymbolicLink()) throw new Error("the handoff directory is linked");
  if (!beforeDir.isDirectory()) throw new Error("the handoff path is not a directory");
  const realDir = fs.realpathSync.native(dir);
  const file = path.join(realDir, "result.md");
  const sameEntry = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino;
  const unchangedDir = () => [dir, realDir].every((p) => {
    const st = fs.lstatSync(p, { bigint: true });
    return st.isDirectory() && sameEntry(st, beforeDir);
  });
  const plainFile = (st: fs.BigIntStats) => st.isFile() && st.nlink === 1n;
  if (!unchangedDir()) throw new Error("the handoff directory changed before the append");
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (before && !plainFile(before)) throw new Error("the handoff result is not a plain file");
  const { O_WRONLY, O_CREAT, O_EXCL, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_WRONLY | O_APPEND | (before ? 0 : O_CREAT | O_EXCL) | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const named = fs.lstatSync(file, { bigint: true });
    if (!unchangedDir() || !plainFile(opened) || !plainFile(named) || !sameEntry(opened, named) || (before && !sameEntry(before, opened))) {
      throw new Error("the handoff result changed before the append");
    }
    fs.writeFileSync(fd, text, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
