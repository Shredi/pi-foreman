import { test } from "node:test";
import assert from "node:assert/strict";
import { roleModelsOf } from "../launchmodel.ts";
import { belowForeman } from "../modellist.ts";
import { ranksOf, tierOf } from "../ranks.ts";

const ranks = ranksOf({ providers: {
  a: { ranks: [{ match: "top-*", tier: 0 }, { match: "mid-*", tier: 1 }, { match: "small-*", tier: 2 }] },
  b: { ranks: [{ match: "b/big", tier: 1 }, { match: "tiny?", tier: 3 }] },
} });

test("off-list rank check allows only children strictly below the foreman's tier", () => {
  assert.equal(belowForeman("a/small-1:high", "a/mid-1", ranks), true);
  assert.equal(belowForeman("a/mid-2", "a/mid-1", ranks), false);
  assert.equal(belowForeman("a/top-1", "a/mid-1", ranks), false);
});

test("tiers compare across providers; own provider's list first", () => {
  assert.deepEqual([tierOf(ranks, "b/big"), tierOf(ranks, "b/tiny1"), tierOf(ranks, "a/tiny2"), tierOf(ranks, "b/mid-x")], [1, 3, 3, 1]);
  assert.equal(belowForeman("b/big", "a/top-1", ranks), true);
  assert.equal(belowForeman("a/mid-1", "b/big", ranks), false);
  assert.equal(belowForeman("a/small-1", "b/big", ranks), true);
});

test("off-list rank check refuses an unranked child or foreman, including an empty rank table", () => {
  assert.equal(belowForeman("z/other", "a/top-1", ranks), false);
  assert.equal(belowForeman("a/small-1", "z/other", ranks), false);
  assert.equal(belowForeman("a/y", "a/x", new Map()), false);
  assert.equal(belowForeman("a/y", null, new Map()), false);
});

test("roleModelsOf: top level and every tasks/chain entry", () => {
  assert.deepEqual([...roleModelsOf({ agent: "builder", model: "a/x" }).values()], ["a/x"]);
  assert.deepEqual([...roleModelsOf({ tasks: [{ agent: "e", model: "a/1" }], chain: [{ parallel: [{ agent: "r", model: "a/2" }] }] }).values()], ["a/1", "a/2"]);
});
