// foreman_worktree_add runs npm ci (up to 540 s): its call cap covers that, the other safe ops keep 120 s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerSafeOps, SAFE_OP_TIMEOUT_MS, WORKTREE_ADD_TIMEOUT_MS } from "../safeops.ts";
import type { SafeOpsSession } from "../safeops.ts";
import type { Spawner } from "../spawn.ts";

type Tool = { name: string; execute: (...a: unknown[]) => Promise<unknown> };

test("worktree_add gets a cap above the 540 s install timeout; copy keeps the default", async () => {
  const tools = new Map<string, Tool>();
  const seen: { op: string; timeoutMs?: number }[] = [];
  const spawner: Spawner = async (_c, _a, o) => {
    seen.push({ op: JSON.parse(o.input ?? "{}").op, timeoutMs: o.timeoutMs });
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  const session: SafeOpsSession = { python: "/py", isChild: false, opsConfig: {}, trace: () => undefined };
  registerSafeOps({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, { isChild: false, session: async () => session, script: "/x.py", spawner, env: () => ({}) });
  await tools.get("foreman_worktree_add")!.execute("1", { name: "w" }, undefined, undefined, { cwd: "/ws" });
  await tools.get("foreman_copy")!.execute("2", { src: "a", dst: "b" }, undefined, undefined, { cwd: "/ws" });
  assert.ok(WORKTREE_ADD_TIMEOUT_MS > 540_000);
  assert.equal(seen.find((x) => x.op === "worktree_add")?.timeoutMs, WORKTREE_ADD_TIMEOUT_MS);
  assert.equal(seen.find((x) => x.op === "copy")?.timeoutMs, SAFE_OP_TIMEOUT_MS);
});
