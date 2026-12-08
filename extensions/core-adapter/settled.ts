// A checkout that holds no unreviewed work of its own (ledger finish-stale-checkouts): its tree is clean and its HEAD is already in the default branch
// the local copy last saw (`refs/remotes/origin/HEAD`), as an ancestor (normal merge) or as an equal tree after a trial merge (squash merge). Facts from git only; no fetch.
// Any git failure, missing origin/HEAD, conflict or timeout reads as not settled.
import { execFile } from "node:child_process";
import { cleanTreeStatus } from "./trivial.ts";

const GIT_TIMEOUT_MS = 15_000;

type Out = { code: number; stdout: string };

function run(cwd: string, args: string[]): Promise<Out> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : -1) : 0;
      resolve({ code, stdout: String(stdout ?? "") });
    });
  });
}

/** The default branch ref `origin/HEAD` points at (e.g. `refs/remotes/origin/main`); null when unset. */
export async function defaultRefOf(dir: string): Promise<string | null> {
  const r = await run(dir, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  const ref = r.stdout.trim();
  return r.code === 0 && ref.startsWith("refs/remotes/") ? ref : null;
}

/** True when `dir` is clean and its HEAD is in the default branch (ancestor, or squash-equivalent by tree). */
export async function isSettled(dir: string, scratchDir: string, platform: string = process.platform): Promise<boolean> {
  try {
    if ((await cleanTreeStatus(dir, scratchDir, platform)) !== "") return false;
    const def = await defaultRefOf(dir);
    if (!def) return false;
    if ((await run(dir, ["merge-base", "--is-ancestor", "HEAD", def])).code === 0) return true;
    const tree = await run(dir, ["rev-parse", "--verify", "--quiet", `${def}^{tree}`]);
    if (tree.code !== 0 || !tree.stdout.trim()) return false;
    const merged = await run(dir, ["merge-tree", "--write-tree", def, "HEAD"]);
    return merged.code === 0 && merged.stdout.split("\n")[0].trim() === tree.stdout.trim();
  } catch {
    return false;
  }
}

/**
 * True when `dir` is clean and its HEAD is an ancestor of one of `heads` (the recorded PASS heads of other checkouts that stand): the work in `dir` was already reviewed there.
 * Returns the index of the first head that contains it, or -1. A head that is not an object of `dir` (another store) or any git failure reads as not covered.
 */
export async function coveredByHead(dir: string, heads: readonly string[], scratchDir: string, platform: string = process.platform): Promise<number> {
  try {
    if (heads.length === 0 || (await cleanTreeStatus(dir, scratchDir, platform)) !== "") return -1;
    for (let i = 0; i < heads.length; i++) {
      if (!/^[0-9a-f]{7,64}$/i.test(heads[i])) continue;
      if ((await run(dir, ["merge-base", "--is-ancestor", "HEAD", heads[i]])).code === 0) return i;
    }
    return -1;
  } catch {
    return -1;
  }
}
