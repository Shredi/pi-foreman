// Stopgap for file checks a Python-faithful port needs and FileRoot (paritykit.ts) may not carry yet: `realpath` and `isFile` (step 05 adds them to FileRoot),
// `isDir` and `lexists` (optional members of FileRoot since step 08). Each helper uses the member of the root when it has one, else a local fallback built
// on `resolve`, `exists` and `readdir`. When step 05 has merged, a port switches to the members and this file goes away. Temporary migration code.
//
// Exports (all take the root first):
//   realpath(fs, p)   `os.path.realpath(p)` (non-strict): symlinks of the existing prefix resolved, a missing rest kept, `..` applied to the resolved path
//   isFile(fs, p)     `os.path.isfile(p)`: false for a missing path, a directory, or any error
//   isDir(fs, p)      `os.path.isdir(p)`
//   lexists(fs, p)    `os.path.lexists(p)`; the fallback (no member) is `exists`, which misses a broken symlink
// A path outside the root throws (the kit's rule), also in the fallbacks: they all go through `fs.resolve(p)` first.
//
// The realpath fallback walks the path with `FileRoot.readlink` (no node:fs import any more): the walk starts at the root of the file root (a real path), so a
// link whose target leaves the root throws at the first component outside. Not matched: a symlink loop (Python gives up at the first link it meets again; here
// after 40 links). A Windows-shaped root (drive letter or backslash) walks with `\\` and drive roots through the same `readlink` (symlinks and junctions the root reports; 8.3 names and case are not resolved).
// A link target that is not valid UTF-8 throws, like a path outside the root (step 05's FileRoot.realpath does the same). The readlink member decodes the
// bytes as UTF-8, so a bad byte arrives as U+FFFD: a target holding U+FFFD is refused, which also refuses a target that really holds that character.
import * as path from "node:path";
import type { FileRoot } from "./paritykit.ts";

/** A FileRoot that may carry step 05's members. */
export type CompatRoot = FileRoot & { realpath?(p: string): string; isFile?(p: string): boolean };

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

/** True for a Windows-shaped file root (a drive letter or a leading backslash): the walk then uses `\`, drive roots and case-insensitive spelling. */
const isWinRoot = (root: string): boolean => /^[A-Za-z]:|^\\/.test(root);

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
