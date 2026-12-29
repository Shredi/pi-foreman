import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { world } from "./_r46world.ts";

const weak = "fake/everyday:low";
const strong = "fake/strong:high";
const explorer = "fake/explore:low";
const explorerStrong = "fake/explore-more:high";
const offList = "fake/trial:high";
const ranks = [
  { match: "above", tier: 0 }, { match: "foreman", tier: 1 },
  { match: "strong", tier: 2 }, { match: "trial", tier: 2 }, { match: "everyday", tier: 3 }, { match: "explore-more", tier: 2 },
];
const roles = { builder: { model: [weak, strong] }, explorer: { model: [explorer, explorerStrong] }, reviewer: { model: "fake/reviewer" } };
const providers = { fake: { roles, ranks, review: { model: "fake/review" } } };
test("D2: a reviewer result without a model still records findings against its launched model", async (t) => {
  const w = world(t, { git: "files", ceremony: { default: "standard" }, config: { providers, presence: { enabled: false } } });
  const a = await w.adapter("startup");
  const r = await a.reviewLaunch("Review item 1.");
  assert.equal(r.blocked, null, String(r.blocked));
  await a.endRun(r.id, "Overall verdict: FAIL\n1. FAIL src/parser.ts:12 dropped the last line.");
  const next = await a.reviewLaunch("[second-opinion] Review item 1."); // Flush the first review's record.
  assert.equal(next.blocked, null, String(next.blocked));
  const found = (await w.traceEvents()).filter((e) => e.event === "finding");
  assert.equal(found[0]?.model, "fake/reviewer", JSON.stringify(found));
});

test("Launch (b) scenario matrix captured from the real hook", async (t) => {
  for (const floor of ["ordinary", "risk", "heavy", "handoff", "review_fail", "research"] as const) await t.test(floor, async (st) => {
    const w = world(st, { git: floor === "review_fail" ? "files" : undefined, ceremony: { default: floor === "heavy" ? "heavy" : "standard", planReview: false, revisionRounds: { standard: 10 } }, config: { providers, presence: { enabled: false } } });
    const a = await w.adapter("startup");
    if (floor === "heavy") assert.equal((await a.checkpoint()).decision, "approve");
    const stuck = "STATUS: stuck\nNeed help.";
    if (floor === "handoff" || floor === "review_fail") {
      if (floor === "review_fail") fs.writeFileSync(path.join(w.project, "change.ts"), "export {};\n");
      const built = await a.agentLaunch("builder", "Build.");
      assert.equal(built.blocked, null, String(built.blocked));
      await a.endRunAs(built.id, "builder", floor === "handoff" ? stuck : "Built.", undefined, floor === "handoff" ? stuck : undefined);
      if (floor === "review_fail") {
        const r = await a.reviewLaunch("Review item 1.");
        assert.equal(r.blocked, null, String(r.blocked));
        await a.endRun(r.id, "Overall verdict: FAIL\n1. A case was missed.");
      }
    }
    const role = floor === "research" ? "explorer" : "builder";
    const [low, high] = role === "explorer" ? [explorer, explorerStrong] : [weak, strong];
    const below = "model_below_floor";
    const seen: string[] = [];
    const cases = [
      [{}, floor === "ordinary" ? low : high],
      [{ model: low }, floor === "ordinary" ? low : below],
      [{ model: low, reason: "One small step." }, floor === "risk" ? below : low],
      [{ model: high }, high],
      [{ model: offList, reason: "Try a ranked alternative." }, offList],
    ] as const;
    for (const [fields, expected] of cases) {
      const run = await a.agentLaunch(role, floor === "research" ? "[research] Verify a claim." : "Build.", { ...fields, ...(floor === "risk" ? { risk: ["guard"] } : {}) });
      const outcome = run.blocked?.match(/\[(model_[a-z_]+)\]/)?.[1] ?? a.inputOf(run.id)?.model;
      assert.equal(outcome, expected, run.blocked ?? JSON.stringify(fields));
      seen.push(outcome);
      if (floor === "handoff" && !run.blocked) await a.endRunAs(run.id, role, stuck, undefined, stuck);
    }
    st.diagnostic(`| ${floor} | ${seen.join(" | ")} |`);
  });
});
