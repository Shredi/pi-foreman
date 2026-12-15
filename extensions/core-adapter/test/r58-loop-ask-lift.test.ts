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

const answered = { answers: [{ questionIndex: 0, question: "How to go on?", kind: "option", answer: "retry" }], cancelled: false };
const end = (a: Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>, details: unknown, opts: { isError?: boolean; toolName?: string } = {}) =>
  a.fire("tool_execution_end", { toolName: opts.toolName ?? "ask_user_question", toolCallId: "q1", result: { content: [{ type: "text", text: "x" }], details }, isError: opts.isError ?? false });

test("a cancelled, no-UI, error or empty answer and unrelated tool results reset nothing (adapter events); launches stay permitted and the comparison survives", async (t) => {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const w = world(t, { sent, ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const fail = async (text: string) => {
    const r = await a.reviewLaunch();
    assert.equal(r.blocked, null);
    a.endRunRecord(r.id, { verdict: "fail", findings: [{ kind: "defect", text }] });
  };
  await fail("before events");
  await end(a, { answers: [], cancelled: true });
  await end(a, { answers: [], cancelled: true, error: "no_ui" });
  await end(a, { ...answered, cancelled: true });
  await end(a, answered, { isError: true });
  await end(a, { answers: [], cancelled: false });
  await end(a, answered, { toolName: "intercom" });
  await end(a, answered, { toolName: "contact_supervisor" });
  assert.equal(await a.launch("builder"), undefined);
  assert.equal((await w.traceEvents()).filter((r) => r.event === "cap_reset").length, 0);
  await fail("after events");
  const [hint] = sent.filter(({ message }) => message.customType === "pi-foreman-review-comparison");
  assert.ok(hint, "the comparison was not reset");
  assert.match(hint.message.content, /before events[\s\S]*after events/);
});
