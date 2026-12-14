import { test } from "node:test";
import assert from "node:assert/strict";
import { CEREMONY_ENTRY, latestCeremonyState } from "../planstate.ts";
import { headlessPass, passHeads, prGateRefusal } from "../reviews.ts";
import { reviewFactsFor } from "../prbody.ts";
import { coverAliases } from "../reviewcover.ts";
import { tick, world } from "./_r46world.ts";
import { codeReview, FAIL_REPORT } from "./_loopstop.ts";

test("restored plan PASS cannot replace a code FAIL or open the PR gate", async () => {
  const head = "a".repeat(40);
  const cwd = process.cwd(), tree = "c".repeat(40);
  const state = latestCeremonyState([{ type: "custom", customType: CEREMONY_ENTRY, data: {
    v: 1,
    reviews: [
      { role: "reviewer", verdict: "fail", head, kind: "code", cwd, tree },
      { role: "reviewer", verdict: "pass", head: null, kind: "plan", cwd, tree, state: "old plan hash" },
      { role: "reviewer", verdict: "pass", head, kind: "plan", cwd, tree },
    ],
  } }]);
  assert.ok(state);
  assert.equal(state.reviews[1].kind, "plan");
  assert.equal(headlessPass(state.reviews), null);
  assert.deepEqual(passHeads(state.reviews), []);
  assert.equal(reviewFactsFor(state.reviews, head), null);
  assert.deepEqual(await coverAliases(state.reviews, "d".repeat(40), { blocked: () => false, treeOf: async () => tree }), []);
  const refusal = await prGateRefusal({ tool: "pr_create", isChild: false, gateOn: true, cwd: process.cwd(), reviewed: passHeads(state.reviews) });
  assert.equal(refusal?.reason, "no_review");
});

test("a newly recorded plan PASS after a code FAIL persists with its own kind", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  assert.equal(await codeReview(a, FAIL_REPORT), null);
  assert.equal(await a.review("PASS"), null);
  let saved = latestCeremonyState(w.entries);
  const deadline = Date.now() + 10_000;
  while (saved?.reviews.at(-1)?.kind !== "plan") {
    assert.ok(Date.now() < deadline, "plan record persisted");
    await tick(25);
    saved = latestCeremonyState(w.entries);
  }
  assert.deepEqual(saved.reviews.map(({ kind, verdict }) => [kind, verdict]), [["code", "fail"], ["plan", "pass"]]);
  assert.equal(headlessPass(saved.reviews), null);
  assert.deepEqual(passHeads(saved.reviews), []);
});

test("a plan FAIL does not revoke a code PASS on the same head", () => {
  const head = "b".repeat(40);
  assert.deepEqual(passHeads([
    { role: "reviewer", verdict: "pass", head, kind: "code" },
    { role: "reviewer", verdict: "fail", head, kind: "plan" },
  ]), [head]);
});
