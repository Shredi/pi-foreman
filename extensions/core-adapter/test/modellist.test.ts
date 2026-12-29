import assert from "node:assert/strict";
import { test } from "node:test";
import { launchModel } from "../launchmodel.ts";
import { listOf, strongEntries, strongOf } from "../modellist.ts";
import { ranksOf } from "../ranks.ts";

const ranks = ranksOf({ providers: { p: { ranks: [
  { match: "tier0", tier: 0 }, { match: "tier1*", tier: 1 }, { match: "tier2", tier: 2 },
] } } });

const list = (...models: string[]) => models.flatMap((model) => listOf({ model }));

test("listOf keeps just the default model when no strong model is mapped", () => {
  const entries = listOf({ model: "p/default", thinking: "low" });
  assert.deepEqual(entries.map(({ model, level, levelIn }) => ({ model, level, levelIn })), [
    { model: "p/default", level: "low", levelIn: "thinking" },
  ]);
  assert.equal(strongOf(entries), undefined);
  assert.equal(strongOf([]), undefined);
});

test("listOf puts strong last and records whether a level came from the id or thinking", () => {
  const entries = listOf({ model: "p/default:medium", strong: { model: "p/other:xhigh", thinking: "high" } });
  assert.deepEqual(entries.map(({ model, level, levelIn }) => ({ model, level, levelIn })), [
    { model: "p/default:medium", level: "medium", levelIn: "model" },
    { model: "p/other:xhigh", level: "high", levelIn: "thinking" },
  ]);
  assert.equal(strongOf(entries), entries[1]);
});

test("strongEntries keeps only last if the alternatives have a worse tier or level", () => {
  const entries = list("p/tier2:max", "p/tier0:low", "p/tier1:high");
  assert.deepEqual(strongEntries(entries, ranks), [entries[2]]);
  assert.deepEqual(strongEntries(entries.slice(-1), ranks), [entries[2]]);
  assert.deepEqual(strongEntries([], ranks), []);
});

test("strongEntries also keeps entries at equal or better tier and thinking level", () => {
  const entries = list("p/tier1a:high", "p/tier0:xhigh", "p/tier1:high");
  assert.deepEqual(strongEntries(entries, ranks), entries);
});

test("strongEntries distinguishes two levels of the same model", () => {
  const entries = list("p/tier1:low", "p/tier1:high");
  assert.deepEqual(strongEntries(entries, ranks), [entries[1]]);
});

test("strongEntries cannot qualify an unranked or unknown-level entry, regardless of its position", () => {
  const entries = list("p/unranked:max", "p/tier0", "p/tier1:high");
  assert.deepEqual(strongEntries(entries, ranks), [entries[2]]);
  const unrankedLast = list("p/tier0:max", "p/unranked:high");
  assert.deepEqual(strongEntries(unrankedLast, ranks), [unrankedLast[1]]);
  const unknownLast = list("p/tier0:max", "p/tier1");
  assert.deepEqual(strongEntries(unknownLast, ranks), [unknownLast[1]]);
});

test("strongEntries with no ranks still keeps the last entry", () => {
  const entries = list("p/tier0:max", "p/tier1:high");
  assert.deepEqual(strongEntries(entries, new Map()), [entries[1]]);
});

test("strongEntries is unchanged when a launch thinking cap equalizes the levels", () => {
  const roles = { builder: { model: "p/tier1a", thinking: "medium", strong: { model: "p/tier1:high" } } };
  const entries = listOf(roles.builder);
  assert.deepEqual(strongEntries(entries, ranks), [entries[1]]);
  assert.equal(launchModel("builder", roles, "default", undefined, { childMaxThinking: "low" })?.model, "p/tier1a:low");
  assert.equal(launchModel("builder", roles, "strong", undefined, { childMaxThinking: "low" })?.model, "p/tier1:low");
  assert.deepEqual(strongEntries(entries, ranks), [entries[1]]);
});
