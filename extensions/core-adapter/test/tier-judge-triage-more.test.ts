// Tier judge (ledger item 8), second half of the adapter cases (plan section 6): the checkpoint guard in every status and across reloads, the approval store,
// recorded risks across a reload, the builder launch risk (tier, record, plan_required), sizing off, and the sticky high-stakes heavy reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { world } from "./_r46world.ts";
import { build, commitIn, prNote, REMINDER, setup, stakes } from "./_hsrig.ts";

type A = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
const PLAN = "# Widget plan\n\n## For the owner\nWe ship the widget.\n\n## Where this belongs\nThe harness.\n\n## Goal\nShip it.\n";
const call = async (a: A, params: Record<string, unknown>) =>
  (await a.tool("foreman_triage")!.execute("tr", { reason: "test", ...params }, undefined, undefined, a.ctx)) as { details: { decision?: string; tier?: string }; content: { text: string }[]; isError?: boolean };
const entry = (w: ReturnType<typeof world>) => w.ceremonyEntries().at(-1)!.data as { tier: string; risks?: string[]; userTier: string | null };
const answer = (a: A, v: string | undefined) => void ((a.ctx as unknown as { ui: { select: () => Promise<unknown> } }).ui.select = async () => v);

async function heavyWithPlan(t: Parameters<typeof world>[0], tier = "standard") {
  const w = world(t, { ceremony: { default: tier, planReview: false } });
  const a = await w.adapter("startup");
  fs.writeFileSync(w.planFile, PLAN);
  await call(a, { tier: "heavy" });
  return { w, a };
}

for (const [label, ans, status] of [["revise", "revise", "revise"], ["rejected", "reject", "rejected"]] as const) {
  test(`adapter: checkpoint_pending when the checkpoint answer was ${label}`, async (t) => {
    const { a } = await heavyWithPlan(t);
    answer(a, ans);
    assert.equal((await a.checkpoint()).decision, status === "rejected" ? "reject" : "revise");
    const r = await call(a, { tier: "standard", risk: [] });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /\[checkpoint_pending\]/);
  });
}

test("adapter: checkpoint_pending when the approved plan changed afterwards; the unchanged approved plan lets the lowering through", async (t) => {
  const { w, a } = await heavyWithPlan(t);
  answer(a, "approve");
  assert.equal((await a.checkpoint()).decision, "approve");
  fs.appendFileSync(w.planFile, "\nOne more step.\n");
  const r = await call(a, { tier: "standard", risk: [] });
  assert.match(r.content[0].text, /\[checkpoint_pending\]/);
  fs.writeFileSync(w.planFile, PLAN); // the approved version again
  assert.equal((await call(a, { tier: "standard", risk: [] })).details.decision, "lowered");
});

test("adapter: a pending checkpoint guard survives a second reload", async (t) => {
  const { w, a } = await heavyWithPlan(t);
  answer(a, undefined);
  assert.equal((await a.checkpoint()).decision, "pending");
  await a.down();
  const b = await w.adapter("reload");
  assert.match((await call(b, { tier: "standard", risk: [] })).content[0].text, /\[checkpoint_pending\]/);
  await b.down();
  const c = await w.adapter("reload");
  assert.match((await call(c, { tier: "standard", risk: [] })).content[0].text, /\[checkpoint_pending\]/, "the guard persisted again from the restored value");
});

test("adapter: an approval restored from the approval store lets the lowering through", async (t) => {
  const w = world(t, { ceremony: { default: "heavy", planReview: false } });
  const a = await w.adapter("startup");
  answer(a, "approve");
  assert.equal((await a.checkpoint()).decision, "approve");
  await a.down();
  w.entries.length = 0; // no ceremony-state entry: only the approval store brings the approval back
  const b = await w.adapter("reload");
  await call(b, { tier: "heavy" }); // the first triage from the default is no lowering: record heavy, then lower it
  const r = await call(b, { tier: "standard", risk: [] });
  assert.equal(r.details.decision, "lowered", r.content[0].text);
});

test("adapter: the recorded risk kinds are persisted and survive a reload (the floor holds after it)", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "heavy" });
  assert.equal((await call(a, { tier: "standard", risk: ["security"] })).details.decision, "lowered");
  assert.deepEqual(entry(w).risks, ["security"]);
  await a.down();
  const b = await w.adapter("reload");
  const r = await call(b, { tier: "trivial", risk: [] });
  assert.match(r.content[0].text, /\[below_floor\]/, "the kind recorded before the reload keeps its floor");
  assert.deepEqual(entry(w).risks, ["security"]);
});

test("adapter: a builder risk tag under a /ceremony tier raises the tier like other automatic raises and records the tag", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await a.command("ceremony", "trivial");
  assert.equal(entry(w).tier, "trivial");
  await a.agentLaunch("builder", "build the widget", { size: { files: ["a.ts"] }, risk: ["migration"] });
  assert.equal(entry(w).tier, "heavy");
  assert.deepEqual(entry(w).risks, ["migration"]);
  const ev = (await w.traceEvents()).filter((e) => e.event === "triage_escalated" && e.reason === "risk");
  assert.deepEqual(ev.map((e) => [e.from, e.to, e.tags]), [["trivial", "heavy", "migration"]]);
});

test("adapter: a heavy-floor tag on a builder launch at standard leads to plan_required, and the tag is recorded", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "standard" });
  const l = await a.agentLaunch("builder", "build the widget", { size: { files: ["a.ts"] }, risk: ["format"] });
  assert.match(l.blocked ?? "", /\[launch_refused:plan_required\]/);
  assert.equal(entry(w).tier, "heavy");
  assert.deepEqual(entry(w).risks, ["format"]);
});

test("adapter: a guard-floor tag raises trivial to standard on a launch and nothing else (design sets no floor)", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "trivial" });
  await a.agentLaunch("builder", "build the widget", { size: { files: ["a.ts"] }, risk: ["design"] });
  assert.equal(entry(w).tier, "trivial", "design: no floor");
  assert.deepEqual(entry(w).risks, ["design"]);
  await a.agentLaunch("builder", "build the widget", { size: { files: ["a.ts"] }, risk: ["guard"] });
  assert.equal(entry(w).tier, "standard");
});

test("adapter: with sizing off a builder launch's risk is ignored, but the triage risk still sets the floors", async (t) => {
  const w = world(t, { ceremony: { default: "standard" }, config: { ladder: { sizing: { enabled: false } } } });
  const a = await w.adapter("startup");
  await call(a, { tier: "trivial" });
  await a.agentLaunch("builder", "build the widget", { risk: ["migration"] });
  assert.equal(entry(w).tier, "trivial", "the field is stripped and ignored");
  assert.deepEqual(entry(w).risks ?? [], []);
  await call(a, { tier: "heavy" });
  const r = await call(a, { tier: "standard", risk: ["delete"] });
  assert.match(r.content[0].text, /\[below_floor\]/);
});

test("adapter: the sticky high-stakes heavy reason survives a foreman lowering", async (t) => {
  const { w, a } = await setup(t, { tier: "heavy", noOwner: true });
  await call(a, { tier: "heavy" });
  await a.writeLedger("# Ledger: x\nTier: heavy\n\n- [ ] 1. item\n- [ ] V. fresh-eyes verification passed\n");
  commitIn(w.project, "src/a/x.ts");
  await build(a);
  assert.deepEqual(await stakes(w), ["heavy"]);
  assert.match(await prNote(a), REMINDER);
  assert.equal((await call(a, { tier: "standard", risk: [] })).details.decision, "lowered");
  assert.match(await prNote(a), REMINDER, "the heavy reason stays after the lowering");
  assert.deepEqual(await stakes(w), ["heavy"], "no second record");
});
