import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { CeremonyStateEntry } from "../planstate.ts";
import { world } from "./_r46world.ts";

type Adapter = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;

async function triage(a: Adapter, params: Record<string, unknown> = {}) {
  const result = await a.tool("foreman_triage")!.execute("ask", { tier: "trivial", reason: "Fewer steps", ...params }, undefined, undefined, a.ctx) as { content: { text: string }[] };
  return result.content[0].text;
}

async function bindDuringCheckpoint(t: TestContext, header = "standard") {
  const w = world(t, { ceremony: { default: "heavy", planReview: false } });
  const a = await w.adapter("startup");
  w.state.answer = undefined;
  assert.equal((await a.checkpoint()).decision, "pending");
  w.state.answer = "keep";
  const scope = { what: "Drop the second change", why: "Only one part remains" };
  assert.match(await triage(a, { tier: "standard", risk: [], scope }), /checkpoint_pending.*owner kept/);
  const file = path.join(w.project, ".workflow", "LEDGER-x.md");
  const content = `# Ledger\nTier: ${header}\n\n- [ ] 1. Complete the work\n- [ ] V. Verify\n`;
  assert.equal((await a.checkCall("write", { path: file, content }))?.block, undefined);
  await a.writeLedger(content);
  const state = () => w.ceremonyEntries().at(-1)?.data as CeremonyStateEntry;
  assert.equal(state().tier, "heavy");
  w.state.answer = "approve";
  assert.equal((await a.checkpoint()).decision, "approve");
  return { w, a, file, state };
}

test("an ignored header makes risk mandatory when lowering after checkpoint approval", async (t) => {
  const { a, state } = await bindDuringCheckpoint(t);
  assert.match(await triage(a), /\[risk_required\]/);
  assert.equal(state().tier, "heavy");
  assert.equal(state().tierSource, "ledger");
});

test("lowering an ignored ledger decision with risk rewrites the ledger and drops V", async (t) => {
  const { a, file, state } = await bindDuringCheckpoint(t);
  assert.match(await triage(a, { risk: [] }), /Current ceremony tier: trivial/);
  assert.equal(state().tier, "trivial");
  const ledger = fs.readFileSync(file, "utf8");
  assert.match(ledger, /^Tier: trivial$/m);
  assert.match(ledger, /^- \[ \] 1\. Complete the work$/m);
  assert.doesNotMatch(ledger, /^- \[.\] V\./m);
});

test("resume restores the tier after lowering an ignored ledger decision", async (t) => {
  const { w, a, state } = await bindDuringCheckpoint(t);
  assert.match(await triage(a, { risk: [] }), /Current ceremony tier: trivial/);
  await a.down();
  const resumed = await w.adapter("resume");
  await resumed.command("ceremony", "");
  assert.match(w.notes.at(-1) ?? "", /Current ceremony tier: trivial/);
  assert.equal(state().tier, "trivial");
});

for (const header of ["heavy", "standard"]) {
  test(`heavy with a ${header} ledger header refuses an explorer after ledger archival`, async (t) => {
    const { a, file } = await bindDuringCheckpoint(t, header);
    fs.renameSync(file, path.join(path.dirname(file), "LEDGER-x-archive.md"));
    const launch = await a.launch("explorer");
    assert.equal(launch?.block, true);
    assert.match(launch?.reason ?? "", /ledger/i);
  });
}

test("/ceremony shows the recorded heavy tier after an ignored header and on resume", async (t) => {
  const { w, a } = await bindDuringCheckpoint(t);
  await a.command("ceremony", "");
  assert.match(w.notes.at(-1) ?? "", /Current ceremony tier: heavy \(from the ledger header\)/);
  await a.down();
  const resumed = await w.adapter("resume");
  await resumed.command("ceremony", "");
  assert.match(w.notes.at(-1) ?? "", /Current ceremony tier: heavy \(from the ledger header\)/);
});

for (const tier of ["standard", "trivial"]) {
  test(`/ceremony ${tier} reports the ignored header accurately before and after resume`, async (t) => {
    const w = world(t, { ceremony: { default: "heavy", planReview: false } });
    const a = await w.adapter("startup");
    w.state.answer = undefined;
    assert.equal((await a.checkpoint()).decision, "pending");
    const file = path.join(w.project, ".workflow", "LEDGER-x.md");
    const content = "# Ledger\nTier: standard\n\n- [ ] 1. Complete the work\n- [ ] V. Verify\n";
    assert.equal((await a.checkCall("write", { path: file, content }))?.block, undefined);
    await a.writeLedger(content);
    const state = w.ceremonyEntries().at(-1)?.data as CeremonyStateEntry;
    assert.equal(state.tier, "heavy");
    assert.equal(state.tierSource, "ledger");

    await a.command("ceremony", tier);
    const immediate = w.notes.at(-1);
    assert.match(fs.readFileSync(file, "utf8"), /^Tier: standard$/m);
    await a.down();
    const resumed = await w.adapter("resume");
    await resumed.command("ceremony", "");
    const expected = `Current ceremony tier: ${tier} (set by the user${tier === "standard" ? "" : " (ledger says standard)"}).`;
    assert.deepEqual([immediate, w.notes.at(-1)], [expected, expected]);
  });
}

test("the architecture limits the missing-header standard fallback to legacy bindings", () => {
  const architecture = fs.readFileSync(new URL("../../../design/architecture.md", import.meta.url), "utf8");
  const ledger = architecture.split("\n").find((line) => line.startsWith("The foreman creates the ledger")) ?? "";
  assert.match(ledger, /No recognized header means no tier change at binding\./);
  assert.match(ledger, /Only a legacy binding with no saved ceremony state can use the missing-header fallback, and only to raise the default to `standard`\./);
});
