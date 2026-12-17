import test from "node:test";
import assert from "node:assert/strict";
import { ChildRuns } from "../runs.ts";
import { world } from "./_r46world.ts";

test("run history keeps all active rows and evicts the oldest ended rows first", () => {
  const runs = new ChildRuns();
  const ids = Array.from({ length: 66 }, (_, i) => `run-${i}`);
  for (const [i, id] of ids.entries()) runs.onLaunched(id, id, ["reviewer"], i);
  assert.deepEqual(runs.activeIds(["reviewer"]), ids);
  runs.onRunEnd(ids[65], 66);
  assert.equal(runs.info(ids[65]), null);
  runs.onRunEnd(ids[64], 67);
  assert.equal(runs.info(ids[64]), null);
  assert.deepEqual(runs.activeIds(["reviewer"]), ids.slice(0, 64));
  runs.onRunEnd(ids[1], 68);
  runs.onRunEnd(ids[0], 69);
  runs.onLaunched("next", "next", ["explorer"], 70);
  assert.equal(runs.info(ids[1]), null);
  assert.deepEqual(runs.info(ids[0]), { ms: 69, cost: 0 });
  assert.equal(runs.anyActive(["reviewer"]), true);
});

test("an active reviewer keeps blocking a lowering after newer finished runs", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  const triage = async (tier: string, extra: Record<string, unknown> = {}) => await a.tool("foreman_triage")!.execute("triage", { tier, risk: [], reason: "Remaining work", ...extra }, undefined, undefined, a.ctx) as { content: { text: string }[]; details: { decision: string } };
  await triage("standard");
  await a.writeLedger("# Ledger\nTier: standard\n\n- [ ] 1. Complete the work\n- [ ] V. Verify\n");
  const review = await a.reviewLaunch("Review a change");
  assert.equal(review.blocked, null);
  assert.match((await triage("trivial")).content[0].text, /review_running/);
  for (let i = 0; i < 64; i++) {
    const run = await a.agentLaunch("explorer", `Read part ${i + 1}`);
    assert.equal(run.blocked, null);
    await a.endRunAs(run.id, "explorer", "Done");
  }
  let asks = 0;
  a.ctx.ui.select = async () => { asks++; return "keep"; };
  const result = await triage("trivial", { scope: { what: "Drop the second change", why: "Only one part remains" } });
  assert.match(result.content[0].text, /review_running.*owner kept/);
  const state = w.ceremonyEntries().at(-1)?.data as { tier: string };
  assert.deepEqual({ asks, decision: result.details.decision, tier: state.tier }, { asks: 1, decision: "refused", tier: "standard" });
});
