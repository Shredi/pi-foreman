import assert from "node:assert/strict";
import { test } from "node:test";
import { latestCeremonyState } from "../planstate.ts";
import { PressureSampler } from "../pressure.ts";
import { build, commitIn, end, endRecord, launch, pr, setup, settle, worktree, type Rig } from "./_hsrig.ts";
import type { RecSpec } from "./_verdict-rig.ts";

const prePr = "[pre-pr] review the branch";
const stakes = "[high-stakes] review the branch";
const pass = { verdict: "pass" } as const;
const fail = (text: string): RecSpec => ({ verdict: "fail", findings: [{ kind: "defect", file: "src/x.ts", line: 9, text }] });
const complete = (a: Rig, id: string, output = "see record") => a.endEvent({ runId: `run-${id}`, agent: "reviewer", success: true, status: "completed", results: [{ agent: "reviewer", success: true, status: "completed", output }] });
async function review(a: Rig, cwd: string, task: string) {
  const r = await launch(a, "reviewer", task, { cwd });
  assert.equal(r.blocked, null, String(r.blocked));
  return r;
}

for (const occasion of ["item", "pre-pr"]) for (const restoredFirst of [true, false]) {
  test(`${occasion} overlap: ${restoredFirst ? "restored FAIL" : "fresh PASS"} ends first`, async (t) => {
    const { w, a } = await setup(t, { ceremony: { reviewPerRevision: false } });
    const cwd = worktree(w, "target", true);
    const task = occasion === "item" ? "review the revision" : prePr;
    const old = await review(a, cwd, task);
    await a.down("reload");
    const b = await w.adapter("reload");
    const fresh = await review(b, cwd, task);
    const completeOld = () => { assert.ok(a.record(old.id, fail("restored defect"))); complete(b, old.id); };
    const order = restoredFirst ? [old, fresh] : [fresh, old];
    const current = () => latestCeremonyState(w.ceremonyEntries());
    if (restoredFirst) {
      completeOld();
      await pr(b, { head: "target" });
      assert.equal(current()?.capCount?.[cwd], 1);
      await endRecord(b, fresh, "reviewer", pass, cwd);
    } else {
      await endRecord(b, fresh, "reviewer", pass, cwd);
      assert.equal(current()?.capCount?.[cwd] ?? 0, 0);
      completeOld();
    }
    complete(b, old.id);
    complete(b, fresh.id);
    await pr(b, { head: "target" });
    assert.equal(current()?.capCount?.[cwd] ?? 0, restoredFirst ? 0 : 1);
    assert.deepEqual(current()?.reviews.filter(({ run }) => order.some(({ id }) => run === `run-${id}`)).map(({ run, cwd, occasion }) => [run, cwd, occasion]), order.map(({ id }) => [`run-${id}`, cwd, occasion]));
  });
}

for (const last of [false, true]) for (const spec of [fail("restored defect"), pass]) {
  test(`high-stakes reload reserves its ${last ? "last" : "first"} slot: restored ${spec.verdict.toUpperCase()}`, async (t) => {
    const { w, a } = await setup(t);
    const cwd = w.project;
    commitIn(cwd, "src/x.ts");
    await build(a, { risk: ["design"], size: { files: ["src/x.ts"] } }, cwd);
    if (last) {
      await endRecord(a, await review(a, cwd, stakes), "reviewer", fail("first defect"), cwd);
      await endRecord(a, await review(a, cwd, prePr), "reviewer", pass, cwd);
      assert.equal(await pr(a), "");
    }
    const old = await review(a, cwd, stakes);
    assert.match((await launch(a, "reviewer", stakes, { cwd })).blocked ?? "", /high_stakes_done/);
    await a.down("reload");
    const b = await w.adapter("reload");
    assert.match((await launch(b, "reviewer", stakes, { cwd })).blocked ?? "", /high_stakes_done/);
    assert.ok(a.record(old.id, spec));
    complete(b, old.id, "restored defect");
    const gate = await pr(b);
    complete(b, old.id);
    const saved = latestCeremonyState(w.ceremonyEntries());
    assert.equal(saved?.highStakes?.runs.length, last ? 2 : 1);
    assert.equal(saved?.capCount?.[cwd] ?? 0, spec.verdict === "fail" ? 1 : 0);
    if (spec.verdict === "fail") {
      assert.match(gate, /high_stakes_failed/);
      assert.match(await settle(b), /high-stakes review[\s\S]*FAILED/);
      assert.match(String((await review(b, cwd, prePr)).input.task), /high-stakes findings[\s\S]*restored defect/);
    } else {
      assert.equal(gate, "");
      assert.match((await launch(b, "reviewer", stakes, { cwd })).blocked ?? "", /high_stakes_done/);
    }
  });
}

for (const restoredFirst of [true, false]) test(`mixed overlap: ${restoredFirst ? "restored high-stakes FAIL" : "fresh pre-pr PASS"} ends first`, async (t) => {
  const { w, a } = await setup(t);
  const cwd = w.project;
  commitIn(cwd, "src/x.ts");
  await build(a, {}, cwd);
  const old = await review(a, cwd, stakes);
  await a.down("reload");
  const b = await w.adapter("reload");
  const fresh = await review(b, cwd, prePr);
  assert.doesNotMatch(String(fresh.input.task), /high-stakes findings/);
  if (!restoredFirst) await endRecord(b, fresh, "reviewer", pass, cwd);
  assert.ok(a.record(old.id, fail("restored defect")));
  complete(b, old.id, "restored defect");
  if (restoredFirst) await endRecord(b, fresh, "reviewer", pass, cwd);
  assert.match(await pr(b), /high_stakes_failed/);
  assert.match(await settle(b), /high-stakes review[\s\S]*FAILED/);
  assert.equal(latestCeremonyState(w.ceremonyEntries())?.capCount?.[cwd] ?? 0, restoredFirst ? 0 : 1);
  assert.match(String((await review(b, cwd, prePr)).input.task), /high-stakes findings[\s\S]*restored defect/);
});

test("restored pre-pr PASS clears only the high-stakes FAIL it received", async (t) => {
  const { w, a } = await setup(t);
  const cwd = w.project;
  const other = worktree(w, "other", true);
  commitIn(cwd, "src/x.ts");
  await build(a, {}, cwd);
  await end(a, await review(a, cwd, stakes), "reviewer", "1. FAIL src/x.ts:9 primary defect\nOverall verdict: FAIL", cwd);
  const normal = await review(a, cwd, prePr);
  assert.match(String(normal.input.task), /high-stakes findings[\s\S]*primary defect/);
  await build(a, {}, other);
  await endRecord(a, await review(a, other, stakes), "reviewer", fail("unrelated defect"), other);
  await a.down("reload");
  const b = await w.adapter("reload");
  assert.ok(a.record(normal.id, pass));
  complete(b, normal.id);
  assert.equal(await pr(b), "");
  assert.match(await pr(b, { head: "other" }), /high_stakes_failed/);
  assert.deepEqual(latestCeremonyState(w.ceremonyEntries())?.highStakes?.runs.map(({ cleared }) => cleared), [true, false]);
});

test("restored high-stakes incomplete releases only its own checkout's reservation", async (t) => {
  const { w, a } = await setup(t);
  const cwd = w.project;
  const sibling = worktree(w, "sibling", true);
  await build(a, {}, cwd);
  await build(a, {}, sibling);
  const old = await review(a, cwd, stakes);
  await a.down("reload");
  const b = await w.adapter("reload");
  const other = await review(b, sibling, stakes);
  assert.match((await launch(b, "reviewer", stakes, { cwd })).blocked ?? "", /high_stakes_done/);
  assert.ok(a.record(old.id, { verdict: "incomplete", reason: "work remains" }));
  complete(b, old.id);
  const next = await review(b, cwd, stakes);
  await endRecord(b, next, "reviewer", pass, cwd);
  await endRecord(b, other, "reviewer", pass, sibling);
  assert.deepEqual(latestCeremonyState(w.ceremonyEntries())?.highStakes?.runs.map(({ cwd }) => cwd), [cwd, sibling]);
});

test("parallel high-stakes launch checks cannot both reserve one checkout", async (t) => {
  const { w, a } = await setup(t);
  await build(a, {}, w.project);
  const [first, second] = await Promise.all([launch(a, "reviewer", stakes, { cwd: w.project }), launch(a, "reviewer", stakes, { cwd: w.project })]);
  assert.equal([first, second].filter(({ blocked }) => blocked === null).length, 1);
  assert.match(first.blocked ?? second.blocked ?? "", /high_stakes_done/);
});

test("verdict delivered late in shutdown is saved before reload", async (t) => {
  const { w, a } = await setup(t);
  const cwd = w.project;
  await endRecord(a, await review(a, cwd, prePr), "reviewer", fail("first defect"), cwd);
  const last = await review(a, cwd, prePr);
  let delivered = false;
  const stub = t.mock.method(PressureSampler.prototype, "stop", function (this: PressureSampler) {
    stub.mock.restore();
    delivered = true;
    assert.ok(a.record(last.id, fail("late defect")));
    complete(a, last.id);
    return this.stop();
  });
  await a.down("reload");
  assert.ok(delivered);
  assert.equal(latestCeremonyState(w.ceremonyEntries())?.capCount?.[cwd], 2);
  const b = await w.adapter("reload");
  complete(b, last.id);
  assert.match((await launch(b, "builder", "fix the work", { cwd })).blocked ?? "", /\[review_loop\][\s\S]*late defect/);
  assert.equal(latestCeremonyState(w.ceremonyEntries())?.capCount?.[cwd], 2);
});

for (const reload of [false, true]) for (const targetHere of [false, true]) for (const failHere of [false, true]) {
  const place = (here: boolean) => here ? "session" : "sibling";
  test(`normal resume: ${place(targetHere)} target, ${place(failHere)} FAIL${reload ? " after reload" : ""}`, async (t) => {
    const { w, a } = await setup(t);
    const sibling = worktree(w, "extra", true);
    commitIn(w.project, "src/x.ts");
    const target = targetHere ? w.project : sibling;
    const cwd = failHere ? w.project : sibling;
    const pre = await review(a, target, prePr);
    await endRecord(a, pre, "reviewer", pass, target);
    if (target !== cwd) await endRecord(a, await review(a, cwd, prePr), "reviewer", pass, cwd);
    await endRecord(a, await review(a, cwd, stakes), "reviewer", fail("high-stakes defect"), cwd);
    if (reload) await a.down("reload");
    const b = reload ? await w.adapter("reload") : a;
    const input = { action: "resume", id: `run-${pre.id}`, message: "Review the corrections." };
    const result = await b.checkCall("subagent", input);
    if (target === cwd) assert.match(result?.reason ?? "", /high_stakes_unrevised/);
    else assert.equal(result, undefined);
  });
}
