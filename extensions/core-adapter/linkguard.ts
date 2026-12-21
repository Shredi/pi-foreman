// A session's own checkout never keeps a `node_modules` that is a link into the harness's own packages (the package root, the Pi install roots). An `npm ci`
// or `npm install` in such a checkout follows the link and empties the harness's packages (seen 2 Dec 2026: every helper launch failed for two minutes).
// This guard is a filesystem-state check, not a command rule: the gate has no cwd for a subshell `cd` with a loop variable, so a rule on the command misses it.
// It replaces the link by a real directory that holds one link per package; npm then unlinks those small links and leaves the root intact.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

export type Defused = { replaced: string; target: string } | { error: string; notice?: string };

const isWin = (): boolean => process.platform === "win32";
const real = (p: string): string | null => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
const inside = (root: string, target: string): boolean => {
  const norm = (p: string): string => (isWin() ? p.toLowerCase() : p);
  const rel = path.relative(norm(root), norm(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Is `<dir>/node_modules` a symlink or junction (cheap: one lstat)? */
export function nodeModulesIsLink(dir: string): boolean {
  try {
    return fs.lstatSync(path.join(dir, "node_modules")).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Remove a temp tree this module built: its links and real dirs only, never through a link. */
function removeOwn(dir: string): void {
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && !e.isSymbolicLink()) removeOwn(p);
      else fs.unlinkSync(p);
    }
    fs.rmdirSync(dir);
  } catch {
    // best effort: the temp dir is ours and holds nothing else
  }
}

const linkDir = (target: string, at: string): void => fs.symlinkSync(target, at, isWin() ? "junction" : "dir");
const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** One real dir at `to` holding the npm install record and links to the package directories in `from` (an `@scope` dir becomes a real dir of links). */
function mirror(from: string, to: string): void {
  fs.mkdirSync(to);
  for (const name of fs.readdirSync(from)) {
    const src = path.join(from, name);
    if (name === ".package-lock.json") {
      const dst = path.join(to, name);
      try {
        const st = fs.statSync(src);
        if (st.isFile()) {
          fs.copyFileSync(src, dst);
          fs.utimesSync(dst, st.atimeMs / 1000, st.mtimeMs / 1000); // keep an old install stale for setup's npmCiReason
        }
      } catch {
        // The record is optional. Don't publish a partial copy or one with a fresh timestamp.
        try {
          fs.unlinkSync(dst);
        } catch {
          // Best effort: the copy may never have been created.
        }
      }
      continue;
    }
    if (name.startsWith(".")) continue; // other dotfiles stay out; `.bin` is handled by the caller
    if (!isDir(src)) continue;
    if (name.startsWith("@")) {
      fs.mkdirSync(path.join(to, name));
      for (const sub of fs.readdirSync(src)) if (isDir(path.join(src, sub))) linkDir(path.join(src, sub), path.join(to, name, sub));
    } else linkDir(src, path.join(to, name));
  }
}

/** `.bin` as a real dir with one entry per command: a symlink on POSIX, a copy on Windows (the shims resolve `..\<pkg>` against `.bin`, which holds the per-package links). */
function mirrorBin(from: string, to: string): void {
  fs.mkdirSync(to);
  for (const name of fs.readdirSync(from)) {
    const src = path.join(from, name);
    if (isWin()) fs.copyFileSync(src, path.join(to, name));
    else fs.symlinkSync(src, path.join(to, name));
  }
}

/**
 * If `<dir>/node_modules` is a link whose real path lies under one of `held` (the package root, the Pi install roots), replace it with a real directory of
 * per-package links and return what was replaced. Null when there is nothing to do (no link, a link elsewhere, `dir` is itself a held root, or another process
 * finished first); `{ error }` when the replacement failed (the own temp dir is removed). Never throws, never deletes through a link.
 *
 * Order, safe with two processes on one checkout: build `node_modules.foreman-<pid>-<rand>`, look at the link again, unlink it (never recursive), rename the temp
 * dir to `node_modules`. An error only counts as a concurrent replacement if `node_modules` is now a real directory.
 */
export function defuseLinkedNodeModules(dir: string, held: readonly string[]): Defused | null {
  const nm = path.join(dir, "node_modules");
  try {
    if (!fs.lstatSync(nm).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const target = real(nm);
  const realDir = real(dir);
  if (target === null || realDir === null) return null;
  const roots = held.flatMap((h) => [h, real(h)]).filter((h): h is string => !!h);
  if (roots.some((r) => r === realDir)) return null; // a held root's own checkout keeps its modules
  if (!roots.some((r) => inside(r, target))) return null;
  const tmp = path.join(dir, `node_modules.foreman-${process.pid}-${randomBytes(4).toString("hex")}`);
  let saved: string | null = null; // the link's own value, kept once it is unlinked so a failed rename can put it back
  try {
    mirror(target, tmp);
    if (isDir(path.join(target, ".bin"))) mirrorBin(path.join(target, ".bin"), path.join(tmp, ".bin"));
    if (!fs.lstatSync(nm).isSymbolicLink()) throw new Error("not a link");
    const value = fs.readlinkSync(nm);
    fs.unlinkSync(nm);
    saved = value;
    fs.renameSync(tmp, nm);
    return { replaced: nm, target };
  } catch (e) {
    try {
      if (fs.lstatSync(nm).isDirectory()) {
        removeOwn(tmp);
        return null;
      }
    } catch {
      // Missing or unreadable is not proof of replacement.
    }
    if (saved !== null) {
      // We unlinked the old link and did not move in the mirror. Try to put the link back.
      try {
        linkDir(saved, nm);
      } catch (e2) {
        return {
          error: `${nm}: ${(e as Error).message}; restoring the link failed: ${(e2 as Error).message}`,
          notice: `pi-foreman: could not replace the linked node_modules in ${dir} and could not restore the link; if ${tmp} still exists and ${nm} is absent, move the mirror there; do not run npm ci or npm install in this checkout`,
        };
      }
      removeOwn(tmp);
      return {
        error: `${nm}: ${(e as Error).message}`,
        notice: `pi-foreman: could not replace the linked node_modules in ${dir}; the link is back, do not run npm ci or npm install here`,
      };
    }
    removeOwn(tmp);
    return { error: `${nm}: ${(e as Error).message}` };
  }
}

/** The one-line notice the tool result carries after a replacement. */
export const linkNotice = (d: { replaced: string; target: string }): string =>
  `pi-foreman: ${d.replaced} was linked to ${d.target}; replaced it with per-package links so an install here cannot empty that folder`;
