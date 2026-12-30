import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { CEREMONY_ENTRY, latestCeremonyState } from "../planstate.ts";
import { openTrace, TRACE_FIELDS } from "../trace.ts";
import { end, launch, setup, traces, worktree } from "./_hsrig.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const hash = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 12);
const callIds = ["toolu_01aBcDeFgHiJkLmNoPqRsTuV", "toolu_01zYxWvUtSrQpOnMlKjIhGfE", "call_abcabcabcabcabcabcabcabc|fc_0123456789abcdef01234567"];
type Rig = Awaited<ReturnType<typeof r11Rig>>;

async function call(a: Rig, id: string, input: Record<string, unknown>) {
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  return a.fire("tool_call", { toolName: "subagent", toolCallId: id, input });
}

test("launch_sizing names the final model and level of builders and non-builders", async (t) => {
  const a = await r11Rig(t, { default: "standard" }, { ...reviewAllowOpts(), config: { providers: { fake: { roles: {
    builder: { model: ["fake/builder", "fake/strong:high"] },
    explorer: { model: ["fake/explorer", "fake/strong-explorer:medium"] },
    reviewer: { model: "fake/reviewer" },
  } } } } });
  const undeclaredId = "fieldless-launch";
  const inputs = [
    { agent: "builder", task: "ordinary change without sizing fields" },
    { agent: "builder", task: "make the change", risk: ["guard"] },
    { agent: "explorer", task: "[research] inspect the change", size: { files: ["example.ts"] } },
    { agent: "builder", task: "ordinary change", risk: [] },
  ];
  const ids = [undeclaredId, ...callIds];
  for (const [i, input] of inputs.entries()) assert.equal(await call(a, ids[i], input), undefined);
  assert.deepEqual(a.events("launch_sizing").map(({ role, model, callId, rung, floor, picked, rule }) => [role, model, callId, rung, floor, picked, rule]), [
    ["builder", "fake/builder", hash(undeclaredId), "default", undefined, "harness", "undeclared"],
    ["builder", "fake/strong:high", hash(callIds[0]), "strong", "risk", "harness", "risk_strong"],
    ["explorer", "fake/strong-explorer:medium", hash(callIds[1]), "strong", "research", "harness", "not_builder"],
    ["builder", "fake/builder", hash(callIds[2]), "default", undefined, "harness", "small"],
  ]);
});

test("launch_bound names only successful single new launches in the main session", async (t) => {
  const a = await r11Rig(t, { default: "standard" }, reviewAllowOpts());
  const input = { agent: "builder", task: "make the change" };
  const runId = randomUUID();
  assert.equal(await call(a, callIds[0], input), undefined);
  await a.started(callIds[0], input, runId);
  const failed = { agent: "builder", task: "launch fails" };
  assert.equal(await call(a, callIds[1], failed), undefined);
  await a.fire("tool_result", { toolName: "subagent", toolCallId: callIds[1], input: failed, details: { runId: randomUUID() }, content: [{ type: "text", text: "launch failed" }], isError: true });
  assert.match(JSON.stringify(await call(a, callIds[2], { agent: "builder", task: "refused", risk: ["not-a-risk"] })), /sizing_invalid/);
  const explorer = { agent: "explorer", task: "inspect the change" };
  const asyncId = randomUUID();
  assert.equal(await call(a, "async-receipt", explorer), undefined);
  await a.fire("tool_result", { toolName: "subagent", toolCallId: "async-receipt", input: explorer, details: { asyncId }, content: [{ type: "text", text: "started" }], isError: false });
  for (const [i, other] of [
    { action: "resume", id: runId, task: "continue" },
    { tasks: [{ agent: "builder", task: "first" }, { agent: "builder", task: "second" }] },
    { chain: [{ agent: "builder", task: "group step" }] },
    { agent: "builder", task: "workflow result", workflow: "group" },
  ].entries()) await a.started(`excluded-${i}`, other, randomUUID());
  assert.deepEqual(a.events("launch_bound").map((r) => [r.callId, r.runId]), [[hash(callIds[0]), runId], [hash("async-receipt"), asyncId]]);
  const child = await r11Rig(t, { default: "standard" }, { ...reviewAllowOpts(), child: true });
  await child.started(callIds[0], { agent: "explorer", task: "look" }, randomUUID());
  assert.deepEqual(child.events("launch_bound"), []);
});

async function finish(a: Rig, input: Record<string, unknown>, completed = true): Promise<string> {
  const { id, res } = await a.launch(input);
  assert.equal(res, undefined);
  const runId = randomUUID();
  await a.started(id, input, runId);
  if (input.agent === "reviewer") assert.equal(a.record(runId, { verdict: "pass" }), true);
  const status = completed ? "completed" : "failed";
  a.end({ runId, agent: input.agent, success: completed, status, results: [{ agent: input.agent, success: completed, status }] });
  return runId;
}

test("builder completion saves model and run id together; old state restores with unknown id", async (t) => {
  const base = reviewAllowOpts();
  const entries: { type: string; customType: string; data: unknown }[] = [];
  const sessionManager = { getSessionId: () => process.env.PI_INTERCOM_SESSION_ID ?? "", getSessionFile: () => undefined, getEntries: () => entries, getBranch: () => entries };
  const a = await r11Rig(t, { default: "standard" }, { ...base, config: { providers: { fake: { roles: { builder: { model: ["fake/builder:medium", "fake/builder:high"] }, reviewer: { model: "fake/reviewer" } } } } }, ctx: { ...base.ctx, sessionManager }, piExtra: {
    appendEntry: (customType: string, data: unknown) => { entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) }); },
  } });
  const root = fs.realpathSync(a.project);
  const saved = () => latestCeremonyState(entries);
  const first = await finish(a, { agent: "builder", task: "first change", model: "fake/builder:medium" });
  assert.deepEqual([saved()?.builderModels?.[root], saved()?.builderRunIds], ["fake/builder:medium", { [root]: first }]);
  await finish(a, { agent: "builder", task: "failed change", model: "fake/builder:high" }, false);
  assert.deepEqual(saved()?.builderRunIds, { [root]: first });
  const later = await finish(a, { agent: "builder", task: "later change", model: "fake/builder:high" });
  assert.deepEqual([saved()?.builderModels?.[root], saved()?.builderRunIds], ["fake/builder:high", { [root]: later }]);
  await a.fire("session_shutdown", { reason: "reload" });
  await a.restart();
  const reviewed = await finish(a, { agent: "reviewer", task: "review the latest change" });
  assert.equal(a.events("review_done").find((r) => r.runId === reviewed)?.builderRunId, later);
  await a.fire("session_shutdown", { reason: "reload" });
  const legacy = { v: 1, builderModels: { [root]: "fake/builder" } };
  entries.push({ type: "custom", customType: CEREMONY_ENTRY, data: legacy });
  assert.deepEqual(saved()?.builderModels, legacy.builderModels);
  assert.equal(saved()?.builderRunIds, undefined);
  await a.restart();
  const unknown = await finish(a, { agent: "reviewer", task: "[second-opinion] review again" });
  const done = a.events("review_done").find((r) => r.runId === unknown);
  assert.equal(done?.decision, "pass");
  assert.ok(!Object.hasOwn(done, "builderRunId"));
});

test("review_done uses the judged checkout and omits the builder id for another checkout", async (t) => {
  const { a, w } = await setup(t, { ceremony: { requireTriage: false } });
  const other = worktree(w, "other");
  w.state.answer = "allow once";
  const builder = await launch(a, "builder", "make the change");
  assert.equal(builder.blocked, null);
  await end(a, builder, "builder", "done");
  const unrelated = await launch(a, "reviewer", "[second-opinion] review the other change", { cwd: other });
  assert.equal(unrelated.blocked, null);
  await end(a, unrelated, "reviewer", "Overall verdict: PASS", other);
  const related = await launch(a, "reviewer", "[second-opinion] review the change here");
  assert.equal(related.blocked, null);
  await end(a, related, "reviewer", "Overall verdict: PASS");
  assert.deepEqual((await traces(w, "review_done")).map(({ runId, decision, builderRunId }) => [runId, decision, builderRunId]), [
    [`run-${unrelated.id}`, "pass", undefined], [`run-${related.id}`, "pass", `run-${builder.id}`],
  ]);
});

test("the trace file preserves model, three provider-shaped call hashes and the builder UUID without extending pinned fields", async (t) => {
  const a = await r11Rig(t);
  const writer = openTrace({ enabled: true, dir: undefined, sessionId: "model-identities", stateDir: a.project })!;
  const builderRunId = randomUUID();
  const model = "provider/id:level";
  for (const id of callIds) writer.emit({ event: "launch_sizing", model, callId: hash(id), rawCallId: id, entry: model });
  writer.emit({ event: "review_done", runId: randomUUID(), builderRunId });
  const rows = fs.readFileSync(writer.file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(rows.slice(0, 3).map((r) => [r.model, r.callId, r.rawCallId, r.entry]), callIds.map((id) => [model, hash(id), undefined, "[path]"]));
  assert.equal(new Set(rows.slice(0, 3).map((r) => r.callId)).size, 3);
  assert.equal(rows[3].builderRunId, builderRunId);
  assert.ok(!TRACE_FIELDS.some((field: string) => ["callId", "builderRunId"].includes(field)));
});
