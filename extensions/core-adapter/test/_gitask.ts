import fs from "node:fs";
import path from "node:path";
import { setGitAnswerForTest, type GitAnswer } from "../gitask.ts";
import { answerFromFiles } from "./_gitfiles.ts";

type Mode = "none" | "real" | "files";
type Question = Parameters<NonNullable<Parameters<typeof setGitAnswerForTest>[0]>>[0];
type Root = { dir: string; mode: Mode; violations: string[] };
const roots = new Set<Root>();

// Exit statuses from real Git in an existing folder outside a repository.
const statuses = new Map<string, number>(Object.entries({
  topLevel: 128, gitDirs: 128, commonDir: 128, superproject: 128, branch: 128, remoteHead: 128,
  commit: 128, tree: 128, head: 128, mergeHead: 128, shortHead: 128, upstreamName: 128,
  remoteNames: 128, remoteUrls: 128, originUrl: 128, worktrees: 128, tracked: 128, ignored: 128,
  pushConfig: 1, branchMerge: 1,
} satisfies Record<Question, number>));

function appendComponent(dir: string, name: string): string {
  return `${dir}${dir.endsWith(path.sep) ? "" : path.sep}${name}`;
}

function nativePath(dir: string): string {
  // Let the OS follow links before interpreting a following parent segment.
  try { return fs.realpathSync.native(dir); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    // Resolve the existing prefix without folding `..` across an absent component.
    const parent = path.dirname(dir);
    return parent === dir ? dir : appendComponent(nativePath(parent), path.basename(dir));
  }
}

function repositoryPath(dir: string): string {
  // Only for the repository check: collapse parents left after a missing component,
  // then resolve any links the collapsed spelling can now reach.
  const collapsed = path.resolve(dir);
  return collapsed === dir ? dir : nativePath(collapsed);
}

// Also called by the helper's tests to exercise a question not yet exposed by gitask.ts.
export function answerForTest(question: string, cwd: string, arg?: string): GitAnswer | null {
  if (!roots.size) return null;
  const dir = nativePath(cwd);
  const scanDir = repositoryPath(dir);
  let root: Root | undefined;
  for (const candidate of roots) {
    const rel = path.relative(candidate.dir, scanDir);
    if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) && (!root || root.dir.length <= candidate.dir.length)) root = candidate;
  }
  if (!root || root.mode === "real") return null;
  if (root.mode === "files") return answerFromFiles(question, cwd, arg);

  const fail = (reason: string): never => {
    const message = `gitask ${question} in ${cwd}: ${reason}; use git: "real"`;
    root.violations.push(message);
    throw new Error(message);
  };

  const status = statuses.get(question);
  if (status === undefined) return fail("no fixed answer for this question");
  for (let folder = scanDir; ; folder = path.dirname(folder)) {
    const dotGit = appendComponent(folder, ".git");
    if (fs.statSync(dotGit, { throwIfNoEntry: false })?.isFile() || fs.existsSync(appendComponent(dotGit, "HEAD"))) fail(`found a repository at ${folder}`);
    if (path.relative(root.dir, folder) === "") break;
  }
  // Use the uncollapsed spelling to tell whether Git could start in the cwd.
  return { ok: false, status: fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? status : null };
}

/** Register a rig root; the rig must call the returned end function last in its own teardown. */
export function useGit(_t: { after(fn: () => void | Promise<void>): void }, root: string, mode: Mode): () => void {
  const entry: Root = { dir: repositoryPath(nativePath(root)), mode, violations: [] };
  if (!roots.size) setGitAnswerForTest(answerForTest);
  roots.add(entry);
  return () => {
    roots.delete(entry);
    if (!roots.size) setGitAnswerForTest(null);
    if (entry.violations.length) throw new Error(entry.violations.join("\n"));
  };
}
