// Independent plan revision and checkpoint rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PlanReviews, planReviewRefusalText, type PlanVerdict } from "../planreview.ts";
import { launchRefusalText, planVersionHash } from "../checkpoint.ts";
const P = "/ws/.workflow/scratch/plan-x.md";
const A = planVersionHash(Buffer.from("# Plan A\n"));
const B = planVersionHash(Buffer.from("# Plan B\n"));
const v = (hash: string, verdict: "pass" | "fail"): PlanVerdict => ({ hash, verdict, model: "p/m", findings: Promise.resolve([]) });

test("PlanReviews.gate results are as before: PASS, FAIL below the cap, FAIL at the cap, a stale verdict", () => {
  const pass = new PlanReviews();
  pass.record(P, v(A, "pass"));
  const g = pass.gate(P, A);
  assert.ok("verdict" in g && g.verdict.verdict === "pass" && g.capped === undefined);
  const below = new PlanReviews();
  below.record(P, v(A, "fail"));
  assert.deepEqual(below.gate(P, A), { refusal: "plan_revision_required", stale: false });
  assert.deepEqual(below.gate(P, B), { refusal: "plan_review_required", stale: true }, "stale");
  below.record(P, v(B, "fail"));
  const capped = below.gate(P, B);
  assert.ok("verdict" in capped && capped.capped === true && capped.rounds === 2, "FAIL at the cap");
  assert.deepEqual(below.gate(P, A), { refusal: "plan_review_required", stale: true }, "an older version is stale");
  const three = new PlanReviews();
  three.record(P, v(A, "fail"));
  three.record(P, v(B, "fail"));
  assert.deepEqual(three.gate(P, B, 3), { refusal: "plan_revision_required", stale: false }, "a higher cap keeps asking for a revision");
  assert.deepEqual(new PlanReviews().gate(P, A), { refusal: "plan_review_required", stale: false }, "no review");
});

test("the plan-review refusal texts", () => {
  const t = planReviewRefusalText("plan_revision_required", "plan-x.md", "heavy", false);
  assert.match(t, /\[plan_revision_required\]: the plan review of plan-x\.md failed\. Revise the plan with the review's findings/);
  assert.match(t, /repeat until it passes/);
  assert.match(t, /checkpoint with a FAIL/);
  assert.doesNotMatch(t, /\bonce\b|whatever the verdict/);
  const phase = launchRefusalText("plan_phase", null, ".workflow/scratch");
  assert.match(phase, /ask only for real decisions until it is decision-complete/);
  assert.doesNotMatch(phase, /ask the user with ask_user_question/);
});
