// Helpers for the file checks a Python-faithful port needs. Step 05's FileRoot (paritykit.ts) carries `realpath` and `isFile`: each helper uses the member of the
// root when it has one. What step 05 lacks stays local: `isDir`, `lexists` and `readlink` (optional members added by step 08), and the fallbacks for a root
// without the member, which only the test doubles are (a Windows-shaped root on a POSIX host, a bare root); the real roots always take the member. Temporary migration code.
//
// Exports (all take the root first):
//   realpath(fs, p)   `os.path.realpath(p)` (non-strict): symlinks of the existing prefix resolved, a missing rest kept, `..` applied to the resolved path
//   isFile(fs, p)     `os.path.isfile(p)`: false for a missing path, a directory, or any error
//   isDir(fs, p)      `os.path.isdir(p)`
//   lexists(fs, p)    `os.path.lexists(p)`; the fallback (no member) is `exists`, which misses a broken symlink
// The members of fsroot-ops.ts (entries themselves, never the target of a link) have a wrapper of the same name: without the member it uses the older one with
// the same meaning (`lexists`, `rename`, `remove`, `rmdir`, `mkdir`), unless identities must be checked; without a fitting member it refuses.
// A path outside the root throws (the kit's rule), also in the fallbacks: they all go through `fs.resolve(p)` first.
//
// The realpath fallback walks the path with `FileRoot.readlink` (no node:fs import any more): the walk starts at the root of the file root (a real path), so a
// link whose target leaves the root throws at the first component outside. Not matched: a symlink loop (Python gives up at the first link it meets again; here
// after 40 links). A Windows-shaped root (drive letter or backslash) walks with `\\` and drive roots through the same `readlink` (symlinks and junctions the root reports; 8.3 names and case are not resolved).
// A link target that is not valid UTF-8 throws, like a path outside the root (step 05's FileRoot.realpath does the same). The readlink member decodes the
// bytes as UTF-8, so a bad byte arrives as U+FFFD: a target holding U+FFFD is refused, which also refuses a target that really holds that character.
import type { CopyIds, EntryOps, EntryStat, ExpectedIds } from "./fsroot-ops.ts";
import type { FileRoot } from "./paritykit.ts";
import { ntpath } from "./pynorm.ts";
import { rawPath as path } from "./rawpath.ts";

/** A FileRoot whose step 05 members (`realpath`, `isFile`) may be missing (a test double). */
export type CompatRoot = Omit<FileRoot, "realpath" | "isFile"> & { realpath?(p: string): string; isFile?(p: string): boolean };

export function isDir(fs: CompatRoot, p: string): boolean {
  if (fs.isDir) return fs.isDir(p);
  fs.resolve(p);
  try {
    if (!fs.exists(p)) return false;
    fs.readdir(p);
    return true;
  } catch {
    return false;
  }
}

export function isFile(fs: CompatRoot, p: string): boolean {
  if (fs.isFile) return fs.isFile(p);
  fs.resolve(p);
  try {
    return fs.exists(p) && !isDir(fs, p);
  } catch {
    return false;
  }
}

export function lexists(fs: CompatRoot, p: string): boolean {
  if (fs.lexists) return fs.lexists(p);
  return fs.exists(p);
}

export function statfs(fs: CompatRoot, p: string): { bavail: number; bsize: number } | null {
  if (fs.statfs) return fs.statfs(p);
  fs.resolve(p);
  return null;
}

export function mode(fs: CompatRoot, p: string): number | null {
  if (fs.mode) return fs.mode(p);
  fs.resolve(p);
  return null;
}

export function chmod(fs: CompatRoot, p: string, bits: number): void {
  if (fs.chmod) fs.chmod(p, bits);
  else fs.resolve(p);
}

export function isExecutable(fs: CompatRoot, p: string): boolean {
  if (fs.isExecutable) return fs.isExecutable(p);
  fs.resolve(p);
  return false;
}

export function symlink(fs: CompatRoot, target: string, p: string): void {
  if (fs.symlink) return fs.symlink(target, p);
  fs.resolve(p);
  throw new Error("file root cannot copy symlinks");
}

function refuse(fs: CompatRoot, p: string, what: string): never {
  fs.resolve(p);
  throw new Error(`file root cannot ${what}`);
}

export const entryExists = (fs: CompatRoot, p: string): boolean => (fs.entryExists ? fs.entryExists(p) : lexists(fs, p));
export const renameEntry = (fs: CompatRoot, from: string, to: string): void => (fs.renameEntry ? fs.renameEntry(from, to) : fs.rename(from, to));
export const unlink = (fs: CompatRoot, p: string, ids?: ExpectedIds): void =>
  (fs.unlink ? fs.unlink(p, ids) : ids ? refuse(fs, p, "unlink a checked entry") : fs.remove(p));
export const rmdirEntry = (fs: CompatRoot, p: string, plainParent?: boolean, ids?: ExpectedIds): void =>
  (fs.rmdirEntry ? fs.rmdirEntry(p, plainParent, ids) : plainParent || ids ? refuse(fs, p, "remove a directory through a checked parent") : fs.rmdir(p));
export const mkdirExclusive = (fs: CompatRoot, p: string, bits?: number, ids?: Pick<ExpectedIds, "parent">): void =>
  (fs.mkdirExclusive ? fs.mkdirExclusive(p, bits, ids) : ids ? refuse(fs, p, "make a directory through a checked parent") : fs.mkdir(p, { recursive: false }));
export const lstat = (fs: CompatRoot, p: string): EntryStat => (fs.lstat ? fs.lstat(p) : refuse(fs, p, "look at an entry"));
export const readPrefix = (fs: CompatRoot, p: string, maxBytes: number): Buffer => (fs.readPrefix ? fs.readPrefix(p, maxBytes) : refuse(fs, p, "read a bounded prefix"));
export const readChecked = (fs: CompatRoot, p: string, ids: ExpectedIds): Buffer => (fs.readChecked ? fs.readChecked(p, ids) : refuse(fs, p, "read a checked file"));
export const scandir = (fs: CompatRoot, p: string): ReturnType<EntryOps["scandir"]> => (fs.scandir ? fs.scandir(p) : refuse(fs, p, "list entries"));
export const scanNames = (fs: CompatRoot, p: string): ReturnType<EntryOps["scanNames"]> => (fs.scanNames ? fs.scanNames(p) : refuse(fs, p, "list entries"));
export const link = (fs: CompatRoot, from: string, to: string): void => (fs.link ? fs.link(from, to) : refuse(fs, to, "create a hard link"));
export const copyExclusive = (fs: CompatRoot, from: string, to: string, budget?: number, ids?: CopyIds): number =>
  (fs.copyExclusive ? fs.copyExclusive(from, to, budget, ids) : refuse(fs, to, "copy to a free name"));
export const copyStat = (fs: CompatRoot, from: string, to: string, ids?: ExpectedIds): void => (fs.copyStat ? fs.copyStat(from, to, ids) : refuse(fs, to, "copy mode and times"));
export const writeTempExclusive = (fs: CompatRoot, dir: string, prefix: string, suffix: string, data: string | Uint8Array): string =>
  (fs.writeTempExclusive ? fs.writeTempExclusive(dir, prefix, suffix, data) : refuse(fs, dir, "create a temp file"));
export async function rmtree(fs: CompatRoot, p: string, step?: () => void | Promise<void>, ids?: ExpectedIds): Promise<void> {
  return fs.rmtree ? fs.rmtree(p, step, ids) : refuse(fs, p, "remove a folder tree");
}

/** True for a Windows-shaped file root (a drive letter or a leading backslash): the walk then uses `\`, drive roots and case-insensitive spelling. */
const isWinRoot = (root: string): boolean => /^[A-Za-z]:|^\\/.test(root);

export function realpathRaw(fs: CompatRoot, p: string): string {
  return fs.realpathRaw ? fs.realpathRaw(p) : realpath(fs, p);
}

export function realpath(fs: CompatRoot, p: string): string {
  if (fs.realpath) return fs.realpath(p);
  fs.resolve(p); // a path outside the root throws here, as every member does
  const win = isWinRoot(fs.root);
  const m = win ? path.win32 : path.posix;
  const sep = m.sep;
  const fold = (x: string): string => (win ? x.toLowerCase() : x);
  const names = (x: string): string[] => x.split(win ? /[\\/]+/ : /\/+/).filter((n) => n !== "" && n !== ".");
  const cwd = fs.resolve(".");
  // `p` made absolute without touching its `..` (they apply to the resolved path below): a drive path, a UNC path or `/` stays; on Windows a rooted path
  // without a drive takes the drive of the cwd; else the path starts at the cwd.
  let raw: string;
  if (!win) raw = p.startsWith("/") ? p : `${cwd}/${p}`;
  else if (/^[A-Za-z]:[\\/]|^[\\/]{2}/.test(p)) raw = p;
  else if (/^[\\/]/.test(p)) raw = m.parse(cwd).root.slice(0, 2) + p;
  else raw = `${cwd}\\${p}`;
  // CPython's `ntpath.realpath` runs `normpath` first: a `..` folds into the text before any link is followed (and Windows itself opens `a\..\x` that way)
  if (win) raw = ntpath.normpath(raw);
  // The root of the file root is already a real path: the walk starts there when `p` lies below it (the components above it are never asked), else at the
  // root of the path (`/`, `C:\`).
  const base = fs.root;
  const below = fold(raw) === fold(base) || fold(raw).startsWith(fold(base.endsWith(sep) ? base : base + sep));
  const top = m.parse(raw).root;
  let cur = below ? base : top.endsWith(sep) ? top : top + sep;
  const todo = names(raw.slice(below ? base.length : top.length)).reverse();
  let links = 0;
  while (todo.length > 0) {
    const name = todo.pop()!;
    if (name === "..") {
      cur = m.dirname(cur);
      continue;
    }
    const next = cur.endsWith(sep) ? `${cur}${name}` : `${cur}${sep}${name}`;
    const target = fs.readlink ? fs.readlink(next) : null;
    if (target === null) {
      cur = next;
      continue;
    }
    if (target.includes("\uFFFD")) throw new Error(`file access outside the sandbox: ${p} (link target is not valid UTF-8)`);
    if (++links > 40) return m.join(next, ...todo.reverse());
    // a Windows link target may carry the `\\?\` (or `\??\`) prefix: the plain drive path is meant
    const plain = win ? target.replace(/^\\\\[?]\\(?=[A-Za-z]:)|^\\[?][?]\\(?=[A-Za-z]:)/, "") : target;
    if (win ? m.isAbsolute(plain) : plain.startsWith("/")) {
      const root = m.parse(plain).root;
      cur = win && /^[\\/]$/.test(root) ? m.parse(cur).root.slice(0, 2) + sep : root; // `\x` keeps the drive of the link
      todo.push(...names(plain.slice(root.length)).reverse());
    } else todo.push(...names(plain).reverse());
  }
  return cur;
}
