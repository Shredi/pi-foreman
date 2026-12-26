import { test } from "node:test";
import assert from "node:assert/strict";
import { applyLaunchModels } from "../launchmodel.ts";
import { applyFactCriticalRungs, applyResearchFloor, entryTraces, factCriticalRung, floorMarker, markedEntries, researchMarkerOf, researchTraces } from "../research.ts";
import { occasionOf } from "../occasion.ts";
import { sanitizeTrace } from "../trace.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const ROLES = {
  explorer: { model: "p/m-haiku", strong: { model: "p/m-sonnet", thinking: "medium" } },
  reviewer: { model: "p/m-haiku", strong: { model: "p/m-sonnet" } },
  builder: { model: "p/m-haiku", strong: { model: "p/m-opus", thinking: "high" } },
};
const RANKS = { providers: { p: { ranks: [{ match: "m-opus*", tier: 1 }, { match: "m-sonnet*", tier: 2 }, { match: "m-haiku*", tier: 3 }] } } };

function launch(input: Record<string, unknown>, config: Record<string, unknown> = RANKS, roles: Record<string, Record<string, unknown>> = ROLES, max: unknown = "high") {
  applyLaunchModels(input, roles, max);
  const marked = markedEntries(input);
  applyResearchFloor(marked, roles, config, max, undefined);
  applyFactCriticalRungs(marked, roles, config, max, undefined);
  return marked;
}

test("markers: case-insensitive, fact-critical wins over research", () => {
  assert.equal(researchMarkerOf("[Research] see now"), "research");
  assert.equal(researchMarkerOf("[RESEARCH] [fact-critical]"), "fact-critical");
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
  assert.deepEqual(forms("explain the [research] tag").map((i) => markedEntries(i).length), [0, 0, 0, 0]);
  assert.deepEqual(forms("[research] look it up").map((i) => markedEntries(i).length), [1, 1, 1, 1]);
});

test("the marker stands beside other head tags in any order, after a harness line, and leaves the occasion as it is", () => {
  for (const task of ["[research] [claim-check] check", "[claim-check] [research] check", "[[research]] check", "[pi-foreman note] a harness line\n[research] check"]) assert.equal(researchMarkerOf(task), "research", task);
  for (const task of ["[research] [pre-pr] branch", "[pre-pr] [research] branch"]) {
    assert.equal(researchMarkerOf(task), "research", task);
    assert.equal(occasionOf(task), "pre-pr", task);
  }
  assert.equal(occasionOf("[research] [claim-check] check"), "item");
});

test("launch handler: a builder task that mentions [research] launches on its own model; the head tag is refused by the rank policy with the marker named", async (t) => {
  const roles = { explorer: { model: "fake/explorer" }, reviewer: { model: "fake/reviewer" }, builder: { model: "fake/builder", strong: { model: "fake/foreman" } } };
  const ranks = [{ match: "foreman", tier: 1 }, { match: "*", tier: 3 }];
  const ctx = { ...reviewAllowOpts().ctx, model: { provider: "fake", id: "foreman" } };
  const a = await r11Rig(t, { default: "standard" }, { ctx, config: { providers: { fake: { review: { model: "m" }, roles, ranks } } } });
  const head = (await a.launch({ agent: "builder", task: "[research] document the tag" })).res;
  assert.equal(head?.block, true);
  assert.ok(head?.reason?.includes("[rank_policy:below]"), head?.reason);
  assert.ok(head?.reason?.includes("The [research] marker raised this entry"), head?.reason);
  const input: Record<string, unknown> = { agent: "builder", task: "document the [research] tag" };
  const mention = (await a.launch(input)).res;
  assert.notEqual(mention?.block, true, mention?.reason);
  assert.match(String(input.model), /^fake\/builder(:|$)/);
});

test("[research] floor: the bottom rung becomes the strong rung, in every entry shape", () => {
  const single: Record<string, unknown> = { agent: "explorer", task: "[research] look it up" };
  launch(single);
  assert.equal(single.model, "p/m-sonnet:medium");
  const chain = { chain: [{ agent: "explorer", task: "x" }, { parallel: [{ agent: "explorer", task: "[research] y" }] }] };
  launch(chain);
  assert.deepEqual([(chain.chain[0] as any).model, (chain.chain[1] as any).parallel[0].model], ["p/m-haiku", "p/m-sonnet:medium"]);
});

test("[research] on a model already as strong or stronger changes nothing", () => {
  const roles = { ...ROLES, builder: { model: "p/m-opus", strong: { model: "p/m-sonnet" } } };
  const input: Record<string, unknown> = { agent: "builder", task: "[research] x" };
  applyLaunchModels(input, roles, "high");
  applyResearchFloor(markedEntries(input), roles, RANKS, "high", undefined);
  assert.equal(input.model, "p/m-opus");
});

test("[fact-critical] chain: factCriticalRung, then the strong rung", () => {
  const own = { ...RANKS, ladder: { research: { factCriticalRung: "p/m-opus:max" } } };
  assert.equal(factCriticalRung(own, ROLES, "explorer"), "p/m-opus:max");
  assert.equal(factCriticalRung(RANKS, ROLES, "explorer"), "p/m-sonnet:medium");
  assert.equal(factCriticalRung({}, ROLES, "explorer"), "p/m-sonnet:medium");
});

test("[fact-critical] level is capped by maxThinking and childMaxThinking", () => {
  const input: Record<string, unknown> = { agent: "explorer", task: "[fact-critical] q" };
  const config = { ...RANKS, ladder: { research: { factCriticalRung: "p/m-opus:max" } } };
  applyLaunchModels(input, ROLES, "high");
  const marked = markedEntries(input);
  applyFactCriticalRungs(marked, ROLES, config, "high", "medium");
  assert.equal(input.model, "p/m-opus:medium");
});

test("research_rung trace carries role, marker and the final model; marker is a trace field", () => {
  const input: Record<string, unknown> = { agent: "explorer", task: "[fact-critical] q" };
  const marked = launch(input, { ladder: { research: { factCriticalRung: "p/m-opus:high" } } });
  const rec = researchTraces(marked);
  assert.deepEqual(sanitizeTrace(rec[0]), { event: "research_rung", role: "explorer", marker: "fact-critical", kind: "single", model: "p/m-opus" });
});

test("floorMarker names the marker that raised the entry the rank policy refuses (L18)", () => {
  const input: Record<string, unknown> = { agent: "explorer", task: "[fact-critical] check" };
  applyLaunchModels(input, ROLES, "high");
  const marked = markedEntries(input);
  const raised = applyResearchFloor(marked, ROLES, RANKS, "high", undefined);
  assert.equal(floorMarker(raised, input.model as string), "fact-critical");
  assert.equal(floorMarker(raised, "p/other"), null);
});

test("entryTraces: only unmarked agent entries of a tasks/chain launch (L19)", () => {
  const input = { tasks: [{ agent: "explorer", task: "plain", model: "p/m-haiku:low" }, { agent: "explorer", task: "[research] x" }] };
  const marked = markedEntries(input);
  assert.deepEqual(entryTraces(input, marked), [{ event: "launch_entry", role: "explorer", kind: "entry", model: "p/m-haiku" }]);
  assert.deepEqual(entryTraces({ agent: "explorer", task: "plain" }, []), []);
});
