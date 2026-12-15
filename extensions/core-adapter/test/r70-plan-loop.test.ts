// Independent plan revision and checkpoint rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PlanReviews, planReviewRefusalText, type PlanVerdict } from "../planreview.ts";
import { launchRefusalText, planVersionHash } from "../checkpoint.ts";
import { tick, world } from "./_r46world.ts";
import type { RecSpec } from "./_verdict-rig.ts";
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

test("a parented plan claim-check launch is told once about a newer ruling on its first launch; a ruling resets and refuses nothing", async (t) => {
  const w = world(t, { handoff: true, parent: true });
  const a = await w.adapter("startup");
  const until = async (what: string, cond: () => Promise<boolean>): Promise<void> => {
    const end = Date.now() + 10_000;
    while (!(await cond())) {
      assert.ok(Date.now() < end, `${what} within 10 s`);
      await tick(25);
    }
  };
  let rounds = 0;
  const review = async (spec: RecSpec): Promise<string | null> => {
    // the claim check goes first and is the first launch after a ruling, so it is the one told about the ruling
    const unchecked = await a.claimCheck("[plan-review] review .workflow/scratch/plan-widget.md");
    if (unchecked) return unchecked;
    const r = await a.reviewLaunch(undefined, { claimCheck: false });
    if (r.blocked) return r.blocked;
    const want = ++rounds;
    a.endRunRecord(r.id, spec);
    await until(`plan review ${want} was recorded`, async () => (await w.traceEvents()).filter((e) => e.event === "plan_review").length >= want);
    return null;
  };
  const FAIL: RecSpec = { verdict: "fail", findings: [{ kind: "defect", text: "the goal is vague", file: "plan.md", line: 1, class: "x" }] };
  assert.equal(await review(FAIL), null);
  w.rule("ruling-1.md", "go on\n");
  const first = await review(FAIL); // the first launch after a ruling is told about it, once
  assert.match(first ?? "", /a newer ruling arrived/);
  assert.equal(await review(FAIL), null, "the next launch is permitted");
  assert.equal((await w.traceEvents()).filter((e) => e.event === "cap_reset").length, 0);
});
