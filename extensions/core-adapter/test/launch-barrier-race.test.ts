// Every launch kind waits for a run end still being recorded (one shared barrier in the subagent tool_call handler): with a slow checkout lookup
// a high-stakes FAIL lands in the state before the launch reads it or counts as a revision.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, persisted, type Rig } from "./_hsrig.ts";

type Case = { kind: string; input: (task: string) => Record<string, unknown>; revises: boolean; prepare?: boolean };
const entry = (agent: string, task: string) => ({ agent, task });
const cases: Case[] = [
  { kind: "builder", input: (t) => entry("builder", t), revises: true },
  { kind: "builder tasks", input: (t) => ({ tasks: [entry("builder", t)] }), revises: true },
  { kind: "builder chain", input: (t) => ({ chain: [entry("builder", t)] }), revises: true },
  { kind: "reviewer item", input: (t) => entry("reviewer", `[item] ${t}`), revises: false },
  { kind: "reviewer pre-pr", input: (t) => entry("reviewer", `[pre-pr] ${t}`), revises: false },
  { kind: "reviewer second-opinion", input: (t) => entry("reviewer", `[second-opinion] ${t}`), revises: false },
  { kind: "reviewer high-stakes", input: (t) => entry("reviewer", `[high-stakes] ${t}`), revises: false },
  { kind: "reviewer plan-review", input: (t) => entry("reviewer", `[plan-review] ${t}`), revises: false },
  { kind: "explorer", input: (t) => entry("explorer", t), revises: false },
  { kind: "resume", input: () => ({ action: "resume", id: "run-seed", task: "go on" }), revises: false },
];

const lag = (t: Parameters<typeof setup>[0]) => {
  const orig = cp.execFile;
  let held = false;
  (cp as unknown as { execFile: unknown }).execFile = (...args: unknown[]): unknown => {
    const list = args[1];
    if (!held && args[0] === "git" && Array.isArray(list) && list.join(" ") === "rev-parse --show-toplevel") {
      held = true;
      const cb = args[args.length - 1] as (...r: unknown[]) => void;
      args[args.length - 1] = (...r: unknown[]) => setTimeout(() => cb(...r), 800);
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  return () => held;
};

for (const c of cases) {
  test(`a ${c.kind} launch waits for a high-stakes FAIL still being recorded`, async (t) => {
    const { w, a } = await setup(t);
    await build(a, {}, w.project);
    const hs = await launch(a as Rig, "reviewer", "[high-stakes] review the whole change", { cwd: w.project });
    assert.equal(hs.blocked, null);
    const held = lag(t);
    a.endRunAs(hs.id, "reviewer", "1. FAIL a\nOverall verdict: FAIL", w.project);
    await new Promise((resolve) => setImmediate(resolve));
    const id = `k${Math.random().toString(36).slice(2, 8)}`;
    const input = c.input("fix item 1");
    await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
    const res = (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { block?: boolean } | undefined;
    // whatever the launch's own verdict (a refusal reads the same state), the FAIL has landed when the handler returns
    const lastRun = (): { verdict?: string; revised?: boolean } | undefined => (w.ceremonyEntries().at(-1)?.data as { highStakes?: { runs?: { verdict?: string; revised?: boolean }[] } } | undefined)?.highStakes?.runs?.at(-1);
    const state = lastRun();
    assert.equal(held(), true);
    assert.equal(state?.verdict, "fail", `the FAIL is recorded before the ${c.kind} launch returns (blocked: ${String(res?.block)})`);
    if (c.revises) {
      assert.notEqual(res?.block, true, "the valid builder launch is admitted");
      await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false });
      await persisted(w, (s) => s?.runs?.at(-1)?.revised === true);
      assert.equal(lastRun()?.revised, true);
    }
  });
}
