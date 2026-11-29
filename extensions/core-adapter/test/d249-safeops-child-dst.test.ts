// D249: a child's foreman_copy sends its own scratch and kept out dirs as top-level `dstRoots`; the foreman's copy and any move send none.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerSafeOps } from "../safeops.ts";
import type { SafeOpsSession } from "../safeops.ts";
import type { Spawner } from "../spawn.ts";

type Tool = { name: string; execute: (...a: unknown[]) => Promise<unknown> };

function setup(child: boolean) {
  const tools = new Map<string, Tool>();
  const inputs: Record<string, unknown>[] = [];
  const spawner: Spawner = async (_c, _a, o) => {
    inputs.push(JSON.parse(o.input ?? "{}"));
    return { code: 0, stdout: JSON.stringify({ ok: true, action: "x" }) + "\n", stderr: "", timedOut: false };
  };
  const session: SafeOpsSession = { python: "/py", isChild: child, opsConfig: {}, trace: () => {} };
  registerSafeOps({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, {
    isChild: child,
    session: async () => session,
    script: "/s.py",
    spawner,
    env: () => ({}),
    childDstRoots: () => ["/tmp/scratch-a", "/tmp/out-a"],
  });
  const call = (name: string, params: Record<string, unknown>) => tools.get(name)!.execute("id", params, undefined, undefined, { cwd: "/ws" });
  return { call, inputs };
}

test("D249: a child's copy sends its scratch and out dirs as dstRoots", async () => {
  const { call, inputs } = setup(true);
  await call("foreman_copy", { src: "a", dst: "/tmp/scratch-a/b", dstRoots: ["/etc"] });
  assert.deepEqual(inputs[0].dstRoots, ["/tmp/scratch-a", "/tmp/out-a"]);
  assert.deepEqual((inputs[0].args as { dstRoots?: string[] }).dstRoots, ["/etc"]); // stays in args, where safe_ops.py ignores it
});

test("D249: the foreman's copy and a child's move send no dstRoots", async () => {
  const f = setup(false);
  await f.call("foreman_copy", { src: "a", dst: "b" });
  assert.equal("dstRoots" in f.inputs[0], false);
  const c = setup(true);
  await c.call("foreman_move", { src: "a", dst: "b" });
  assert.equal("dstRoots" in c.inputs[0], false);
});
