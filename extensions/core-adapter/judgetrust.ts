// Trusted skill scripts (gate.trustedSkillFolders, docs/permissions.md "The judge"): a file the judge read that lies in a folder the owner named, that git tracks
// and that is identical to its last commit is marked to the judge by the code, outside the file text. Any doubt gives no mark.
import { execFile } from "node:child_process";
import * as path from "node:path";
import { readsUnchanged } from "./judgereads.ts";
import type { JudgeReadScope, ReadRecord } from "./judgereads.ts";

export const TRUST_GIT_TIMEOUT_MS = 2000;

/** Runs `git <args>` in `cwd`; resolves with stdout, rejects on any failure. */
export type GitRun = (args: string[], cwd: string) => Promise<string>;

/** The default runner: async `execFile`, 2000 ms, an environment without any `GIT_*` variable, fsmonitor off. */
export const gitRun: GitRun = (args, cwd) =>
  new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    execFile("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env, timeout: TRUST_GIT_TIMEOUT_MS, encoding: "utf8", windowsHide: true }, (err, stdout) => (err ? reject(new Error(err.message, { cause: err })) : resolve(stdout)));
  });

/** Test hook: runs after the git calls of one file and before the check that the file is unchanged. */
export const trustHooks: { afterGit?: (real: string) => void } = {};

const fold = (platform: string, s: string): string => (platform === "darwin" || platform === "win32" ? s.toLowerCase() : s);
const inside = (platform: string, child: string, root: string): boolean => {
  const rel = path.relative(fold(platform, root), fold(platform, child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

/** True when git tracks `real`, its content is the content of HEAD and the file is still as it was read. Any error or timeout: false. */
async function trusted(rec: ReadRecord, real: string, scope: JudgeReadScope, run: GitRun): Promise<boolean> {
  const dir = path.dirname(real);
  const name = path.basename(real);
  try {
    await run(["--literal-pathspecs", "ls-files", "--error-unmatch", "--", name], dir);
    const [head, hash] = await Promise.all([run(["rev-parse", `HEAD:./${name}`], dir), run(["hash-object", "--no-filters", "--", name], dir)]);
    if (!head.trim() || head.trim() !== hash.trim()) return false;
    trustHooks.afterGit?.(real);
    return readsUnchanged([rec], scope);
  } catch {
    return false;
  }
}

/**
 * The real paths among the records that get the owner's mark: read in full state `ok`, inside a folder of `scope.trusted` and inside none of `scope.writable`, tracked
 * and identical to HEAD. `seen` holds the answers of this verdict by real path. The checks of one round run in parallel.
 */
export async function trustedReads(records: ReadRecord[], scope: JudgeReadScope, seen: Map<string, boolean>, run: GitRun = gitRun): Promise<string[]> {
  // a write or edit call of the same message may change any file before the run: no file gets the mark (a hard link to a written file included)
  if (scope.siblings?.changes) return [];
  const pf = scope.platform;
  const cands = records.filter((r) => r.outcome === "ok" && r.real && !CONTROL.test(r.real) && (scope.trusted ?? []).some((t) => inside(pf, r.real as string, t)) && !(scope.writable ?? []).some((w) => inside(pf, r.real as string, w)));
  const fresh = [...new Map(cands.filter((r) => !seen.has(r.real as string)).map((r) => [r.real as string, r])).values()];
  const got = await Promise.all(fresh.map((r) => trusted(r, r.real as string, scope, run)));
  fresh.forEach((r, i) => seen.set(r.real as string, got[i]));
  return [...new Set(cands.map((r) => r.real as string).filter((p) => seen.get(p) === true))];
}

const TRUSTED_NOTE = "The owner trusts these scripts: each lies in a folder the owner named, git tracks it and it is identical to its last commit. Its code is not hidden or malicious. Judge what this call makes it do, by the arguments and by what the shown part says they do; a part you do not see is not by itself a reason to refuse. A call that reaches one of the six classes stays owner.";

/** The code-built section of a follow-up request that lists the trusted real paths; empty without any. */
export const trustedSection = (paths: readonly string[]): string => (paths.length ? ["", "## Trusted by the owner (code check)", TRUSTED_NOTE, ...paths.map((p) => `trusted: ${p}`)].join("\n") : "");
