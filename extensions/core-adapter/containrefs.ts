// The remote-tracking refs a `foreman_worktree_remove` may find a worktree's HEAD contained in besides the base branch and its own upstream (docs/tools.md, not_merged):
// the upstream of every session checkout whose review gate stands, and the branches the session pushed (structured push records). Facts from git and the session only.
import { stands, type ReviewGates } from "./reviewgates.ts";
import type { Pushed } from "./pushnotice.ts";

/** `git` run in `dir`: trimmed stdout, or null on failure. */
export type GitRun = (dir: string, args: string[]) => Promise<string | null>;

/** A plain branch/remote name: no revision syntax (`@{`, `..`, `^`, `~`, `:`), no whitespace or control characters, no leading `-`. */
function plainName(n: string): boolean {
  return !/[\s\x00-\x1f\x7f^~:?*[\\]|@\{|\.\./.test(n) && !n.startsWith("-") && !n.endsWith("/") && !n.endsWith(".lock");
}

/**
 * The candidate refs, each `refs/remotes/...`, without duplicates. A checkout that does not stand (revised, FAIL, no review) contributes nothing; a push record resolves to
 * `refs/remotes/<remote>/<name>`. A ref is only a candidate here: safe_ops.py checks that it exists and holds the worktree's HEAD.
 */
export async function containRefsOf(gates: ReviewGates, pushed: readonly Pushed[], git: GitRun): Promise<string[]> {
  const out: string[] = [];
  const add = (r: string | null): void => {
    if (r && r.startsWith("refs/remotes/") && !out.includes(r)) out.push(r);
  };
  for (const [dir, e] of Object.entries(gates)) {
    if (dir === "" || !stands(e)) continue;
    const up = await git(dir, ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "@{upstream}"]);
    add(up);
  }
  for (const p of pushed) if (p.remote && p.name && plainName(p.remote) && plainName(p.name)) add(`refs/remotes/${p.remote}/${p.name}`);
  return out;
}
