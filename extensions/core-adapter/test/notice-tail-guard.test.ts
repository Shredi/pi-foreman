// D310: a turn started by a custom notice that the context filters drop never sends a request ending with an assistant message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stableNoticeFilter } from "../notices.ts";
import { r11Rig } from "./_r11rig.ts";

const notice = (runId: string, toolCallId: string) => ({
  role: "custom",
  customType: "subagent_control_notice",
  content: `Subagent needs attention: builder ${runId}`,
  display: true,
  details: { event: { type: "needs_attention", reason: "tool_open_threshold", runId, toolCallId, currentTool: "bash" } },
});
const user = { role: "user", content: "go" };
const assistant = { role: "assistant", content: "ok" };
type Ctx = { messages: Array<{ role: string }> } | undefined;

test("stableNoticeFilter: a dropped trailing notice after an assistant message stays; the verdict is stored as kept", () => {
  const memo = new Map<string, boolean>();
  const n = notice("r1", "c1");
  assert.deepEqual(stableNoticeFilter([user, assistant, n], [user, assistant], memo), null);
  assert.deepEqual([...memo.values()], [true]);
});

test("stableNoticeFilter: a dropped notice before a user message is still dropped", () => {
  const n = notice("r1", "c1");
  assert.deepEqual(stableNoticeFilter([user, assistant, n, user], [user, assistant, user], new Map()), [user, assistant, user]);
});

test("adapter: a repeated control notice as the turn trigger leaves the request ending with the notice", async (t) => {
  const r = await r11Rig(t, { default: "standard" });
  const input: Record<string, unknown> = { agent: "builder", task: "build" };
  const { id } = await r.launch(input);
  await r.started(id, input, "run-1");
  const first = notice("run-1", "tc1");
  const repeat = notice("run-1", "tc1");
  const sent = [user, first, assistant, repeat];
  const res = (await r.fire("context", { messages: structuredClone(sent) })) as Ctx;
  const out = res?.messages ?? sent;
  assert.notEqual(out[out.length - 1].role, "assistant");
  assert.deepEqual(out, sent);
  // a later request: the sent tail stays kept
  const later = (await r.fire("context", { messages: structuredClone([...sent, assistant, { role: "user", content: "next" }]) })) as Ctx;
  assert.deepEqual(later?.messages ?? [...sent, assistant, { role: "user", content: "next" }], [...sent, assistant, { role: "user", content: "next" }]);
});
