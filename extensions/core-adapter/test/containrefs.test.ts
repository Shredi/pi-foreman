// Ledger worktree-containment, part 2: the refs foreman_worktree_remove may find a worktree's HEAD in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { containRefsOf } from "../containrefs.ts";
import type { ReviewGates } from "../reviewgates.ts";
import { registerSafeOps } from "../safeops.ts";

const UP = new Map([["/a", "refs/remotes/origin/a"], ["/b", "refs/remotes/origin/b"], ["/c", "refs/heads/local"]]);
const git = async (dir: string, args: string[]) => (args.includes("@{upstream}") ? (UP.get(dir) ?? null) : null);
const gates: ReviewGates = {
  "/a": { last: "pass", revised: false },
  "/b": { last: "pass", revised: true },
  "/c": { last: "pass", revised: false },
  "": { last: "pass", revised: false },
};

test("containRefsOf: the upstream of a standing checkout only, a non-remote ref and the session-wide key left out", async () => {
  assert.deepEqual(await containRefsOf(gates, [], git), ["refs/remotes/origin/a"]);
});

test("containRefsOf: push records resolve to refs/remotes/<remote>/<name>, without duplicates", async () => {
  const pushed = [{ name: "round", cwd: "/x", remote: "origin", at: 1 }, { name: "a", cwd: "/a", remote: "origin", at: 2 }];
  assert.deepEqual(await containRefsOf(gates, pushed, git), ["refs/remotes/origin/a", "refs/remotes/origin/round"]);
  assert.deepEqual(await containRefsOf({}, pushed.slice(0, 1), git), ["refs/remotes/origin/round"]);
});

test("safeops: containRefs travel as a top-level request key after a not_merged refusal, only for worktree_remove", async () => {
  const inputs: string[] = [];
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<unknown> }>();
  let first = true;
  registerSafeOps({ registerTool: (t: never) => void tools.set((t as { name: string }).name, t) } as never, {
    isChild: false,
    session: async () => ({ python: "py", isChild: false, opsConfig: {}, trace: () => {} }),
    script: "safe_ops.py",
    env: () => ({}),
    spawner: (async (_cmd: string, _argv: string[], o: { input: string }) => {
      inputs.push(o.input);
      const out = first ? { ok: false, precondition: "not_merged", message: "not merged" } : { ok: true, action: "worktree_remove" };
      first = false;
      return { code: 0, stdout: JSON.stringify(out), stderr: "", timedOut: false };
    }) as never,
    containRefs: async () => ["refs/remotes/origin/a"],
  });
  await tools.get("foreman_worktree_remove")!.execute("id", { path: "wt" }, undefined, undefined, { cwd: "/ws" });
  assert.equal(inputs.length, 2);
  assert.equal("containRefs" in JSON.parse(inputs[0]), false);
  assert.deepEqual(JSON.parse(inputs[1]).containRefs, ["refs/remotes/origin/a"]);
  assert.deepEqual(JSON.parse(inputs[1]).args, { path: "wt" });
});

test("containRefsOf: push records with revision syntax or invalid branch characters are dropped", async () => {
  const bad = ["round@{1}", "a..b", "a^0", "a~1", "a:b", "a b", "-x", "a\tb", "x/", "x.lock"];
  const pushed = [...bad.map((name) => ({ name, cwd: "/x", remote: "origin", at: 1 })), { name: "ok/feat-1", cwd: "/x", remote: "o@{1}", at: 1 }, { name: "ok/feat-1", cwd: "/x", remote: "origin", at: 1 }];
  assert.deepEqual(await containRefsOf({}, pushed, git), ["refs/remotes/origin/ok/feat-1"]);
});
