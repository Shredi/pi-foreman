// A git repository built once per test file (the template) and copied into each test's own dir, instead of running init and clone again per test.
// Copies get fresh file times and updated git paths (remote urls, worktree links, alternates). A sibling copy replaces the template basename;
// a copy into the caller's own directory replaces the full path. Not a test: the test glob matches only *.test.ts.
import { after } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";

/** The settings a bare origin of a template gets: a local push starts receive-pack without the caller's GIT_CONFIG_* settings, so it needs these in its own config. */
export const BARE_ORIGIN_OFF: string[][] = [...GIT_HOUSEKEEPING_OFF, ["receive.autogc", "false"]];

export interface GitTemplate<T> {
  /** A fresh copy of the template: its root, and the value `build` returned (paths in it name the template; the caller recomputes them from the copy's root). */
  copy(variant?: string): { root: string; built: T };
  /** Copies the template into an existing directory owned and removed by the caller. */
  into(dst: string, variant?: string): void;
  /** Removes the templates and every sibling copy not yet removed. Also runs in an `after` hook. */
  dispose(): void;
}

/**
 * The template of a test file. Call at module scope: it registers its `after` hook there (a call inside a running test would attach to that test).
 * For each variant, `parentDir` supplies the parent of the template and its sibling copies (made via mkdtemp, realpathed).
 * `build(root, variant)` makes the repository under `root` with the caller's git calls; its work-tree and git files must not hold absolute paths outside `root`.
 */
export function gitTemplate<T>(parentDir: () => string, build: (root: string, variant: string) => T): GitTemplate<T> {
  const templates = new Map<string, { root: string; parent: string; built: T }>();
  const copies = new Set<string>();
  const dispose = (): void => {
    for (const c of copies) fs.rmSync(c, { recursive: true, force: true });
    copies.clear();
    for (const tpl of templates.values()) fs.rmSync(tpl.root, { recursive: true, force: true });
    templates.clear();
  };
  after(dispose);
  const mkdirReal = (parent: string, prefix: string): string => fs.realpathSync.native(fs.mkdtempSync(path.join(parent, prefix)));
  const template = (variant: string): { root: string; parent: string; built: T } => {
    const existing = templates.get(variant);
    if (existing) return existing;
    const parent = parentDir();
    const root = mkdirReal(parent, "pf-git-tpl-");
    try {
      const tpl = { root, parent, built: build(root, variant) };
      templates.set(variant, tpl);
      return tpl;
    } catch (e) {
      fs.rmSync(root, { recursive: true, force: true });
      throw e;
    }
  };
  return {
    copy(variant = "") {
      const tpl = template(variant);
      const dst = mkdirReal(tpl.parent, "pf-git-copy-");
      copies.add(dst);
      try {
        fs.cpSync(tpl.root, dst, { recursive: true });
        relink(tpl.root, dst);
        freshTimes(dst);
      } catch (e) {
        fs.rmSync(dst, { recursive: true, force: true });
        copies.delete(dst);
        throw e;
      }
      return { root: dst, built: tpl.built };
    },
    into(dst, variant = "") {
      const target = fs.realpathSync.native(dst);
      const { root } = template(variant);
      const matching = (file: string): string => path.join(target, path.relative(root, file));
      walkFiles(root, () => false, (file) => fs.copyFileSync(file, matching(file), fs.constants.COPYFILE_EXCL),
        (dir) => fs.mkdirSync(matching(dir), { recursive: true }));
      relink(root, target, root);
      freshTimes(target, root);
    },
    dispose,
  };
}

// files git reads a path from: the config of a repo, a worktree or a submodule, a worktree's gitdir/commondir, and a worktree's `.git` gitfile
const PATH_FILES = new Set(["config", "gitdir", "commondir", ".git", "alternates"]);

/** Visits regular files, and `info/alternates` in a skipped `objects` dir. A copy walk also visits folders and rejects other entries. */
function walkFiles(dir: string, skipDir: (name: string) => boolean, visit: (file: string) => void, copyDir?: (dir: string) => void): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!skipDir(e.name)) {
        copyDir?.(file);
        walkFiles(file, skipDir, visit, copyDir);
      } else if (e.name === "objects") {
        const alternates = path.join(file, "info", "alternates");
        if (fs.existsSync(alternates)) visit(alternates);
      }
    } else if (e.isFile()) {
      visit(file);
    } else if (copyDir) {
      throw new Error(`git template: cannot copy non-regular entry ${file}`);
    }
  }
}

/** Refresh the times of copied files, `.git` included (selffinish's `--since` reads them). */
function freshTimes(dst: string, source = dst): void {
  const now = new Date();
  walkFiles(source, () => false, (file) => fs.utimesSync(path.join(dst, path.relative(source, file)), now, now));
}

/** Object and reflog dirs: git writes paths there but reads none back (a clone or fetch writes the source path into logs/ and FETCH_HEAD). */
const skipDirs = (name: string): boolean => name === "objects" || name === "logs";

/** Rewrites git paths and fails if a copied file still names the template. Walk the source for `into`, to leave caller files alone. */
function relink(tplRoot: string, dst: string, source = dst): void {
  const basename = path.basename(tplRoot);
  const forward = (p: string): string => p.split(path.sep).join("/");
  const escaped = (p: string): string => p.replaceAll("\\", "\\\\");
  const replacements: [string, string][] = source === dst ? [[basename, path.basename(dst)]] : [
    [escaped(tplRoot), escaped(dst)], [tplRoot, dst], [forward(tplRoot), forward(dst)],
  ];
  walkFiles(source, skipDirs, (entry) => {
    const name = path.basename(entry);
    if (name === "index" || name === "FETCH_HEAD") return;
    const rel = path.relative(source, entry);
    const file = path.join(dst, rel);
    const text = fs.readFileSync(file, "utf8");
    const linked = PATH_FILES.has(name) ? replacements.reduce((s, [a, b]) => s.replaceAll(a, () => b), text) : text;
    if (linked !== text) rewrite(file, linked);
    if (linked.includes(basename)) throw new Error(`git template: ${rel} still names the template ${basename} after the copy`);
  });
}

/** Rewrites a file in place: on Windows git hides a worktree's `.git`, and writeFileSync's create-always open then fails with EPERM. */
function rewrite(file: string, text: string): void {
  const fd = fs.openSync(file, "r+");
  try {
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, text, 0, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}
