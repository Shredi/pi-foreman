import assert from "node:assert/strict";
import { test } from "node:test";
import { mappedLaunchModel } from "../launchmodel.ts";
import { listOf, strongEntries } from "../modellist.ts";
import { ranksOf } from "../ranks.ts";

const ranks = ranksOf({ providers: { p: { ranks: [
  { match: "tier0", tier: 0 }, { match: "tier1*", tier: 1 }, { match: "tier2", tier: 2 },
] } } });

const list = (...models: string[]) => listOf({ entries: models.map((model) => ({ model })) });

test("listOf keeps the one resolved entry and ignores a retired strong field", () => {
  const entries = listOf({ model: "p/default", thinking: "low", strong: { model: "p/retired" } });
  assert.deepEqual(entries.map(({ model, level }) => ({ model, level })), [{ model: "p/default", level: "low" }]);
  assert.deepEqual(strongEntries(entries, ranks), entries);
  assert.deepEqual(strongEntries([], ranks), []);
});

test("listOf keeps resolved entries in order and preserves their written levels", () => {
  const entries = listOf({ entries: [{ model: "p/default", level: "medium" }, { model: "p/other:xhigh", thinking: "high" }] });
  assert.deepEqual(entries.map(({ model, level }) => ({ model, level })), [
    { model: "p/default", level: "medium" },
    { model: "p/other:xhigh", level: "xhigh" },
  ]);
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
  const resolved = [{ model: "p/tier1a", level: "medium", thinking: "low" }, { model: "p/tier1", level: "high", thinking: "low" }];
  const entries = listOf({ entries: resolved });
  assert.deepEqual(strongEntries(entries, ranks), [entries[1]]);
  assert.equal(mappedLaunchModel("builder", { builder: { entries: resolved } }, "max", "low"), "p/tier1a:low");
  assert.equal(mappedLaunchModel("builder", { builder: { entries: resolved.slice(1) } }, "max", "low"), "p/tier1:low");
  assert.deepEqual(strongEntries(entries, ranks), [entries[1]]);
});
