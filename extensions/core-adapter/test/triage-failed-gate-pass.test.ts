// A PASS after the FAIL resolves it: the lowering is allowed again (no over-refusal by the failed-gate term).
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";
import { codeReview, FAIL_REPORT } from "./_loopstop.ts";

test("foreman_triage: a PASS after a FAIL and an incomplete review allows the lowering again", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const call = async (tier: string): Promise<string> => ((await a.tool("foreman_triage")!.execute("tr", { tier, risk: [], reason: "test" }, undefined, undefined, a.ctx)) as { content: { text: string }[] }).content[0]!.text;
  await call("standard");
  await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
  assert.equal(await codeReview(a, FAIL_REPORT, 1), null);
  assert.match(await call("trivial"), /review_failed/);
  const r = await a.reviewLaunch("[pre-pr] review one more time");
  assert.equal(r.blocked, null);
  a.endRunRecord(r.id, { verdict: "incomplete", reason: "test runner stopped" });
  assert.match(await call("trivial"), /review_failed/);
  assert.equal(await codeReview(a, "Overall verdict: PASS", 2), null);
  assert.doesNotMatch(await call("trivial"), /review_failed/);
});
