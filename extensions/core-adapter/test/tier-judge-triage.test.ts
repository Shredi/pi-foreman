// Tier judge (ledger item 8): foreman_triage lowers a tier on the foreman's judgement, with `risk`, tier floors and the refusals in order.
// Pure decisions (triage.ts, ledgercall.ts withTier) and the real adapter (the tool, the ledger rewrite, a reload).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { escalate, initialCeremony, userOverride } from "../ceremony.ts";
import { foremanTriage, type TriageFacts } from "../triage.ts";
import { floorOf, riskSet } from "../tierfloor.ts";
import { withTier } from "../ledgercall.ts";
import { world } from "./_r46world.ts";
import { FAIL_REPORT, codeReview } from "./_loopstop.ts";

const OK: TriageFacts = { risk: [], reviewFailed: false, checkpoint: "ok" };
const heavy = () => foremanTriage(initialCeremony("standard"), "heavy", "big", OK) as { state: ReturnType<typeof initialCeremony>; lowered: boolean };
const code = (r: unknown): string | undefined => (r && typeof r === "object" && "code" in r ? String((r as { code: string }).code) : undefined);

test("floors: guard/permission/security/parser/concurrency standard; format/migration/delete heavy; design none", () => {
  assert.deepEqual(floorOf(["guard"]), { tag: "guard", tier: "standard" });
  assert.equal(floorOf(["design"]), null);
  assert.equal(floorOf(["guard", "migration"])?.tier, "heavy");
  assert.deepEqual(riskSet(["delete", "guard", "guard"], ["format"]), ["guard", "format", "delete"]);
});

test("the first triage from the default is not a lowering: no risk needed, floors still apply", () => {
  assert.ok("state" in foremanTriage(initialCeremony("standard"), "trivial", "typo", { reviewFailed: false, checkpoint: "ok" }));
  assert.equal(code(foremanTriage(initialCeremony("standard"), "trivial", "x", { risk: ["delete"], reviewFailed: false, checkpoint: "ok" })), "below_floor");
  assert.equal(code(foremanTriage(initialCeremony("heavy"), "standard", "x", { risk: ["migration"], reviewFailed: false, checkpoint: "ok" })), "below_floor");
});

test("risk_required: a lowering without the risk field; [] is allowed", () => {
  const h = heavy().state;
  assert.equal(code(foremanTriage(h, "standard", "x", { reviewFailed: false, checkpoint: "ok" })), "risk_required");
  const r = foremanTriage(h, "standard", "x", OK);
  assert.ok("state" in r && r.lowered && r.state.tier === "standard");
});

test("user_tier: /ceremony neither raised above nor lowered", () => {
  const u = userOverride(initialCeremony("heavy"), "standard");
  assert.equal(code(foremanTriage(u, "trivial", "x", OK)), "user_tier");
  assert.equal(code(foremanTriage(u, "heavy", "x", OK)), "user_tier");
  assert.ok("state" in foremanTriage(u, "standard", "x", OK));
});

test("below_floor: a declared tag and an earlier recorded tag", () => {
  const h = heavy().state;
  assert.equal(code(foremanTriage(h, "trivial", "x", { ...OK, risk: ["guard"] })), "below_floor");
  const g = foremanTriage(h, "standard", "x", { ...OK, risk: ["security"] }) as { state: typeof h };
  assert.deepEqual(g.state.risks, ["security"]);
  assert.equal(code(foremanTriage(g.state, "trivial", "x", OK)), "below_floor", "a kind recorded earlier keeps its floor");
  const m = foremanTriage(h, "heavy", "x", { ...OK, risk: ["migration"] }) as { state: typeof h };
  assert.equal(code(foremanTriage(m.state, "standard", "x", OK)), "below_floor");
});

test("review_failed beats checkpoint_pending, and both come after below_floor", () => {
  const h = heavy().state;
  assert.equal(code(foremanTriage(h, "standard", "x", { ...OK, reviewFailed: true, checkpoint: "pending" })), "review_failed");
  assert.equal(code(foremanTriage(h, "standard", "x", { ...OK, checkpoint: "pending" })), "checkpoint_pending");
  assert.equal(code(foremanTriage(h, "standard", "x", { ...OK, checkpoint: "changed" })), "checkpoint_pending");
  assert.equal(code(foremanTriage(h, "trivial", "x", { risk: ["guard"], reviewFailed: true, checkpoint: "pending" })), "below_floor");
  assert.ok("state" in foremanTriage(h, "heavy", "x", { ...OK, reviewFailed: true }), "a raise or the same tier is never refused by a failed review");
  assert.ok("state" in foremanTriage(escalate(initialCeremony("standard"), "heavy", "auto", "s"), "heavy", "x", { ...OK, checkpoint: "pending" }));
});

test("withTier: rewrites the line, inserts a missing one, drops only an open V on request, keeps CRLF", () => {
  const led = "# LEDGER\n\nTier: heavy\n\n- [ ] 1. work\n- [ ] V. verify\n";
  assert.equal(withTier(led, "standard", false), "# LEDGER\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
  assert.equal(withTier(led, "trivial", true), "# LEDGER\n\nTier: trivial\n\n- [ ] 1. work\n");
  assert.equal(withTier("# LEDGER\n\n- [x] 1. a\n- [x] V. verify\n", "trivial", true), "# LEDGER\nTier: trivial\n\n- [x] 1. a\n- [x] V. verify\n", "a closed V stays; the missing line is inserted under the title");
  assert.equal(withTier("# L\r\n**Tier:** heavy\r\n- [ ] 1. a\r\n", "standard", false), "# L\r\n**Tier:** standard\r\n- [ ] 1. a\r\n");
});

const call = async (a: Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>, params: Record<string, unknown>) =>
  (await a.tool("foreman_triage")!.execute("tr", { reason: "test", ...params }, undefined, undefined, a.ctx)) as { details: { decision?: string; tier?: string }; content: { text: string }[]; isError?: boolean };

test("adapter: a lowering rewrites the ledger Tier line, a refresh keeps it, and the refusal traces its code", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  assert.equal((await call(a, { tier: "heavy" })).details.tier, "heavy");
  await a.writeLedger("# x\n\nTier: heavy\n\n- [ ] 1. work\n");
  const no = await call(a, { tier: "standard" });
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /\[risk_required\]/);
  const floor = await call(a, { tier: "standard", risk: ["delete"] });
  assert.match(floor.content[0].text, /\[below_floor\]/);
  const ok = await call(a, { tier: "standard", risk: [] });
  assert.equal(ok.details.decision, "lowered");
  const ledger = path.join(w.project, ".workflow", "LEDGER-x.md");
  assert.match(fs.readFileSync(ledger, "utf8"), /^Tier: standard$/m);
  await a.writeLedger(fs.readFileSync(ledger, "utf8")); // a ledger refresh must not raise it back
  assert.equal((await call(a, { tier: "standard", risk: [] })).details.tier, "standard");
  const ev = (await w.traceEvents()).filter((e) => e.event === "triage");
  assert.ok(ev.some((e) => e.decision === "refused" && e.reason === "risk_required"));
  assert.ok(ev.some((e) => e.decision === "refused" && e.reason === "below_floor"));
  assert.ok(ev.some((e) => e.decision === "lowered" && e.from === "heavy" && e.to === "standard"));
});

test("adapter: a lowering to trivial removes the open V item", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "standard" });
  await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
  assert.equal((await call(a, { tier: "trivial", risk: [] })).details.decision, "lowered");
  const text = fs.readFileSync(path.join(w.project, ".workflow", "LEDGER-x.md"), "utf8");
  assert.match(text, /^Tier: trivial$/m);
  assert.doesNotMatch(text, /V\. verify/);
});

test("adapter: checkpoint_pending after a checkpoint with no answer, and again after a reload", async (t) => {
  const w = world(t, { ceremony: { default: "standard", planReview: false } });
  let a = await w.adapter("startup");
  fs.mkdirSync(path.dirname(w.planFile), { recursive: true });
  fs.writeFileSync(w.planFile, "# Widget plan\n\n## For the owner\nWe ship the widget.\n\n## Where this belongs\nThe harness.\n\n## Goal\nShip it.\n");
  await call(a, { tier: "heavy" });
  (a.ctx as unknown as { ui: { select: (...x: unknown[]) => Promise<unknown> } }).ui.select = async () => undefined;
  assert.equal((await a.checkpoint()).decision, "pending");
  const r1 = await call(a, { tier: "standard", risk: [] });
  assert.match(r1.content[0].text, /\[checkpoint_pending\]/);
  a = await w.adapter("reload");
  const r2 = await call(a, { tier: "standard", risk: [] });
  assert.match(r2.content[0].text, /\[checkpoint_pending\]/, "the guard survives a reload");
});

test("adapter: a builder risk tag raises the tier to its floor and records the kind", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "trivial" });
  await a.call("subagent", { agent: "builder", task: "builder the widget", size: { files: ["a.ts"] }, risk: ["migration"] });
  const ev = (await w.traceEvents()).filter((e) => e.event === "triage_escalated" && e.reason === "risk");
  assert.ok(ev.length >= 1, JSON.stringify(await w.traceEvents()));
  const state = w.ceremonyEntries().at(-1)!.data as { tier: string; risks: string[] };
  assert.equal(state.tier, "heavy", "the migration floor");
  assert.deepEqual(state.risks, ["migration"]);
  assert.deepEqual(ev.map((e) => [e.from, e.to, e.tags]), [["trivial", "heavy", "migration"]]);
});

test("adapter: review_failed after FAIL, builder, identical FAIL", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "standard" });
  await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n");
  assert.equal(await codeReview(a, FAIL_REPORT, 1), null);
  assert.equal(await a.launch("builder"), undefined, "the failure does not refuse revisions");
  assert.equal(await codeReview(a, FAIL_REPORT, 2), null);
  assert.equal(await a.launch("builder"), undefined, "a repeated failure refuses no revision either");
  const r = await call(a, { tier: "trivial", risk: [] });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /\[review_failed\]/);
  assert.ok((await w.traceEvents()).some((e) => e.event === "triage" && e.decision === "refused" && e.reason === "review_failed"));
});

test("adapter: ledger_write_failed leaves the tier, the ledger and the risks unchanged", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "heavy" });
  const body = "# x\n\nTier: heavy\n\n- [ ] 1. work\n";
  await a.writeLedger(body);
  const dir = path.join(w.project, ".workflow");
  const ledger = path.join(dir, "LEDGER-x.md");
  fs.chmodSync(dir, 0o555);
  fs.chmodSync(ledger, 0o444);
  try {
    if (process.getuid?.() === 0) return t.skip("root can write a read-only folder");
    const r = await call(a, { tier: "standard", risk: ["guard"] });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /\[ledger_write_failed\]/);
  } finally {
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(ledger, 0o644);
  }
  assert.equal(fs.readFileSync(ledger, "utf8"), body);
  const ok = await call(a, { tier: "standard", risk: [] });
  assert.equal(ok.details.decision, "lowered", "the refusal recorded no guard tag: a floor-free lowering now works");
});

test("adapter: a lowering to trivial after a builder ran succeeds (the pull-request review is the backstop)", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "standard" });
  await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
  assert.equal(await a.launch("builder"), undefined);
  const r = await call(a, { tier: "trivial", risk: [] });
  assert.equal(r.details.decision, "lowered");
  assert.equal(r.details.tier, "trivial");
});

test("adapter: a raise after a lowering to trivial re-appends the V item; a raise then a quick lowering leaves none", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await call(a, { tier: "standard" });
  await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
  const ledger = path.join(w.project, ".workflow", "LEDGER-x.md");
  await call(a, { tier: "trivial", risk: [] });
  assert.doesNotMatch(fs.readFileSync(ledger, "utf8"), /V\. verify/);
  await call(a, { tier: "standard" });
  await call(a, { tier: "trivial", risk: [] }); // lowered again before any deferred V append needs to land
  await new Promise((r) => setTimeout(r, 300));
  assert.doesNotMatch(fs.readFileSync(ledger, "utf8"), /- \[ \] V\./, "no V at trivial");
  await call(a, { tier: "standard" });
  await new Promise((r) => setTimeout(r, 300));
  assert.match(fs.readFileSync(ledger, "utf8"), /- \[ \] V\./, "a raise to standard appends V again");
});
