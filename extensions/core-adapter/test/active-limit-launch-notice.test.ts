// The launch answer of a builder/reviewer launch names the work-time limit, that test time is not counted, and the hard end; a group launch names its later end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build, setup } from "./_hsrig.ts";
import type { Rig } from "./_hsrig.ts";

async function answer(a: Rig, input: Record<string, unknown>): Promise<string> {
  const id = `n${Math.random().toString(36).slice(2, 8)}`;
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const res = (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { block?: boolean; reason?: string } | undefined;
  assert.ok(!res?.block, res?.reason);
  const out = (await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false })) as { content?: { text?: string }[] } | undefined;
  return (out?.content ?? []).map((c) => c.text ?? "").join("\n");
}

test("a single builder launch answer carries the limit line; a tasks launch carries the group line", async (t) => {
  const { a, w } = await setup(t);
  await build(a, {}, w.project);
  const single = await answer(a, { agent: "builder", task: "do x" });
  assert.match(single, /pi-foreman: builder time limit \d+ min of active time \(test queue and test runs not counted\); hard end after \d+ min\./);
  const group = await answer(a, { tasks: [{ agent: "builder", task: "do x" }] });
  assert.match(group, /pi-foreman: tasks run ends after \d+ min \(limit \d+ min plus \d+ min room for test time; group helpers have no active-time check\)\./);
});
