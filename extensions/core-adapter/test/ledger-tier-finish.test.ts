import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { boundLedger, markerPath } from "../marker.ts";
import { end, setup, settle } from "./_hsrig.ts";
import { codeReview, FAIL_REPORT } from "./_loopstop.ts";
import type { CeremonyStateEntry } from "../planstate.ts";

const ledgerText = (tier: string) => `# Ledger\nTier: ${tier}\n\n- [x] 1. Complete the work\n- [x] V. fresh-eyes verification passed\n`;
const dirty = (project: string) => fs.writeFileSync(path.join(project, "change.ts"), "export {};\n");
const keep = { tier: "standard", reason: "Fewer steps", risk: [], scope: { what: "Drop the second part", why: "Only one part remains" } };

for (const { testCase, from, header, tier, blocked, resume } of [
  { testCase: "failed review and owner keep, immediate", from: "heavy", header: "standard", tier: "heavy", blocked: "review_failed" },
  { testCase: "failed review and owner keep, resumed", from: "heavy", header: "standard", tier: "heavy", blocked: "review_failed", resume: true },
  { testCase: "failed review and owner keep, resumed with no valid header", from: "heavy", header: "standard", tier: "heavy", blocked: "review_failed", resume: "invalid" },
  { testCase: "running review that ends in FAIL", from: "heavy", header: "standard", tier: "heavy", blocked: "review_running" },
  { testCase: "pending checkpoint that is then approved", from: "heavy", header: "standard", tier: "heavy", blocked: "checkpoint_pending" },
  { testCase: "recorded risk floor", from: "heavy", header: "standard", tier: "heavy", blocked: "below_floor" },
  { testCase: "allowed lowering", from: "heavy", header: "standard", tier: "standard" },
  { testCase: "equal header", from: "heavy", header: "heavy", tier: "heavy" },
  { testCase: "raising header", from: "standard", header: "heavy", tier: "heavy" },
  { testCase: "user tier", from: "heavy", header: "standard", tier: "heavy" },
]) {
  test(`binding a valid ledger header enforces finish: ${testCase}`, async (t) => {
    const { w, a, root } = await setup(t, {
      noOwner: true,
      ceremony: { default: from, planReview: false },
      world: { config: { ladder: { sizing: { enabled: true } } } },
    });
    dirty(w.project);
    let running: Awaited<ReturnType<typeof a.reviewLaunch>> | undefined;
    if (blocked === "review_failed") assert.equal(await codeReview(a, FAIL_REPORT), null);
    if (blocked === "review_running") {
      const review = await a.reviewLaunch("Review the change");
      assert.equal(review.blocked, null);
      running = review;
    }
    if (blocked === "checkpoint_pending") {
      w.state.answer = undefined;
      assert.equal((await a.checkpoint()).decision, "pending");
    }
    if (blocked === "below_floor") {
      const builder = await a.agentLaunch("builder", "Complete the work", { size: { files: ["change.ts"] }, risk: ["migration"] });
      assert.match(builder.blocked ?? "", /plan_required/);
    }
    if (blocked) {
      w.state.answer = "keep";
      const scope = blocked === "below_floor" ? { ...keep.scope, risks: ["migration"] } : keep.scope;
      const triage = await a.tool("foreman_triage")!.execute("ask", { ...keep, scope }, undefined, undefined, a.ctx) as { content: { text: string }[] };
      assert.match(triage.content[0].text, new RegExp(`${blocked}.*owner kept`));
    }
    if (testCase === "user tier") await a.command("ceremony", tier);
    const file = path.join(w.project, ".workflow", "LEDGER-x.md");
    const input = { path: file, content: ledgerText(header) };
    assert.equal((await a.checkCall("write", input))?.block, undefined);
    await a.writeLedger(input.content);
    const markerDir = path.join(root, "agent", "pi-foreman", "state");
    const state = () => w.ceremonyEntries().at(-1)?.data as CeremonyStateEntry;
    assert.equal(boundLedger(markerDir, a.ctx.sessionManager.getSessionId()), file);
    assert.equal(state().tier, tier);
    if (running) await end(a, { ...running, task: "Review the change" }, "reviewer", FAIL_REPORT);
    if (blocked === "checkpoint_pending") {
      w.state.answer = "approve";
      assert.equal((await a.checkpoint()).decision, "approve");
    }
    if (resume) await a.down();
    if (resume === "invalid") fs.writeFileSync(file, ledgerText("unknown"));
    const active = resume ? await w.adapter("resume") : a;
    assert.equal(boundLedger(markerDir, active.ctx.sessionManager.getSessionId()), file);
    assert.equal(state().tier, tier);
    assert.match(await settle(active), new RegExp(`finish refused: tier ${tier} requires builder, reviewer`));
  });
}

for (const [testCase, from, header, tier] of [
  ["lower", "heavy", "standard", "heavy"],
  ["equal", "heavy", "heavy", "heavy"],
  ["higher", "standard", "heavy", "heavy"],
  ["invalid", "heavy", "unknown", null],
  ["no binding", "heavy", null, null],
] as const) {
  test(`legacy resume without a saved ceremony entry: ${testCase} header`, async (t) => {
    const { w, a, root } = await setup(t, { noOwner: true, ceremony: { default: from, planReview: false } });
    dirty(w.project);
    const file = path.join(w.project, ".workflow", "LEDGER-x.md");
    const sessionId = a.ctx.sessionManager.getSessionId();
    const markerDir = path.join(root, "agent", "pi-foreman", "state");
    if (header) {
      fs.writeFileSync(file, ledgerText(header));
      const marker = markerPath(markerDir, sessionId);
      const saved = JSON.parse(fs.readFileSync(marker, "utf8")) as Record<string, unknown>;
      fs.writeFileSync(marker, JSON.stringify({ ...saved, ledger: file }));
    }
    await a.down();
    for (const entry of w.ceremonyEntries()) w.entries.splice(w.entries.indexOf(entry), 1);
    const resumed = await w.adapter("resume");
    assert.equal(boundLedger(markerDir, resumed.ctx.sessionManager.getSessionId()), header ? file : null);
    const finish = await settle(resumed);
    if (tier) assert.match(finish, new RegExp(`finish refused: tier ${tier} requires builder, reviewer`));
    else assert.equal(finish, "");
  });
}
