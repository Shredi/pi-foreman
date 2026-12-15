// Tier lowering after failed reviews is exactly origin/main's: the loop stop (reviewloop.ts) refuses foreman_triage lowering, with main's outcomes
// in every case below (ported from the paired probes held-I1 and plan-I1 against origin/main f7e6ca6b). The stop refuses no launch.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tick, world } from "./_r46world.ts";
import { FAIL_REPORT, codeReview, type Adapter } from "./_loopstop.ts";

const triage = (a: Adapter, tier: string) => a.tool("foreman_triage")!.execute("tr", { tier, risk: [], reason: "test" }, undefined, undefined, a.ctx) as Promise<{ content: { text: string }[]; details?: { tier?: string; decision?: string } }>;
const outcomeOf = (r: Awaited<ReturnType<typeof triage>>) => (/review_failed/.test(r.content[0].text) ? "refused" : r.details?.decision);
const LEDGER = "# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n";
const hasV = (w: { project: string }) => fs.readFileSync(path.join(w.project, ".workflow/LEDGER-x.md"), "utf8").includes("V. verify");

// outcome and whether the open V item is still in the ledger afterwards, as origin/main gives them
const MAIN: Record<string, { outcome: string; V: boolean }> = {
  "single-incomplete": { outcome: "lowered", V: false },
  "single-fork": { outcome: "lowered", V: false },
  "two-plan-fails": { outcome: "refused", V: true },
  "two-code-fails-pending-pass": { outcome: "refused", V: true },
  "two-code-fails-owner-midway-fork": { outcome: "refused", V: true },
  "two-code-fails-owner-midway-incomplete": { outcome: "refused", V: true },
};

for (const [mode, want] of Object.entries(MAIN)) {
  test(`tier lowering as on main: ${mode}`, async (t) => {
    const w = world(t, { ceremony: { default: "standard", reviewPerRevision: false } });
    let a = await w.adapter("startup");
    assert.equal((await triage(a, "standard")).details?.tier, "standard");
    await a.writeLedger(LEDGER);
    const earlier = mode.includes("incomplete") || mode.includes("pending-pass") ? await a.reviewLaunch("review pending") : null;
    assert.equal(earlier?.blocked ?? null, null);
    if (mode === "two-plan-fails") {
      for (let i = 0; i < 2; i++) {
        const r = await a.reviewLaunch();
        assert.equal(r.blocked, null);
        a.endRunRecord(r.id, { verdict: "fail", findings: [{ kind: "defect", file: "plan.md", line: 4, class: "other", text: "not clear" }] });
        await tick(60);
      }
    } else {
      assert.equal(await codeReview(a, FAIL_REPORT, 1), null);
      if (mode.startsWith("two-code")) {
        assert.equal(await a.launch("builder"), undefined);
        const r = await a.reviewLaunch("review items 2 of the diff");
        assert.equal(r.blocked, null);
        if (mode.includes("midway")) {
          await tick(30);
          await a.ownerPrompt();
        }
        a.endRun(r.id, FAIL_REPORT);
        for (let i = 0; i < 100 && (await a.recordedReviews()) < 2; i++) await tick(25);
        assert.equal(await a.recordedReviews(), 2);
      }
      if (earlier) a.endRunRecord(earlier.id, mode.includes("pending-pass") ? { verdict: "pass" } : { verdict: "incomplete", reason: "out of time" });
    }
    await tick(100);
    if (mode.includes("fork")) {
      await a.down("fork");
      a = await w.adapter("fork");
    }
    const r = await triage(a, "trivial");
    assert.deepEqual({ outcome: outcomeOf(r), V: hasV(w) }, want, r.content[0].text);
  });
}

test("tier lowering as on main: two identical heavy plan FAILs before the checkpoint refuse the lowering, and the builder stays blocked", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  assert.equal((await triage(a, "heavy")).details?.tier, "heavy");
  await a.writeLedger("# x\n\nTier: heavy\n\n- [ ] 1. work\n- [ ] V. verify\n");
  for (let i = 0; i < 2; i++) {
    const r = await a.reviewLaunch();
    assert.equal(r.blocked, null);
    a.endRunRecord(r.id, { verdict: "fail", findings: [{ kind: "defect", file: "plan.md", line: 4, class: "other", text: "not clear" }] });
    await tick(60);
  }
  assert.equal(outcomeOf(await triage(a, "standard")), "refused");
  const builder = (await a.launch("builder")) as { block?: boolean; reason?: string } | undefined;
  assert.equal(builder?.block, true);
  assert.doesNotMatch(builder?.reason ?? "", /review_loop/);
});

test("the stop refuses no launch: after two identical FAILs a builder and a reviewer are admitted, the lowering is refused", async (t) => {
  const w = world(t, { ceremony: { default: "standard", reviewPerRevision: false } });
  const a = await w.adapter("startup");
  await triage(a, "standard");
  await a.writeLedger(LEDGER);
  assert.equal(await codeReview(a, FAIL_REPORT, 1), null);
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await codeReview(a, FAIL_REPORT, 2), null);
  assert.equal(await a.launch("builder"), undefined, "a builder launch is admitted");
  const r = await a.reviewLaunch("review items 3 of the diff");
  assert.equal(r.blocked, null, "a reviewer launch is admitted");
  assert.equal(outcomeOf(await triage(a, "trivial")), "refused");
});
