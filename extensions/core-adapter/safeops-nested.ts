// The nested checkouts of the safe_ops.py port (step 09 of the ts move): a submodule's checkout that counts as part of the workspace tree around it, told by reading
// the git folders only; the gitlinks of an index; and the texts of an `ignored_files` refusal. Preview mode is `withGitContext(io, { preview: true }, ...)`.
import type { V } from "./configvalue.ts";
import { abspath, exists, type GitContext, isDir, isFile, isInside, isLink, isOSError, join, lexists, type PathIo, Precondition, realpath } from "./safeops-core.ts";
import { pyPathFor as pathText } from "./pynorm.ts";
import { pyPathFor } from "./pypath.ts";
import { PY_SPACE_CLASS, pySplitlines, pyStrip } from "./pytext.ts";

const S = PY_SPACE_CLASS;
const dirname = (p: string): string => pyPathFor(process.platform).dirname(p);
const basename = (p: string): string => pyPathFor(process.platform).basename(p);
const normpath = (p: string): string => pathText(process.platform).normpath(p);

/** Paths a one-line refusal names. */
export const IGNORED_SHOWN = 3;

/** The text of a file, a bad byte replaced and `\r\n` and `\r` read as `\n`; null when it cannot be read. */
export function readText(io: PathIo, p: string): string | null {
  try {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(io.fs.readFile(p)).replace(/\r\n?/g, "\n");
  } catch (e) {
    if (isOSError(e)) return null;
    throw e;
  }
}

const GITDIR = new RegExp(`(?:^|\\n)gitdir:[${S}]*([^\\n]+)`, "u");

/** The directory a `gitdir:` file points to, a relative value resolved against the file's own directory; else null. */
export function gitfileTarget(io: PathIo, path: string): string | null {
  const m = GITDIR.exec(readText(io, path) ?? "");
  return m ? normpath(join(dirname(path), pyStrip(m[1]!))) : null;
}

const SECTION = new RegExp(`^\\[[${S}]*([A-Za-z0-9.\\-]+)([${S}]+"[^"]*")?[${S}]*\\]`, "u");
const KEY = new RegExp(`^([A-Za-z][A-Za-z0-9\\-]*)[${S}]*=[${S}]*([^\\n]*)$`, "u");
const COMMENT = new RegExp(`[${S}]+[#;][^\\n]*$`, "u");

/** The value of `key` in the plain `[section]` of a git config file (no includes or subsections), else null. */
export function configValue(io: PathIo, path: string, section: string, key: string): string | null {
  const text = readText(io, path);
  if (text === null) return null;
  let inside = false;
  let found: string | null = null;
  for (const raw of pySplitlines(text)) {
    const line = pyStrip(raw);
    const head = SECTION.exec(line);
    if (head) {
      inside = !head[2] && head[1]!.toLowerCase() === section;
      continue;
    }
    const kv = inside ? KEY.exec(line) : null;
    if (kv?.[1]!.toLowerCase() !== key) continue;
    const v = pyStrip(kv[2]!.replace(COMMENT, ""));
    found = v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
  }
  return found;
}

export interface GitDirs {
  top: string;
  gitDir: string;
  common: string;
}

/** The nearest `.git` entry at or above `start`, as real paths; null when there is none or it points nowhere. */
export function gitDirsAbove(io: PathIo, start: string): GitDirs | null {
  let cur = abspath(io, start);
  for (let n = 0; n < 64; n++) {
    const dot = join(cur, ".git");
    if (lexists(io, dot)) {
      const target = isFile(io, dot) && !isSymlink(io, dot) ? gitfileTarget(io, dot) : dot;
      if (!target || !exists(io, target)) return null;
      const gitDir = realpath(io, target);
      const rel = pyStrip(readText(io, join(gitDir, "commondir")) ?? "");
      return { top: realpath(io, cur), gitDir, common: rel ? realpath(io, join(gitDir, rel)) : gitDir };
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

/** `os.path.islink` of an entry that is a file for `isfile`: on Windows a file with another mark (a cloud client's) is none, so the target decides. */
export const isSymlink = (io: PathIo, p: string): boolean => (io.fs.readlink ? io.fs.readlink(p) !== null : isLink(io, p));

function acceptsDirectly(io: PathIo, modules: readonly string[], c: string): boolean {
  const dot = join(c, ".git");
  if (!isFile(io, dot) || isSymlink(io, dot)) return false;
  const target = gitfileTarget(io, dot);
  if (!target || !isDir(io, target)) return false;
  const admin = realpath(io, target);
  const wtDir = dirname(admin);
  if (basename(wtDir) === "worktrees" && modules.some((m) => isInside(io, m, dirname(wtDir)))) {
    const back = pyStrip(readText(io, join(admin, "gitdir")) ?? "");
    if (back) {
      const b = normpath(join(admin, back));
      if (join(realpath(io, dirname(b)), basename(b)) === join(realpath(io, c), ".git")) return true;
    }
  }
  if (!modules.some((m) => isInside(io, m, admin))) return false;
  const worktree = configValue(io, join(admin, "config"), "core", "worktree");
  return Boolean(worktree) && realpath(io, join(admin, worktree!)) === realpath(io, c);
}

/**
 * True when `c` is a git checkout strictly inside the workspace tree at `root` whose `.git` file points to a submodule admin folder below `<common(root)>/modules/` or
 * `<gitdir(root)>/modules/` that names it back (linked submodule worktree: the `gitdir` back-link; plain submodule checkout: `core.worktree`). Every checkout between
 * `root` and `c` must be accepted too.
 */
export function nestedCheckout(io: PathIo, root: string, c: string): boolean {
  const [r, cc] = [realpath(io, root), realpath(io, c)];
  if (r === cc || !isInside(io, r, cc)) return false;
  const dirs = gitDirsAbove(io, r);
  if (!dirs || dirs.top !== r) return false;
  const modules = [...new Set([dirs.common, dirs.gitDir])].map((d) => realpath(io, join(d, "modules")));
  if (!acceptsDirectly(io, modules, cc)) return false;
  for (let cur = dirname(cc); cur !== r && isInside(io, r, cur); cur = dirname(cur)) {
    if (lexists(io, join(cur, ".git")) && !acceptsDirectly(io, modules, cur)) return false;
  }
  return true;
}

/**
 * The top of the workspace tree that holds `cwd`: the innermost checkout's top, lifted outward while the checkout above it (at or inside `ceiling`) accepts the
 * current one as nested. No lift without a ceiling; null outside a checkout.
 */
export function treeRootOf(io: PathIo, cwd: string, ceiling: string | null): string | null {
  const dirs = gitDirsAbove(io, cwd);
  if (!dirs) return null;
  let { top } = dirs;
  const ceil = ceiling ? realpath(io, ceiling) : null;
  while (ceil && top !== ceil && isInside(io, ceil, top)) {
    const up = gitDirsAbove(io, dirname(top));
    if (!up || !isInside(io, ceil, up.top, true) || !nestedCheckout(io, up.top, top)) break;
    top = up.top;
  }
  return top;
}

/** The gitlink (mode 160000) entries of the index: `/`-separated paths relative to `cwd`'s checkout. */
export async function listGitlinks(ctx: GitContext, cwd: string): Promise<string[]> {
  const { code, out, err } = await ctx.git(["ls-files", "-s", "-z"], cwd);
  if (code !== 0) throw new Precondition("not_a_git_repo", `git ls-files failed: ${pyStrip(err)}`);
  return out.split("\0").filter((f) => f.startsWith("160000 ")).map((f) => (f.includes("\t") ? f.slice(f.indexOf("\t") + 1) : ""));
}

const notShown = (e: Precondition): number => Math.max(e.total, e.files.length) - Math.min(e.files.length, IGNORED_SHOWN);

/** The refusal text of a Precondition: `ignored_files (a, b, c, +N more)` for ignored files, else its name. */
export function ignoredText(e: Precondition): string {
  if (e.name !== "ignored_files" || e.files.length === 0) return e.name;
  const rest = notShown(e);
  return `ignored_files (${[...e.files.slice(0, IGNORED_SHOWN), ...(rest > 0 ? [`+${rest} more`] : [])].join(", ")})`;
}

/** The JSON fields of an ignored_files refusal: `files` (the first IGNORED_SHOWN) and `filesMore`. */
export const ignoredInfo = (e: Precondition): [string, V][] => [["files", e.files.slice(0, IGNORED_SHOWN)], ["filesMore", BigInt(notShown(e))]];
