import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { flattenSubagentToolOptions } from "../../../node_modules/pi-subagents/src/extension/subagent-options.js";
import { buildRevivedAsyncTask } from "../../../node_modules/pi-subagents/src/runs/background/async-resume.js";
import { createSubagentExecutor } from "../../../node_modules/pi-subagents/src/runs/foreground/subagent-executor.js";
import { checkVerdictCall, ITEMS_FILE, MAX_ITEMS, readItemsSidecar } from "../verdict.ts";
import { world } from "./_r46world.ts";
import { endWith, type Rig } from "./_hsrig.ts";
import { bindingOf } from "./_verdict-rig.ts";

const HEADER = "# Ledger: x\nTier: standard\n\n";
const LEDGER = `${HEADER}- [ ] 2. second\n- [ ] 4. fourth\n`;
const MISSING = /scope could not be stored.*earlier stored list.*first-launch binding.*`items`.*within the limit/s;
const FOLLOW_UP = "Check my changes.";

async function firstReview(t: Parameters<typeof world>[0], fail: boolean) {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  const first = await a.agentLaunch("reviewer", "Review items 2 and 4.");
  assert.equal(first.blocked, null);
  const dir = bindingOf(a.inputOf(first.id))!.verdictDir!;
  if (fail) {
    const output = "Overall verdict: FAIL\n2. FAIL: second is wrong\n4. PASS: fourth is sound\n";
    await endWith(a, { ...first, task: "Review items 2 and 4." }, "reviewer", output, () => a.endRunAs(first.id, "reviewer", output));
  } else {
    await a.endRunAs(first.id, "reviewer", "stopped before a verdict");
  }
  return { a, dir, target: `run-${first.id}` };
}

async function callResume(a: Rig, target: string, args: Record<string, unknown> = { message: FOLLOW_UP }) {
  const id = "resume-notice";
  const input: Record<string, unknown> = { action: "resume", id: target, ...args };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const res = (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { block?: boolean; reason?: string } | undefined;
  assert.equal(res?.block, undefined, res?.reason);
  return { input, async receipt() {
    const result = (await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false })) as { content?: { text: string }[] } | undefined;
    return (result?.content ?? []).map((c) => c.text).join("\n");
  } };
}

test("resume after a FAIL announces only item 2 in the message, child prompt and receipt", async (t) => {
  const { a, dir, target } = await firstReview(t, true);
  const r = await callResume(a, target);
  assert.deepEqual(readItemsSidecar(dir), [2]);
  const line = "Your items for this resumed review: 2.";
  assert.equal(r.input.message, `${FOLLOW_UP}\n\n${line}`);
  const followUp = flattenSubagentToolOptions(r.input).message!;
  const prompt = buildRevivedAsyncTask({ kind: "revive", state: "complete", index: 0, runId: target, agent: "reviewer" }, followUp.trim());
  assert.ok(prompt.endsWith(`Follow-up:\n${FOLLOW_UP}\n\n${line}`));
  const receipt = await r.receipt();
  assert.ok(receipt.includes(line));
  assert.match(receipt, /`items`.*other open items/);
});

test("explicit resume items widen the announced scope to 2 and 4 and accept a verdict on 4", async (t) => {
  const { a, dir, target } = await firstReview(t, true);
  const r = await callResume(a, target, { items: [2, 4], message: FOLLOW_UP });
  const scope = readItemsSidecar(dir);
  assert.deepEqual(scope, [2, 4]);
  assert.ok("call" in checkVerdictCall({ verdict: "pass", items: [{ id: 4, result: "pass" }] }, scope));
  const line = "Your items for this resumed review: 2, 4.";
  assert.equal(r.input.message, `${FOLLOW_UP}\n\n${line}`);
  assert.ok((await r.receipt()).includes(line));
});

test("a failed sidecar write adds no message line and explains the fallback in the receipt", async (t) => {
  const { a, dir, target } = await firstReview(t, false);
  fs.mkdirSync(path.join(dir, ITEMS_FILE)); // a fake obstacle: atomic rename cannot replace this directory
  const r = await callResume(a, target);
  assert.equal(readItemsSidecar(dir), null);
  assert.equal(r.input.message, FOLLOW_UP);
  assert.match(await r.receipt(), MISSING);
});

test("an oversized sidecar that cannot read back adds no message line and explains the fallback", async (t) => {
  const { a, dir, target } = await firstReview(t, false);
  await a.writeLedger(HEADER + Array.from({ length: MAX_ITEMS + 1 }, (_, i) => `- [ ] ${i + 1}. item\n`).join(""));
  const r = await callResume(a, target);
  assert.ok(fs.existsSync(path.join(dir, ITEMS_FILE)), "the write succeeded but the reader rejects the size");
  assert.equal(readItemsSidecar(dir), null);
  assert.equal(r.input.message, FOLLOW_UP);
  assert.match(await r.receipt(), MISSING);
});

for (const [label, args] of [["absent", {}], ["blank", { message: " \t" }], ["null placeholder", { message: "null" }]] as const) {
  test(`reviewer resume leaves ${label} guidance unchanged and the executor still refuses`, async (t) => {
    const { a, target } = await firstReview(t, false);
    const r = await callResume(a, target, args);
    assert.equal(r.input.message, "message" in args ? args.message : undefined);
    const executor = createSubagentExecutor({ config: {}, state: {} } as unknown as Parameters<typeof createSubagentExecutor>[0]);
    const ctx = a.ctx as unknown as Parameters<typeof executor.executePublic>[4];
    const result = await executor.executePublic("resume", flattenSubagentToolOptions(r.input), new AbortController().signal, undefined, ctx);
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: "action='resume' requires message." }]);
  });
}
