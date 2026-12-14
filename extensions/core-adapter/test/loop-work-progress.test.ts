import { test } from "node:test";
import assert from "node:assert/strict";
import { compareReview, type ReviewSamples } from "../reviewloop.ts";

test("item-only failures keep the notes verbatim across revisions, without deciding whether there was progress", () => {
  const code: ReviewSamples = new Map(), plan: ReviewSamples = new Map();
  const fail = (note: string) => ({ verdict: "fail" as const, findings: [], items: [{ id: 2, result: "fail" as const, note }] });
  assert.equal(compareReview(code, plan, "r1", "/repo", fail("first implementation has a gap")), null);
  const pair = compareReview(code, plan, "r2", "/repo", fail("DECISION: choose a different contract"));
  assert.match(pair!.prior.evidence, /item 2: first implementation has a gap/);
  assert.match(pair!.evidence, /item 2: DECISION: choose a different contract/);
  assert.equal(compareReview(code, plan, "empty", "/repo", { verdict: "fail", items: [], findings: [] }), null);
  assert.equal(compareReview(code, plan, "r3", "/repo", fail("fresh")), null);
});
