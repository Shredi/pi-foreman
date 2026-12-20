// Code no longer compares files/classes or finding text across rounds. The cap counts primary verdicts, including high stakes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build, endRecord, launch, setup, type Rig } from "./_hsrig.ts";
import type { RecSpec } from "./_verdict-rig.ts";

const pass = { verdict: "pass" } as const;
const fail = (text: string): RecSpec => ({ verdict: "fail", findings: [{ kind: "defect", file: "src/x.ts", class: "race", text }] });
const review = (a: Rig, cwd: string, task: string) => launch(a, "reviewer", task, { cwd });
const stopped = async (a: Rig, cwd: string) => (await launch(a, "builder", "more work", { cwd, size: { files: ["src/x.ts"] } })).blocked ?? "";

async function due(t: Parameters<typeof setup>[0]) {
  const { w, a } = await setup(t, { onMain: true, ceremony: { reviewPerRevision: false } });
  w.state.answer = "allow once";
  await build(a, { size: { files: ["src/x.ts"] }, risk: ["design"] }, w.project);
  return { w, a };
}

test("high-stakes FAIL then item FAIL with different findings stops the checkout after reload", async (t) => {
  const { w, a } = await due(t);
  const hs = await review(a, w.project, "[high-stakes] review the branch");
  assert.equal(hs.blocked, null);
  await endRecord(a, hs, "reviewer", fail("high-stakes defect"), w.project);
  assert.equal(await stopped(a, w.project), "", "the PASS before high-stakes reset the counter");
  await a.down();
  const b = await w.adapter("reload");
  const item = await review(b, w.project, "review the item");
  assert.equal(item.blocked, null);
  await endRecord(b, item, "reviewer", { verdict: "fail", findings: [{ kind: "defect", text: "different item defect" }] }, w.project);
  assert.match(await stopped(b, w.project), /\[review_loop\].*cap[\s\S]*different item defect/i);
});

test("an already-running high-stakes PASS resets the cap between two same-finding code FAILs", async (t) => {
  const { w, a } = await due(t);
  const hs = await review(a, w.project, "[high-stakes] review the branch");
  assert.equal(hs.blocked, null);
  const first = await review(a, w.project, "review the item");
  assert.equal(first.blocked, null);
  await endRecord(a, first, "reviewer", fail("same defect"), w.project);
  await endRecord(a, hs, "reviewer", pass, w.project);
  const second = await review(a, w.project, "review the item again");
  assert.equal(second.blocked, null);
  await endRecord(a, second, "reviewer", fail("same defect"), w.project);
  assert.equal(await stopped(a, w.project), "");
});

test("an item PASS resets the cap between same-finding FAILs", async (t) => {
  const { w, a } = await setup(t, { ceremony: { reviewPerRevision: false } });
  for (const spec of [fail("same defect"), pass, fail("same defect")]) {
    const r = await review(a, w.project, "review the item");
    assert.equal(r.blocked, null);
    await endRecord(a, r, "reviewer", spec, w.project);
  }
  assert.equal(await stopped(a, w.project), "");
});
