// A tier lowering stays refused while the latest code review of the scope FAILed (read from the review records), after reload, in a fork and
// when an earlier review ended without a verdict; an owner reset lifts it. Ported from the paired probes against main (triage-fork-I1, triage-fork-id-I1).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tick, world } from "./_r46world.ts";
import { FAIL_REPORT, codeReview, type Adapter } from "./_loopstop.ts";

const LEDGER = "# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n";
const triage = (a: Adapter, tier: string) => a.tool("foreman_triage")!.execute("tr", { tier, risk: [], reason: "test" }, undefined, undefined, a.ctx);
const opts = { ceremony: { default: "standard", reviewPerRevision: false } };

async function twoFails(t: Parameters<typeof world>[0], pending: boolean) {
  const w = world(t, opts);
  const a = await w.adapter("startup");
  assert.equal(((await triage(a, "standard")) as { details: { tier: string } }).details.tier, "standard");
  await a.writeLedger(LEDGER);
  const open = pending ? await a.reviewLaunch("review pending") : null;
  assert.equal(open?.blocked ?? null, null);
  assert.equal(await codeReview(a, FAIL_REPORT, 1), null);
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await codeReview(a, FAIL_REPORT, 2), null);
  if (open) a.endRunRecord(open.id, { verdict: "incomplete", reason: "out of time" });
  await tick(100);
  return { w, a };
}
const refused = (r: unknown) => assert.match((r as { content: { text: string }[] }).content[0].text, /review_failed/);
const ledgerText = (w: { project: string }) => fs.readFileSync(path.join(w.project, ".workflow/LEDGER-x.md"), "utf8");

for (const mode of ["reload", "fork"] as const) {
  test(`triage: two identical FAILs, ${mode}: lowering refused`, async (t) => {
    const { w, a } = await twoFails(t, false);
    await a.down(mode);
    const b = await w.adapter(mode);
    refused(await triage(b, "trivial"));
  });
}

test("triage: a pending review ending incomplete after two FAILs keeps the lowering refused, V stays, also after reload", async (t) => {
  const { w, a } = await twoFails(t, true);
  refused(await triage(a, "trivial"));
  assert.match(ledgerText(w), /- \[ \] V\. verify/);
  await a.down("reload");
  refused(await triage(await w.adapter("reload"), "trivial"));
  assert.match(ledgerText(w), /- \[ \] V\. verify/);
});

test("triage: a fork with its own session id keeps the refusal before any owner reset", async (t) => {
  const w = world(t, opts);
  const a = await w.adapter("startup");
  await triage(a, "standard");
  await a.writeLedger(LEDGER);
  assert.equal(await codeReview(a, FAIL_REPORT, 1), null);
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await codeReview(a, FAIL_REPORT, 2), null);
  const entries = structuredClone(w.entries);
  await a.down("fork");
  const f = world(t, opts);
  f.entries.push(...entries);
  const b = await f.adapter("fork");
  assert.notEqual(a.ctx.sessionManager.getSessionId(), b.ctx.sessionManager.getSessionId());
  await b.writeLedger(LEDGER);
  refused(await triage(b, "trivial"));
});

test("triage: an owner prompt lifts the hold a lost gate left, and the lift survives a reload", async (t) => {
  const { w, a } = await twoFails(t, true);
  refused(await triage(a, "trivial"));
  await a.ownerPrompt();
  await a.down("reload");
  const b = await w.adapter("reload");
  const r = (await triage(b, "trivial")) as { isError?: boolean; content: { text: string }[] };
  assert.ok(!/review_failed/.test(r.content[0].text), r.content[0].text);
});
