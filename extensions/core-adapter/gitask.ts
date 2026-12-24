// Named git questions for the adapter. Keep caller-specific parsing out of this boundary.
import { execFile } from "node:child_process";

export type GitAnswer = { ok: true; out: string } | { ok: false; status: number | null };

const argsFor = {
  topLevel: () => ["rev-parse", "--show-toplevel"],
  gitDirs: () => ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
  branch: () => ["symbolic-ref", "--short", "-q", "HEAD"],
  commit: (ref: string) => ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
  tree: (commit: string) => ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`],
  upstreamName: (branch: string) => ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`],
  remoteUrls: () => ["remote", "-v"],
  originUrl: () => ["remote", "get-url", "origin"],
  branchMerge: (branch: string) => ["config", "--get", `branch.${branch}.merge`],
};
type Question = keyof typeof argsFor;
type GitReplacement = (question: Question, cwd: string, arg?: string) => GitAnswer | null;
let replacement: GitReplacement | null = null;

export function setGitAnswerForTest(fn: GitReplacement | null): void {
  replacement = fn;
}

function ask(question: Question, cwd: string, timeout: number, arg?: string, maxBuffer?: number): Promise<GitAnswer> {
  return new Promise((resolve) => {
    const answer = replacement?.(question, cwd, arg);
    if (answer != null) return resolve(answer);
    // An immediate throw (e.g. invalid argv) rejects; only callback errors map to answers.
    execFile("git", argsFor[question](arg ?? ""), { cwd, timeout, encoding: "utf8", windowsHide: true, ...(maxBuffer === undefined ? {} : { maxBuffer }) }, (err, stdout) => {
      resolve(err ? { ok: false, status: typeof err.code === "number" ? err.code : null } : { ok: true, out: stdout });
    });
  });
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
