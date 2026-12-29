import { test } from "node:test";
import assert from "node:assert/strict";
import { LadderState } from "../ladder.ts";
import { ranksOf } from "../ranks.ts";
import { listed, plan } from "./_listlaunch.ts";
import { researchMarkerOf, researchTraces } from "../research.ts";
import { occasionOf } from "../occasion.ts";
import { sanitizeTrace } from "../trace.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const ROLES = {
  explorer: listed("p/m-haiku", "p/m-sonnet:medium"),
  builder: listed("p/m-haiku", "p/m-opus:high"),
};
const RANKS = { providers: { p: { ranks: [{ match: "m-opus*", tier: 1 }, { match: "m-sonnet*", tier: 2 }, { match: "m-haiku*", tier: 3 }] } } };


test("markers: case-insensitive, removed tag does not override research", () => {
  assert.equal(researchMarkerOf("[Research] see now"), "research");
  assert.equal(researchMarkerOf("[RESEARCH] [fact-critical]"), "research");
  assert.equal(researchMarkerOf("plain"), null);
});

test("a marker mid-sentence, in backticks or on a later line is a mention: no marker", () => {
  for (const tag of ["[research]", "[Fact-Critical]"]) {
    for (const task of [`see ${tag} now`, `\`${tag}\` is the tag to document`, `Fix the docs.\n${tag} is described there`, `Fix the docs.\n\`\`\`\n${tag}\n\`\`\`\n`]) assert.equal(researchMarkerOf(task), null, task);
  }
  assert.equal(researchMarkerOf("[research] the page on [fact-critical] tags"), "research", "a later mention does not raise the marker");
});

test("a mention marks no entry in any launch form; a head tag marks it in each", () => {
  const forms = (task: string): Record<string, unknown>[] => [
    { agent: "explorer", task },
    { tasks: [{ agent: "explorer", task }] },
    { chain: [{ agent: "explorer", task }] },
    { chain: [{ parallel: [{ agent: "explorer", task }] }] },
  ];
  assert.deepEqual(forms("explain the [research] tag").map((i) => researchTraces(i).filter(({ event }) => event === "research_rung").length), [0, 0, 0, 0]);
  assert.deepEqual(forms("[research] look it up").map((i) => researchTraces(i).filter(({ event }) => event === "research_rung").length), [1, 1, 1, 1]);
});

test("the marker stands beside other head tags in any order, after a harness line, and leaves the occasion as it is", () => {
  for (const task of ["[research] [claim-check] check", "[claim-check] [research] check", "[[research]] check", "[pi-foreman note] a harness line\n[research] check"]) assert.equal(researchMarkerOf(task), "research", task);
  for (const task of ["[research] [pre-pr] branch", "[pre-pr] [research] branch"]) {
    assert.equal(researchMarkerOf(task), "research", task);
    assert.equal(occasionOf(task), "pre-pr", task);
  }
  assert.equal(occasionOf("[research] [claim-check] check"), "item");
});

test("launch handler: a builder task that mentions [research] launches on its own model; the head tag is also plain builder work", async (t) => {
  const roles = { explorer: { model: "fake/explorer" }, reviewer: { model: "fake/reviewer" }, builder: { model: ["fake/builder", "fake/foreman"] } };
  const ranks = [{ match: "foreman", tier: 1 }, { match: "*", tier: 3 }];
  const ctx = { ...reviewAllowOpts().ctx, model: { provider: "fake", id: "foreman" } };
  const a = await r11Rig(t, { default: "standard" }, { ctx, config: { providers: { fake: { review: { model: "m" }, roles, ranks } } } });
  const head: Record<string, unknown> = { agent: "builder", task: "[research] document the tag" };
  assert.equal((await a.launch(head)).res, undefined);
  assert.match(String(head.model), /^fake\/builder(:|$)/);
  assert.deepEqual(a.events("research_rung"), []);
  const input: Record<string, unknown> = { agent: "builder", task: "document the [research] tag" };
  const mention = (await a.launch(input)).res;
  assert.notEqual(mention?.block, true, mention?.reason);
  assert.match(String(input.model), /^fake\/builder(:|$)/);
});

test("[research] floor: the bottom rung becomes the strong rung, in every entry shape", () => {
  const single: Record<string, unknown> = { agent: "explorer", task: "[research] look it up" };
  plan(single, ROLES, new LadderState());
  assert.equal(single.model, "p/m-sonnet:medium");
  const chain = { chain: [{ agent: "explorer", task: "x" }, { parallel: [{ agent: "explorer", task: "[research] y" }] }] };
  plan(chain, ROLES, new LadderState());
  assert.deepEqual([(chain.chain[0] as any).model, (chain.chain[1] as any).parallel[0].model], ["p/m-haiku", "p/m-sonnet:medium"]);
});

test("[research] preserves a named explorer entry that meets the floor", () => {
  const roles = { explorer: listed("p/m-haiku", "p/m-opus:high", "p/m-sonnet:medium") };
  const input = { agent: "explorer", task: "[research] x", model: "p/m-opus:high" };
  plan(input, roles, new LadderState(), { ranks: ranksOf(RANKS) });
  assert.equal(input.model, "p/m-opus:high");
});

test("[research] is capped by maxThinking and childMaxThinking after the choice", () => {
  const input: Record<string, unknown> = { agent: "explorer", task: "[research] q" };
  const roles = { explorer: listed("p/m-haiku", "p/m-opus:max") };
  plan(input, roles, new LadderState(), { maxThinking: "high", childMaxThinking: "medium" });
  assert.equal(input.model, "p/m-opus:medium");
});

test("research_rung trace carries role, marker and the final model; marker is a trace field", () => {
  const input: Record<string, unknown> = { agent: "explorer", task: "[research] q" };
  plan(input, ROLES, new LadderState());
  const rec = researchTraces(input);
  assert.deepEqual(sanitizeTrace(rec[0]), { event: "research_rung", role: "explorer", marker: "research", kind: "single", model: "p/m-sonnet" });
});

test("composite traces write exactly one trace per entry: launch_entry or research_rung", () => {
  const input = { tasks: [{ agent: "explorer", task: "plain" }, { agent: "explorer", task: "[research] x" }] };
  plan(input, ROLES, new LadderState());
  assert.deepEqual(researchTraces(input), [{ event: "launch_entry", role: "explorer", kind: "entry", model: "p/m-haiku" },
    { event: "research_rung", role: "explorer", marker: "research", kind: "entry", model: "p/m-sonnet" }]);
  assert.deepEqual(researchTraces({ agent: "explorer", task: "plain" }), []);
});
