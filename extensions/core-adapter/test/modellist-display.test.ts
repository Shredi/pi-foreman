import assert from "node:assert/strict";
import { test } from "node:test";
import { subagentActionCheck } from "../actions.ts";
import { climbHint, LadderState } from "../ladder.ts";
import { modelReceipt } from "../launchreceipt.ts";
import { listOrderWarnings } from "../modelcheck.ts";
import { checkPick, currentModelList, listOf, outdatedModelList, type ModelPick } from "../modellist.ts";
import { roleModelBlock } from "../roles.ts";
import type { EntryPlan } from "../sizing.ts";
import { choose, listed } from "./_listlaunch.ts";

const hostile = (text: string): string => `${text}\r\nnext\u0000\u202e\u2028${"m".repeat(800)}`;
const dirtyRole = hostile("custom");
const dirtyProvider = hostile("p");
const dirtyRef = hostile("p/a");
const cleanLine = (text: string | undefined, limit: number): void => {
  assert.ok(text);
  assert.doesNotMatch(text, /[\p{Cc}\p{Cf}\u2028\u2029]/u);
  assert.ok(text.length <= limit, `length ${text.length} > ${limit}`);
};

// Synthetic resolved values keep the boundary test independent of load-time validation.
test("refusal lists bound individual labels and the whole list; normal text is unchanged", () => {
  const list = listOf(listed(dirtyRef, ...Array.from({ length: 60 }, (_, i) => `p/ordinary-model-${i}`)));
  const current = currentModelList(dirtyRole, list);
  cleanLine(current, 512);
  assert.match(current, /p\/a next.*…/);
  const outdated = outdatedModelList(dirtyRole, { modelListOutdatedProvider: dirtyProvider }, list, "p", "launch");
  cleanLine(outdated, 1024);
  assert.match(outdated, /providers\.p next.*write "model"/);
  assert.equal(currentModelList("builder", listOf(listed("p/b:high"))), "Current list for builder: p/b:high.");
});

test("named launch picks cannot inject or inflate their refusal text", () => {
  const ranks = new Map();
  const list = listOf(listed("p/low:low", "p/high:high"));
  const off = checkPick(list, dirtyRef, undefined, "", ranks, "p/foreman");
  assert.ok(off && "why" in off);
  cleanLine(off.why, 400);
  const weak = checkPick(listOf(listed(dirtyRef, "p/high:high")), dirtyRef, "risk", undefined, ranks, "p/foreman");
  assert.ok(weak && "why" in weak);
  cleanLine(weak.why, 400);
  const result = choose({ agent: dirtyRole, task: "Build", model: dirtyRef }, { [dirtyRole]: listed("p/low") }, new LadderState());
  assert.ok("text" in result);
  cleanLine(result.text, 1024);
});

test("resume refusals clean the run's pick, provider and role without changing admission", () => {
  const ref = "p/low:low";
  const pick: ModelPick = { written: dirtyRef, offList: false, picked: "foreman", strong: false };
  const run = { role: dirtyRole, model: dirtyRef, pick };
  const input = { action: "resume", id: "r1" };
  const c = { allowWorkflow: false, allowed: [dirtyRole], resolution: { provider: dirtyProvider, source: "cli" as const, roles: { [dirtyRole]: listed(ref) } }, runs: new Map([["r1", run]]), ranks: new Map(), foreman: "p/foreman" };
  cleanLine(subagentActionCheck(input, c).block, 1024);
  cleanLine(subagentActionCheck(input, { ...c, resolution: { ...c.resolution, roles: {} } }).block, 1024);
  const risk = subagentActionCheck(input, { ...c, allowed: ["builder"], resolution: { ...c.resolution, roles: { builder: listed(dirtyRef, "p/high:high") } }, runs: new Map([["r1", { ...run, role: "builder" }]]), recordedRisk: true });
  assert.equal(risk.code, "model_below_floor");
  cleanLine(risk.block, 1024);
});

test("model receipts and launch notices bound their role and model text", () => {
  const sized: EntryPlan = { entry: {}, role: dirtyRole, rule: "risk_strong", base: "strong", measured: null, risk: ["guard"], probe: ["guard"], omitted: [], carried: true };
  const pick: ModelPick = { written: dirtyRef, strong: true, offList: false, picked: "harness", floor: "risk" };
  cleanLine(modelReceipt(sized, pick, dirtyRef), 512);
  cleanLine(modelReceipt(sized, undefined, dirtyRef), 512);
  assert.equal(modelReceipt({ ...sized, role: "builder" }, pick, "p/a:high"), "builder on p/a:high (strong: risk guard; picked by harness)");
  const l = new LadderState();
  const h = { role: dirtyRole, runId: "old", summary: "", resultPath: null, cause: "stuck" as const, strong: true as const };
  l.eligible.set(dirtyRole, h);
  const result = choose({ agent: dirtyRole, task: "Continue" }, { [dirtyRole]: listed("p/a") }, l);
  assert.ok("notices" in result);
  cleanLine(result.notices[0], 512);
  cleanLine(climbHint(h), 512);
});

test("unmapped role advice and list-order warnings are also bounded lines", () => {
  const res = { provider: dirtyProvider, source: "cli" as const, roles: {} };
  cleanLine(roleModelBlock({ agent: dirtyRole, task: "Build" }, res), 1024);
  const ranks = new Map([["p", [{ match: "a*", tier: 0 }, { match: "b*", tier: 1 }]]]);
  const rankedRef = (id: string) => `p/${id}\u202e${"m".repeat(800)}`;
  cleanLine(listOrderWarnings({ [dirtyRole]: listed(rankedRef("a"), rankedRef("b")) }, ranks)[0], 512);
});
