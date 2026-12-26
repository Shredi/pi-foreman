// safe_ops.py in TypeScript (step 09 of the ts move): one JSON request on stdin, one JSON answer on stdout. An operation that is not ported yet answers NOT_PORTED
// before any git call, temp folder or write, so the Python script runs. A cancel (`SafeOpsAbort`), a path outside the file root and a bug make `main` reject.
import { NOT_PORTED } from "./board.ts";
import { type D, isDict, isValueError, type V } from "./configvalue.ts";
import { pyFsError, pyOutput } from "./hookio.ts";
import type { PortIo, PortMain } from "./paritykit.ts";
import { pyJsonDumps, pyJsonParse } from "./pyjson.ts";
import { ActionError, GIT_TIMEOUT, type GitContext, GitTimeout, isOSError, Precondition, withGitContext } from "./safeops-core.ts";
import { opCopy, opMove } from "./safeops-files.ts";
import { opBranchState, opDiffStat, opLog, opStatus } from "./safeops-read.ts";
import { opWorktreeRemove } from "./safeops-worktree.ts";
import { PyUncaught } from "./pytext.ts";

type Op = (ctx: GitContext, req: D) => Promise<D>;

const PR_OPS = ["pr_create", "pr_status", "pr_checks", "pr_comments", "pr_repo", "pr_find", "pr_batch", "pr_draft", "pr_rerun", "pr_label", "pr_body", "pr_attach"];

/** Every operation of the script; a step that ports one replaces its NOT_PORTED. */
const OPS = new Map<string, Op | typeof NOT_PORTED>([
  ["move", opMove], ["copy", opCopy],
  ["worktree_remove", opWorktreeRemove],
  ["worktree_add", NOT_PORTED], // step 17
  ["status", opStatus], ["log", opLog], ["diff_stat", opDiffStat], ["branch_state", opBranchState],
  ...["commit_ci", ...PR_OPS].map((op): [string, typeof NOT_PORTED] => [op, NOT_PORTED]), // step 11
]);

const refusal = (kind: "precondition" | "error", name: string, message: string): D => new Map<string, V>([["ok", false], [kind, name], ["message", message]]);

/** The answer to a request, or NOT_PORTED. */
export async function handle(req: V, io: PortIo): Promise<D | typeof NOT_PORTED> {
  const op = isDict(req) ? req.get("op") : null;
  if (Array.isArray(op) || isDict(op)) throw new PyUncaught("TypeError", `unhashable type: '${isDict(op) ? "dict" : "list"}'`);
  const fn = typeof op === "string" ? OPS.get(op) : undefined;
  if (!fn) return refusal("precondition", "bad_request", "precondition failed: bad_request (unknown op)");
  if (typeof fn !== "function") return NOT_PORTED;
  try {
    return (await withGitContext(io, {}, (ctx) => fn(ctx, req as D))).set("ok", true);
  } catch (e) {
    if (e instanceof Precondition) return refusal("precondition", e.name, `precondition failed: ${e.name}${e.detail ? ` (${e.detail})` : ""}`);
    if (e instanceof ActionError) return refusal("error", e.name, `${e.name}: ${e.detail}`);
    if (e instanceof GitTimeout) return refusal("error", "timeout", `git did not answer within ${GIT_TIMEOUT} s`);
    if (!isOSError(e)) throw e;
    const { path } = e as NodeJS.ErrnoException;
    return refusal("error", "os_error", (pyFsError(e, path ? [path] : [], process.platform) as Error).message);
  }
}

function parseRequest(text: string): V {
  try {
    return pyJsonParse(text);
  } catch (e) {
    if (isValueError(e)) return null;
    throw e;
  }
}

export const main: PortMain = async (_argv, io) => {
  const output = (exit: number, stdout: string, stderr: string) => pyOutput({ exit, stdout, stderr }, process.platform, [], Boolean(io.stdoutSurrogateEscape));
  try {
    const answer = await handle(parseRequest(io.stdin), io);
    return isDict(answer as V) ? output(0, `${pyJsonDumps(answer as D)}\n`, "") : NOT_PORTED;
  } catch (e) {
    if (e instanceof PyUncaught) return output(1, "", `${e.type}: ${e.message}\n`);
    throw e;
  }
};
