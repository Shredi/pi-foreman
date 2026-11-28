// A rejected review record is forgotten when the same run id is resumed and writes a valid record; the persisted rejected note keeps only known reason codes.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { latestCeremonyState } from "../planstate.ts";
import { launch, setup, tick } from "./_hsrig.ts";
import { bindingOf } from "./_verdict-rig.ts";

type Sent = { message: { customType: string; content: string } }[];
const REJ = "pi-foreman-review-record-rejected";

/** Launches a reviewer, leaves a bad record, ends the run as `failed` (or `completed`), then resumes the same run id and ends it with a valid PASS. */
async function scenario(t: Parameters<typeof setup>[0], firstStatus: "failed" | "completed") {
  const sent: Sent = [];
  const { a, w } = await setup(t, { world: { sent } });
  const l = await launch(a, "reviewer", "review item 1");
  assert.equal(l.blocked, null, String(l.blocked));
  const runId = `run-${l.id}`;
  const b = bindingOf(a.inputOf(l.id));
  assert.ok(b?.verdictDir);
  const file = path.join(b.verdictDir, "verdict.json");
  fs.writeFileSync(file, "{not json");
  const ok = firstStatus === "completed";
  a.endEvent({ runId, agent: "reviewer", success: ok, status: firstStatus, results: [{ agent: "reviewer", status: firstStatus, success: ok, output: "report" }] });
  await tick(300);
  // the same-id resume, as the foreman writes it
  const id = `k${l.id}r`;
  const input = { agent: "reviewer", task: "continue", action: "resume", id: runId };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const res = (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { block?: boolean; reason?: string } | undefined;
  assert.ok(!res?.block, String(res?.reason));
  await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId }, content: [{ type: "text", text: "started" }], isError: false });
  const before = sent.filter((m) => m.message.customType === REJ).length;
  fs.writeFileSync(file, JSON.stringify({ v: 1, launchId: b.launchId, verdict: "pass", items: [], findings: [], at: new Date().toISOString() }));
  a.endEvent({ runId, agent: "reviewer", success: true, status: "completed", results: [{ agent: "reviewer", status: "completed", success: true, output: "report" }] });
  await tick(300);
  return { w, sent, before };
}

test("a failed run with a bad record, resumed under the same id with a valid PASS: no rejected message, the PASS counts", async (t) => {
  const { w, sent, before } = await scenario(t, "failed");
  assert.equal(sent.filter((m) => m.message.customType === REJ).length, before, JSON.stringify(sent.map((m) => m.message.content)) + "no new rejected message after the resume");
  const events = await w.traceEvents();
  assert.ok(events.some((e) => e.event === "review_done" && e.decision === "pass"));
});

test("a completed run with a rejected record, resumed under the same id with a valid PASS: the record counts", async (t) => {
  const { w, sent, before } = await scenario(t, "completed");
  assert.equal(before, 1, "the first end sent the message");
  assert.equal(sent.filter((m) => m.message.customType === REJ).length, 1, "no second message");
  const events = await w.traceEvents();
  assert.ok(events.some((e) => e.event === "review_done" && e.decision === "pass"), JSON.stringify(events.filter((e) => String(e.event).startsWith("review")).map((e) => [e.event, e.decision])));
});

test("the persisted rejected note keeps a known reason and a short run id, and drops an unknown reason or a long run id", () => {
  const entry = (rejected: unknown) => [{ type: "custom", customType: "pi-foreman-ceremony-state", data: { v: 1, gate: { steps: { builder: 0, reviewer: 0 }, reviewGate: { last: "none", revised: false, rejected }, passMark: null } } }];
  const note = (rejected: unknown) => (latestCeremonyState(entry(rejected)) as { gate?: { reviewGate: { rejected?: unknown } } } | null)?.gate?.reviewGate.rejected;
  assert.deepEqual(note({ runId: "run-abc", reason: "schema" }), { runId: "run-abc", reason: "schema" });
  assert.equal(note({ runId: "run-abc", reason: "made up" }), undefined);
  assert.equal(note({ runId: "r".repeat(200), reason: "schema" }), undefined);
});
