// A clear whose `sentence` key is present but malformed or unknown counts as a cite: on a never-cover label it is voided (owner, `sentence_void:<label>`, not cached).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Classifier } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";

const A1 = { id: "A1", text: "Doing this is fine.", hash: "11111111" };
const callOf = (label: string, extra: Partial<JudgeCall> = {}): JudgeCall => ({ tool: "bash", payload: "do x", reason: `${label}: why`, kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", defaultBranch: "main", allow: [A1], ...extra });
function rig(reply: string) {
  let n = 0;
  const registry = { find: () => ({ id: "m" }), complete: async () => (n++, { content: [{ type: "text", text: reply }], stopReason: "stop", usage: { input: 1, output: 1 } }) };
  const traces: { decision: string; why?: string }[] = [];
  const c: ClassifierCtx = { registry: registry as never, config: { providers: { fake: { roles: { review: { model: "fake/m" } } } } }, provider: "fake", timeoutMs: 500, log: { file: "", record: () => "id" }, trace: (t) => traces.push(t) };
  return { c, traces, count: () => n };
}
const forms: unknown[] = ["a1", "A1, A2", "A1 and A2", ["A1"], "A1:", " A1", "A9", "sentence A1", 1, true, ""];

for (const f of forms) {
  const body = JSON.stringify({ verdict: "clear", reason: "ok", sentence: f });
  test(`a never-cover call with sentence ${JSON.stringify(f)} becomes owner, not cached`, async () => {
    const r = rig(body);
    const cl = new Classifier();
    const a = await cl.judge(callOf("danger-net-write"), r.c);
    assert.equal(a.clear, false);
    assert.equal((a as { cause: string }).cause, "owner");
    assert.match(a.reason, /^sentence_void:danger-net-write/);
    assert.equal(r.traces.at(-1)!.why, "sentence_void:danger-net-write");
    await cl.judge(callOf("danger-net-write"), r.c);
    assert.equal(r.count(), 2);
  });
  test(`an other label refuses a clear with sentence ${JSON.stringify(f)} that lacks lifts as invalid_verdict`, async () => {
    // the lifts-less form is now an invalid answer: one retry, then a refusal (see judge-lifts.test.ts)
    const r = rig(body);
    const a = await new Classifier().judge(callOf("danger-remote"), r.c);
    assert.equal(a.clear, false);
    assert.equal((a as { cause: string }).cause, "invalid_verdict");
    assert.equal(r.count(), 2);
  });
  test(`an other label keeps a clear with sentence ${JSON.stringify(f)} and a valid lifts as a plain clear`, async () => {
    const a = await new Classifier().judge(callOf("danger-remote"), rig(JSON.stringify({ verdict: "clear", reason: "ok", sentence: f, lifts: "outside-write" })).c);
    assert.equal(a.clear, true);
  });
}

test("a clear with no sentence key stays clear on a never-cover label; without sentences sent a stray key stays invalid", async () => {
  const a = await new Classifier().judge(callOf("danger-net-write"), rig('{"verdict":"clear","reason":"ok"}').c);
  assert.equal(a.clear, true);
  const b = await new Classifier().judge(callOf("danger-net-write", { allow: undefined }), rig('{"verdict":"clear","reason":"ok","sentence":"a1"}').c);
  assert.equal(b.clear, false);
  assert.equal((b as { cause: string }).cause, "invalid_verdict");
});
