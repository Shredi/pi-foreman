// A negative review stays negative: a lowering stays refused while the review gate holds a failed review, also after a review that ended without a verdict and after a reload.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";
import { codeReview, FAIL_REPORT } from "./_loopstop.ts";

for (const reload of [false, true]) {
  test(`foreman_triage: an unresolved FAIL survives an incomplete review (reload=${reload})`, async (t) => {
    const w = world(t, { ceremony: { default: "standard" } });
    let a = await w.adapter("startup");
    const call = async (tier: string): Promise<string> => ((await a.tool("foreman_triage")!.execute("tr", { tier, risk: [], reason: "test" }, undefined, undefined, a.ctx)) as { content: { text: string }[] }).content[0]!.text;
    await call("standard");
    await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
    for (let i = 1; i <= 2; ++i) assert.equal(await codeReview(a, FAIL_REPORT, i), null);
    assert.match(await call("trivial"), /review_failed/);
    const r = await a.reviewLaunch("[pre-pr] review one more time");
    assert.equal(r.blocked, null);
    a.endRunRecord(r.id, { verdict: "incomplete", reason: "test runner stopped" });
    if (reload) {
      await a.down("reload");
      a = await w.adapter("reload");
    }
    assert.match(await call("trivial"), /review_failed/);
  });
}
