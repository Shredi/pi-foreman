import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveEffectiveSubagentModel, resolveModelSelection } from "../../../node_modules/pi-subagents/src/runs/shared/model-resolution.js";
import { traces } from "./_hsrig.ts";
import { A, B, FIRST, HIGH, LOGIN, LIMIT, MID, call, finish, fixture, ranked, start, workflowEnd } from "./_skiprig.ts";

for (const [role, error] of [["builder", LIMIT], ["explorer", LOGIN]] as const) test(`${role} outage skips an ordinary entry and feeds reviewer picks`, async (t) => {
  const { a, file, w } = await fixture(t);
  const first = await start(a, role, A);
  assert.match(first.receipt, new RegExp(`launched ${role} on example/quick:low \\(strong; picked by harness\\)\\.`));
  finish(a, first.id, role, file, error, A);
  const next = await start(a, role, B);
  assert.match(next.receipt, /skipped example\/quick:low \((?:usage limit|login)\)/);
  assert.doesNotMatch(String(next.input.task), /previous .* run.*stopped/);
  assert.deepEqual(await traces(w, "rung_up"), []);
  await start(a, "reviewer", "alternate/review");
});

test("ordinary fallback retries the first noted entry; explicit picks keep their model and refusals", async (t) => {
  const { a, file } = await fixture(t, { list: ranked });
  for (const [pick, error] of [[A, LIMIT], [B, LOGIN], [FIRST, LIMIT]] as const) finish(a, (await start(a, "builder", pick, { model: pick })).id, "builder", file, error, pick);
  const retry = await start(a, "builder", A);
  assert.match(retry.receipt, /retrying example\/quick:low.*usage limit.*all eligible entries/);
  const explicit = await start(a, "builder", B, { model: "alternate/quick" });
  assert.match(explicit.receipt, /picked alternate\/quick:low despite.*login/);
  assert.match((await start(a, "builder", undefined, { risk: ["parser"], model: A, reason: "try" })).blocked ?? "", /\[model_below_floor\]/);
  assert.match((await start(a, "builder", undefined, { model: "another/other" })).blocked ?? "", /\[model_off_list\]/);
});

test("risk floors search backward through three strong entries and never drop below the floor", async (t) => {
  const { a, file } = await fixture(t, { list: ranked, catalog: [] });
  const risk = () => ({ risk: ["parser"] });
  finish(a, (await start(a, "builder", HIGH, risk())).id, "builder", file, LIMIT, HIGH);
  const next = await start(a, "builder", MID, risk());
  assert.match(next.receipt, /skipped example\/deep:high \(usage limit\)/);
  finish(a, next.id, "builder", file, LOGIN, MID);
  const third = await start(a, "builder", FIRST, risk());
  assert.match(third.receipt, /skipped example\/deep:high \(usage limit\), alternate\/deep:high \(login\)/);
  finish(a, third.id, "builder", file, LIMIT, FIRST);
  const retry = await start(a, "builder", HIGH, risk());
  assert.match(retry.receipt, /retrying example\/deep:high.*all eligible entries/);
  await start(a, "builder", A, { risk: [] }); // Earlier entries are clear; the floor did not fall through to them.
});

test("one-entry risk floor retries its noted strong entry", async (t) => {
  const { a, file } = await fixture(t, { list: [HIGH] });
  finish(a, (await start(a, "builder", HIGH)).id, "builder", file, LOGIN, HIGH);
  const retry = await start(a, "builder", HIGH, { risk: ["guard"] });
  assert.match(retry.receipt, /retrying example\/deep:high.*login/);
  assert.match(retry.receipt, /strong: risk guard/);
});

test("shared notes clear on a routed child success and on a changed child role map; duplicates stay cleared", async (t) => {
  const { a, file } = await fixture(t);
  const failed = await start(a, "reviewer", "example/review");
  finish(a, failed.id, "reviewer", file, LOGIN, "example/review");
  await start(a, "builder", B);
  const succeeded = await start(a, "explorer", B);
  finish(a, succeeded.id, "explorer", file, null, A, {}, "alternate/quick");
  finish(a, failed.id, "reviewer", file, LOGIN, "example/review");
  await start(a, "reviewer", "example/review");
  const builder = await start(a, "builder", A);
  finish(a, builder.id, "builder", file, LIMIT, A);
  await start(a, "reviewer", "alternate/review");
  a.ctx.model.provider = "mirror";
  await start(a, "builder", B);
  a.ctx.model.provider = "switcher";
  await start(a, "builder", A);
  finish(a, builder.id, "builder", file, LIMIT, A);
  await start(a, "reviewer", "example/review");
});

test("loose child entries only match their own note; exact siblings use the provider note", async (t) => {
  const list = ["route/auto", "example/loose", A, B];
  const { a, file } = await fixture(t, { list, catalog: [A, B] });
  finish(a, (await start(a, "explorer", "route/auto")).id, "explorer", file, LOGIN, A, {}, "route/auto");
  const loose = await start(a, "builder", "example/loose");
  assert.match(loose.receipt, /skipped route\/auto \(login\)/);
  finish(a, loose.id, "builder", file, LOGIN, A, {}, "example/loose");
  const other = await start(a, "explorer", B);
  assert.match(other.receipt, /skipped route\/auto \(login\), example\/loose \(login\), example\/quick:low \(login\)/);
});

test("a group failure uses the written entry, not the routed model", async (t) => {
  const list = ["route/auto", B];
  const { a, file } = await fixture(t, { list });
  const group = await call(a, { tasks: [{ agent: "explorer", task: "Inspect." }] }, ["route/auto"]);
  // subagent-executor.js: emitWorkflowAwaitedChildComplete publishes a different run id and no results.
  const parentWorkflowRunId = `run-${group.id}`;
  a.endEvent({ id: "inner", runId: "inner", parentWorkflowRunId, agent: "explorer", mode: "single", success: false,
    state: "failed", triggerTurn: false, awaitedByWorkflow: true });
  await start(a, "explorer", "route/auto");
  const end = workflowEnd(parentWorkflowRunId, file, [{ key: "task-1", agent: "explorer", actual: A, error: LIMIT }]);
  a.endEvent(end);
  await start(a, "explorer", B);
  a.endEvent(end);
  await start(a, "explorer", B);
});

for (const resumed of [false, true]) test(`${resumed ? "revived" : "fresh"} single uses the loose entry, not pi-subagents' canonical requested model`, async (t) => {
  const loose = "example/QUICK";
  const { a, file } = await fixture(t, { list: [loose, B], catalog: [A, B] });
  const models = [{ provider: "example", id: "quick", fullId: "example/quick" }];
  const resolved = resolveEffectiveSubagentModel(loose, undefined, undefined, models, "example");
  const { requestedModel } = resolveModelSelection(resolved, models, "example", { origin: "explicit" });
  assert.equal(requestedModel, "example/quick");
  let run = await start(a, "explorer", loose);
  if (resumed) {
    finish(a, run.id, "explorer", file, null, A, {}, requestedModel);
    run = await call(a, { action: "resume", id: `run-${run.id}`, message: "Check again." });
    assert.equal(run.blocked, undefined);
  }
  finish(a, run.id, "explorer", file, LIMIT, A, {}, requestedModel);
  await start(a, "explorer", B);
});
