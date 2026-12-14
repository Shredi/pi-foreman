import { test } from "node:test";
import assert from "node:assert/strict";
import { world, type WorldOpts } from "./_r46world.ts";

test("dialog answers and completion wakes do not reset plan comparison", async (t) => {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const w = world(t, { sent, ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const fail = async (text: string) => {
    const r = await a.reviewLaunch();
    assert.equal(r.blocked, null);
    a.endRunRecord(r.id, { verdict: "fail", findings: [{ kind: "defect", text }] });
  };
  await fail("before answer");
  await a.fire("tool_execution_end", { toolName: "ask_user_question", toolCallId: "ask", isError: false,
    result: { details: { cancelled: false, answers: [{ question: "Proceed?", answer: "Yes" }] } } });
  await a.fire("message_end", { message: { role: "custom", customType: "subagent-notify", content: "child completion" } });
  await fail("after answer");
  const [hint] = sent.filter(({ message }) => message.customType === "pi-foreman-review-comparison");
  assert.ok(hint);
  assert.match(hint.message.content, /before answer[\s\S]*after answer/);
});
