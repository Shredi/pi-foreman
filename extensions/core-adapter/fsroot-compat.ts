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
// after 40 links); on win32 the path is only made absolute and normalised (junctions, 8.3 names and case are not resolved).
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

export function realpath(fs: CompatRoot, p: string): string {
  if (fs.realpath) return fs.realpath(p);
  const abs = fs.resolve(p);
  if (process.platform === "win32") return path.win32.normalize(abs); // no readlink walk for Windows paths: lexical (junctions, 8.3 names and case are not resolved)
  // The root of the file root is already a real path: the walk starts there when `p` lies below it (the components above it are never asked), else at "/".
  const raw = p.startsWith("/") ? p : `${fs.resolve(".")}/${p}`;
  const base = fs.root;
  const below = raw === base || raw.startsWith(base.endsWith("/") ? base : `${base}/`);
  let cur = below ? base : "/";
  const todo = (below ? raw.slice(base.length) : raw).split("/").filter((x) => x !== "" && x !== ".").reverse();
  let links = 0;
  while (todo.length > 0) {
    const name = todo.pop()!;
    if (name === "..") {
      cur = path.posix.dirname(cur);
      continue;
    }
    const next = cur === "/" ? `/${name}` : `${cur}/${name}`;
    const target = fs.readlink ? fs.readlink(next) : null;
    if (target === null) {
      cur = next;
      continue;
    }
    if (target.includes("\uFFFD")) throw new Error(`file access outside the sandbox: ${p} (link target is not valid UTF-8)`);
    if (++links > 40) return path.posix.join(next, ...todo.reverse());
    if (target.startsWith("/")) cur = "/";
    todo.push(...target.split("/").filter((x) => x !== "" && x !== ".").reverse());
  }
  return cur;
}
