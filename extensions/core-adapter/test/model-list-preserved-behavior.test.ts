import assert from "node:assert/strict";
import { test } from "node:test";
import { subagentActionCheck, type ActionContext } from "../actions.ts";
import { applyLaunchModels } from "../launchmodel.ts";
import { listOf, strongEntries } from "../modellist.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

test("child model rewrite retains per-entry and inherited thinking only when no mapped level exists", () => {
  const roles = { builder: { model: "p/build" }, explorer: { model: "p/search", thinking: "low" }, reviewer: { model: "p/review" } };
  const builder = { agent: "builder", model: "p/other:xhigh" };
  const explorer = { agent: "explorer", model: "p/other:high" };
  const reviewer = { agent: "reviewer" };
  const call = { chain: [builder, { parallel: [explorer, reviewer] }], model: "p/other:high" };
  applyLaunchModels(call, roles, "high", "medium");
  assert.deepEqual(call, { chain: [{ agent: "builder", model: "p/build:medium" }, { parallel: [{ agent: "explorer", model: "p/search:low" }, { agent: "reviewer", model: "p/review:medium" }] }] });
});

test("single named reviewer still keeps its selected thinking, subject to both caps", async (t) => {
  const a = await r11Rig(t, { default: "standard" }, { ...reviewAllowOpts(), config: { maxThinking: "high", childMaxThinking: "medium", providers: { fake: { roles: { reviewer: { model: ["fake/reviewer"] } } } } } });
  const input = { agent: "reviewer", task: "inspect the change", model: "fake/reviewer:xhigh", reason: "use more thinking for this review" };
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/reviewer:medium");
});

test("builder resume cannot borrow a different written level from the same model id", () => {
  const resolution = { provider: "p", roles: { builder: { entries: [{ model: "p/build:low" }, { model: "p/build:high" }] } }, source: "cli" as const };
  const context: ActionContext & { isChild: boolean } = { isChild: true, allowWorkflow: false, allowed: ["builder"], resolution, ranks: new Map(), foreman: "p/foreman", runs: new Map([["run", { role: "builder", model: "p/build" }]]) };
  const call = { action: "resume", id: "run", message: "continue" };
  assert.match(subagentActionCheck(call, context).block ?? "", /not an allowed current pick/);
  context.runs.set("run", { role: "builder", model: "p/build", pick: { written: "p/build:low", picked: "harness", offList: false, strong: false } });
  assert.deepEqual(subagentActionCheck(call, context), {});
  assert.equal(subagentActionCheck(call, { ...context, recordedRisk: true }).code, "model_below_floor");
  assert.equal(subagentActionCheck(call, { ...context, recordedRisk: true, resolution: { ...resolution, roles: { builder: { ...resolution.roles.builder, modelListOutdated: true } } } }).code, "model_list_outdated");
});

test("strongEntries retains duplicate qualifying positions but only the last position when rank or level is unknown", () => {
  const ranks = new Map([["p", [{ match: "ranked", tier: 2 }]]]);
  for (const [model, all] of [["p/ranked:high", true], ["p/ranked", false], ["p/unranked:high", false]] as const) {
    const entries = listOf({ entries: [{ model }, { model }] });
    const strong = strongEntries(entries, ranks);
    assert.equal(strong.length, all ? 2 : 1);
    assert.equal(strong.at(-1), entries[1]);
    if (all) assert.equal(strong[0], entries[0]);
  }
});

test("non-builder launch_sizing still requires sizing fields, even with a research floor", async (t) => {
  const a = await r11Rig(t, { default: "standard" }, { ...reviewAllowOpts(), config: { providers: { fake: { roles: { explorer: { model: ["fake/explorer", "fake/strong:high"] } } } } } });
  for (const input of [{ agent: "explorer", task: "inspect" }, { agent: "explorer", task: "[research] inspect" }, { agent: "explorer", task: "[research] inspect", risk: [] }]) {
    assert.equal((await a.launch(input)).res, undefined);
  }
  assert.deepEqual(a.events("launch_sizing").map(({ role, rule, base, rung, model, floor, picked }) => [role, rule, base, rung, model, floor, picked]), [["explorer", "not_builder", "default", "strong", "fake/strong:high", "research", "harness"]]);
});
