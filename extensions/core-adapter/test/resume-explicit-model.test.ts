// D15: resumes re-check written identity, list membership and off-list rank without losing the original admission record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { recordLaunch, subagentActionCheck } from "../actions.ts";
import type { ActionContext, RunRegistry } from "../actions.ts";
import type { ModelPick } from "../modellist.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const ROLES = { builder: { model: "p1/big", tools: ["read", "bash", "edit", "write"] } };
const ctx = (runs: RunRegistry, over: Partial<ActionContext> = {}): ActionContext => ({ allowWorkflow: false, runs, allowed: ["builder"], resolution: { provider: "p1", roles: ROLES, source: "cli" }, ranks: new Map(), foreman: "p1/foreman", ...over });

const trial: ModelPick = { written: "p1/lower:high", strong: true, offList: true, picked: "foreman", floor: "heavy" };
const listed: ModelPick = { written: "p1/big", strong: true, offList: false, picked: "harness" };
const rankTable = (tier: number) => new Map([["p1", [{ match: "foreman", tier: 1 }, { match: "lower", tier }]]]);

test("recordLaunch keeps the written entry and floor before any cap; a resume inherits them", () => {
  const runs: RunRegistry = new Map();
  recordLaunch(runs, { agent: "builder", task: "t", model: "p1/lower:low" }, { runId: "r1" }, false, trial);
  recordLaunch(runs, { agent: "builder", task: "t", model: "p1/big" }, { runId: "r2" }, false, listed);
  assert.deepEqual(runs.get("r1"), { role: "builder", model: "p1/lower", pick: trial });
  assert.deepEqual(runs.get("r2"), { role: "builder", model: "p1/big", pick: listed });
  recordLaunch(runs, { action: "resume", id: "r1", message: "m" }, { runId: "r3" }, false);
  assert.deepEqual(runs.get("r3"), { role: "builder", model: "p1/lower", pick: trial });
});

test("off-list runs need a still-allowed rank, and listed runs need current membership", () => {
  const runs: RunRegistry = new Map();
  recordLaunch(runs, { agent: "builder", task: "t", model: "p1/lower" }, { runId: "r1" }, false, trial);
  recordLaunch(runs, { agent: "builder", task: "t", model: "p1/lower" }, { runId: "r2" }, false, { ...listed, written: trial.written });
  const resume = (id: string, c: ActionContext) => subagentActionCheck({ action: "resume", id, message: "go on" }, c).block ?? "";
  assert.equal(resume("r1", ctx(runs, { ranks: rankTable(2) })), "");
  assert.match(resume("r1", ctx(runs, { ranks: rankTable(1) })), /which is not an allowed current pick.*launch a fresh builder/);
  assert.match(resume("r1", ctx(runs)), /not an allowed current pick/, "unranked: refused");
  assert.match(resume("r2", ctx(runs, { ranks: rankTable(2) })), /not an allowed current pick.*p1\/big/);
});

const RANKS = [{ match: "foreman", tier: 1 }, { match: "builder", tier: 3 }, { match: "lower", tier: 3 }];

test("adapter: a builder launched with an explicit allowed model resumes; one on the mapped model resumes as before", async (t) => {
  const roles = { explorer: { model: "fake/explorer" }, reviewer: { model: "fake/reviewer" }, builder: { model: "fake/builder" } };
  const base = reviewAllowOpts();
  const ui = { notify: () => undefined, confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined };
  const a = await r11Rig(t, { default: "standard" }, { ctx: { ...base.ctx, ui, model: { provider: "fake", id: "foreman" } }, config: { providers: { fake: { review: { model: "m" }, roles, ranks: RANKS } } } });
  const explicit = { agent: "builder", task: "build it", model: "fake/lower", reason: "a one-line fix" };
  const first = await a.launch(explicit);
  assert.equal(first.res, undefined, first.res?.reason);
  assert.equal(explicit.model, "fake/lower");
  await a.started(first.id, explicit, "run-x1");
  const resumed = await a.launch({ action: "resume", id: "run-x1", message: "go on" });
  assert.equal(resumed.res, undefined, resumed.res?.reason);
  const plain = { agent: "builder", task: "build it" };
  const second = await a.launch(plain);
  assert.equal(second.res, undefined, second.res?.reason);
  await a.started(second.id, plain, "run-x2");
  const again = await a.launch({ action: "resume", id: "run-x2", message: "go on" });
  assert.equal(again.res, undefined, again.res?.reason);
});
