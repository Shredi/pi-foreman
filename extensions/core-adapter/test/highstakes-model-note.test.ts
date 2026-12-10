// The launch answer of a [high-stakes] review names the replacement when the launch named another model; it says nothing when no model was named or none was replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build, MODEL, setup } from "./_hsrig.ts";
import type { Rig } from "./_hsrig.ts";

/** A [high-stakes] launch as the harness sees it; returns the text the launch result carries. */
async function answer(a: Rig, extra: Record<string, unknown>): Promise<string> {
  const id = `m${Math.random().toString(36).slice(2, 8)}`;
  const input: Record<string, unknown> = { agent: "reviewer", task: "[high-stakes] review the change", ...extra };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const res = (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { block?: boolean; reason?: string } | undefined;
  assert.ok(!res?.block, res?.reason);
  const out = (await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false })) as { content?: { text?: string }[] } | undefined;
  return (out?.content ?? []).map((c) => c.text ?? "").join("\n");
}

const built = async (t: Parameters<typeof setup>[0]) => {
  const { a, w } = await setup(t);
  await build(a, {}, w.project);
  return a;
};

test("a high-stakes launch that named another model: the answer says what runs and what was requested", async (t) => {
  const text = await answer(await built(t), { model: "fake/other" });
  assert.match(text, new RegExp(`pi-foreman: high-stakes review runs on ${MODEL}[^,\\n]*, not the requested fake/other\\.`));
});

test("a high-stakes launch that named no model: no replacement line", async (t) => {
  assert.doesNotMatch(await answer(await built(t), {}), /not the requested/);
});
