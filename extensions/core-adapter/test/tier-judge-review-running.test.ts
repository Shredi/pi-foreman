// Tier judge: a lowering is never a way around a review (review_running while a reviewer run is active, review_failed after its FAIL).
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";

type A = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
const call = async (a: A, params: Record<string, unknown>) =>
  (await a.tool("foreman_triage")!.execute("tr", { reason: "test", ...params }, undefined, undefined, a.ctx)) as { details: { decision?: string; tier?: string }; content: { text: string }[]; isError?: boolean };

async function setup(t: Parameters<typeof world>[0]) {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "standard" });
  await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
  assert.equal(await a.launch("builder"), undefined);
  const r = await a.agentLaunch("reviewer", "review the widget");
  assert.equal(r.blocked, null, String(r.blocked));
  return { w, a, id: r.id };
}

test("adapter: a lowering is refused with review_running while a reviewer runs, and works after its PASS", async (t) => {
  const { w, a, id } = await setup(t);
  const no = await call(a, { tier: "trivial", risk: [] });
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /\[review_running\]/);
  assert.match(no.content[0].text, /Wait for the reviewer's verdict/);
  assert.ok((await w.traceEvents()).some((e) => e.event === "triage" && e.decision === "refused" && e.reason === "review_running"));
  await a.endRun(id, "Overall verdict: PASS");
  const ok = await call(a, { tier: "trivial", risk: [] });
  assert.equal(ok.details.decision, "lowered", ok.content[0].text);
  assert.equal(ok.details.tier, "trivial");
});

test("adapter: a lowering after the reviewer's FAIL landed is refused with review_failed", async (t) => {
  const { a, id } = await setup(t);
  assert.match((await call(a, { tier: "trivial", risk: [] })).content[0].text, /\[review_running\]/);
  await a.endRun(id, "Overall verdict: FAIL");
  const no = await call(a, { tier: "trivial", risk: [] });
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /\[review_failed\]/);
});
