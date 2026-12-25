// Named git questions for the adapter. Keep caller-specific parsing out of this boundary.
import { execFile, spawnSync } from "node:child_process";

export type GitAnswer = { ok: true; out: string } | { ok: false; status: number | null };

const argsFor = {
  topLevel: () => ["rev-parse", "--show-toplevel"],
  gitDirs: () => ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
  commonDir: () => ["rev-parse", "--git-common-dir"],
  superproject: () => ["rev-parse", "--show-superproject-working-tree"],
  branch: () => ["symbolic-ref", "--short", "-q", "HEAD"],
  remoteHead: () => ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"],
  commit: (ref: string) => ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
  tree: (commit: string) => ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`],
  head: () => ["rev-parse", "-q", "--verify", "HEAD"],
  mergeHead: () => ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
  shortHead: () => ["rev-parse", "--short", "HEAD"],
  upstreamName: (branch: string) => ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`],
  remoteNames: () => ["remote"],
  remoteUrls: () => ["remote", "-v"],
  originUrl: () => ["remote", "get-url", "origin"],
  worktrees: () => ["worktree", "list", "--porcelain"],
  tracked: (rel: string) => ["ls-files", "--error-unmatch", "--", rel],
  ignored: (rel: string) => ["check-ignore", "-q", "--", rel],
  pushConfig: () => ["config", "--get-regexp", "^(remote\\..*\\.push|remote\\.pushDefault|branch\\..*\\.pushRemote)$"],
  branchMerge: (branch: string) => ["config", "--get", `branch.${branch}.merge`],
};
type Question = keyof typeof argsFor;
type GitReplacement = (question: Question, cwd: string, arg?: string) => GitAnswer | null;
let replacement: GitReplacement | null = null;

export function setGitAnswerForTest(fn: GitReplacement | null): void {
  replacement = fn;
}

/** Tests only: a caller's shorter time limit is raised to `ms`; null (the default) keeps every caller's own limit. */
let minTimeout: number | null = null;
export function setGitMinTimeoutForTest(ms: number | null): void {
  minTimeout = ms;
}
const limitOf = (timeout: number): number => (minTimeout === null ? timeout : Math.max(timeout, minTimeout));

function ask(question: Question, cwd: string, timeout: number, arg?: string, maxBuffer?: number): Promise<GitAnswer> {
  return new Promise((resolve) => {
    const answer = replacement?.(question, cwd, arg);
    if (answer != null) return resolve(answer);
    // An immediate throw (e.g. invalid argv) rejects; only callback errors map to answers.
    execFile("git", argsFor[question](arg ?? ""), { cwd, timeout: limitOf(timeout), encoding: "utf8", windowsHide: true, ...(maxBuffer === undefined ? {} : { maxBuffer }) }, (err, stdout) => {
      resolve(err ? { ok: false, status: typeof err.code === "number" ? err.code : null } : { ok: true, out: stdout });
    });
  });
}

function askSync(question: Question, cwd: string, timeout: number, arg?: string, maxBuffer?: number): GitAnswer {
  const answer = replacement?.(question, cwd, arg);
  if (answer != null) return answer;
  const r = spawnSync("git", argsFor[question](arg ?? ""), { cwd, timeout: limitOf(timeout), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, ...(maxBuffer === undefined ? {} : { maxBuffer }) });
  if (r.error || r.status !== 0) {
    const status = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? null : r.status;
    return { ok: false, status };
  }
  return { ok: true, out: r.stdout };
}

export const topLevel = (cwd: string, timeout: number, maxBuffer?: number): Promise<GitAnswer> => ask("topLevel", cwd, timeout, undefined, maxBuffer);
export const gitDirs = (cwd: string, timeout: number): Promise<GitAnswer> => ask("gitDirs", cwd, timeout);
export const branch = (cwd: string, timeout: number): Promise<GitAnswer> => ask("branch", cwd, timeout);
export const commit = (cwd: string, timeout: number, ref: string): Promise<GitAnswer> => ask("commit", cwd, timeout, ref);
export const tree = (cwd: string, timeout: number, commit: string): Promise<GitAnswer> => ask("tree", cwd, timeout, commit);
export const upstreamName = (cwd: string, timeout: number, branch?: string): Promise<GitAnswer> => ask("upstreamName", cwd, timeout, branch);
export const remoteUrls = (cwd: string, timeout: number): Promise<GitAnswer> => ask("remoteUrls", cwd, timeout);
export const originUrl = (cwd: string, timeout: number): Promise<GitAnswer> => ask("originUrl", cwd, timeout);
export const branchMerge = (cwd: string, timeout: number, branch: string): Promise<GitAnswer> => ask("branchMerge", cwd, timeout, branch);

export const topLevelSync = (cwd: string, timeout: number): GitAnswer => askSync("topLevel", cwd, timeout);
export const commonDir = (cwd: string, timeout: number): GitAnswer => askSync("commonDir", cwd, timeout);
export const superproject = (cwd: string, timeout: number): GitAnswer => askSync("superproject", cwd, timeout);
export const branchSync = (cwd: string, timeout: number): GitAnswer => askSync("branch", cwd, timeout);
export const remoteHead = (cwd: string, timeout: number): GitAnswer => askSync("remoteHead", cwd, timeout);
export const head = (cwd: string, timeout: number): GitAnswer => askSync("head", cwd, timeout);
export const mergeHead = (cwd: string, timeout: number): GitAnswer => askSync("mergeHead", cwd, timeout);
export const shortHead = (cwd: string, timeout: number): GitAnswer => askSync("shortHead", cwd, timeout);
export const upstreamNameSync = (cwd: string, timeout: number): GitAnswer => askSync("upstreamName", cwd, timeout);
export const remoteNames = (cwd: string, timeout: number): GitAnswer => askSync("remoteNames", cwd, timeout);
export const worktrees = (cwd: string, timeout: number, maxBuffer?: number): GitAnswer => askSync("worktrees", cwd, timeout, undefined, maxBuffer);
export const tracked = (cwd: string, timeout: number, rel: string): GitAnswer => askSync("tracked", cwd, timeout, rel);
export const ignored = (cwd: string, timeout: number, rel: string): GitAnswer => askSync("ignored", cwd, timeout, rel);
export const pushConfig = (cwd: string, timeout: number): GitAnswer => askSync("pushConfig", cwd, timeout);
