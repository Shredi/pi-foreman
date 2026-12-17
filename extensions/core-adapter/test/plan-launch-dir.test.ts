// a plan is looked up in the session folder first and in the launch folder second, at the claim-check gate, in the plan-review facts and
// at the verdict. A launch in a separate worktree (the plan is git-ignored, so the worktree has no copy) is accepted when the session folder holds the plan.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tick, world } from "./_r46world.ts";
import type { Block } from "./_r46world.ts";
import { realDeep } from "../triage.ts";

type A = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
const REL = ".workflow/scratch/plan-widget.md";
const REVIEW = `[plan-review] review ${REL}`;
const planPhase = (r: Block): boolean => r?.block === true && /\[launch_refused:plan_phase\]/.test(r.reason ?? "");
const triage = (a: A, tier: string) => a.tool("foreman_triage")!.execute("tr", { tier, reason: "test" }, undefined, undefined, a.ctx);
/** The real path the plan lookup reports: the same resolution readPlan uses (native realpath, so Windows 8.3 names such as RUNNER~1 expand). */
const real = (p: string): string => realDeep(p);

/** A second checkout beside the project: a `.git` and a scratch folder, no plan. */
function worktree(w: ReturnType<typeof world>): string {
  const wt = path.join(path.dirname(w.project), "wt");
  for (const d of [".git", ".workflow/scratch"]) fs.mkdirSync(path.join(wt, d), { recursive: true });
  return wt;
}
async function ready(w: ReturnType<typeof world>, a: A): Promise<void> {
  fs.appendFileSync(w.planFile, "\n## Decisions and assumptions\nNone.\n\n## Open questions\nNone.\n");
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 1. item\n");
}

test("a launch folder without the plan is accepted when the session folder holds it; the facts name the found real path; the PASS lands on the same plan", async (t) => {
  const w = world(t, { handoff: true, parent: true, ceremony: { default: "standard" } });
  process.env.PI_FOREMAN_PLAN_PHASE = "1";
  const a = await w.adapter("startup");
  const wt = worktree(w);
  await triage(a, "standard");
  await ready(w, a);
  assert.equal(await a.claimCheck(REVIEW, { cwd: wt }), undefined, "the claim check is accepted");
  const sent = (await a.agentLaunch("explorer", `Check the code claims of ${REL}.`, { occasion: "claim-check", cwd: wt })).id;
  assert.ok(String(a.inputOf(sent)!.task).includes(real(w.planFile)), "the explorer's instructions name the found real path");
  const run = await a.reviewLaunch(REVIEW, { cwd: wt });
  assert.equal(run.blocked, null, String(run.blocked));
  assert.ok(run.task.includes(`Plan: ${real(w.planFile)}`), run.task);
  a.endRun(run.id, "Overall verdict: PASS");
  await tick();
  assert.equal(planPhase(await a.launch("builder")), false, "the PASS ended the plan phase of the same plan");
});

test("a plan kept only in the launch folder is still accepted", async (t) => {
  const w = world(t, { handoff: true, parent: true, ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const wt = worktree(w);
  fs.renameSync(w.planFile, path.join(wt, REL));
  assert.equal(await a.claimCheck(REVIEW, { cwd: wt }), undefined);
  const run = await a.reviewLaunch(REVIEW, { cwd: wt });
  assert.equal(run.blocked, null, String(run.blocked));
  assert.ok(run.task.includes(`Plan: ${real(path.join(wt, REL))}`), run.task);
});
