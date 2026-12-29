import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { end, launch, persisted, setup, traces, worktree, type Rig, type World } from "./_hsrig.ts";

const PASS = "Overall verdict: PASS";
const FAIL = "1. FAIL src/x.ts:1 broken\nOverall verdict: FAIL";
const runId = (r: { id: string }) => `run-${r.id}`;

async function start(a: Rig, agent: string, task: string, extra: Record<string, unknown> = {}) {
  const r = await launch(a, agent, task, extra);
  assert.equal(r.blocked, null, String(r.blocked));
  return r;
}

async function build(a: Rig, cwd: string) {
  const b = await start(a, "builder", "make the change", { cwd });
  await end(a, b, "builder", "done", cwd);
  return runId(b);
}

async function verify(w: World, r: { id: string }, decision: string, builderRunId?: string) {
  const done = (await traces(w, "review_done")).find((row) => row.runId === runId(r));
  assert.ok(done, `review_done missing for ${runId(r)}`);
  assert.equal(done.decision, decision);
  if (builderRunId === undefined) assert.ok(!Object.hasOwn(done, "builderRunId"), JSON.stringify(done));
  else assert.equal(done.builderRunId, builderRunId);
}

for (const hasFirst of [true, false]) {
  test(`overlapping reviews keep their own start snapshot (${hasFirst ? "B1" : "no completed builder"} at R1)`, async (t) => {
    const { a, w } = await setup(t, { noRepo: true });
    const cwd = w.project;
    const b1 = hasFirst ? await build(a, cwd) : undefined;
    const r1 = await start(a, "reviewer", "[second-opinion] review the first change", { cwd });
    const b2 = await build(a, cwd);
    const r2 = await start(a, "reviewer", "[second-opinion] review the second change", { cwd });
    await end(a, r1, "reviewer", FAIL, cwd);
    await end(a, r2, "reviewer", PASS, cwd);
    await verify(w, r1, "fail", b1);
    await verify(w, r2, "pass", b2);
  });
}

for (const resumePlan of [false, true]) {
  test(`${resumePlan ? "resumed" : "fresh"} plan-review is not linked to a completed builder`, async (t) => {
    const { a, w } = await setup(t, { noRepo: true });
    const cwd = w.project;
    await build(a, cwd);
    const first = await a.reviewLaunch(undefined, { cwd });
    assert.equal(first.blocked, null, String(first.blocked));
    if (!resumePlan) {
      await a.endRunAs(first.id, "reviewer", PASS, cwd);
      await verify(w, first, "pass");
    } else {
      await end(a, first, "reviewer", "no verdict", cwd);
      const resumed = await start(a, "reviewer", "continue", { action: "resume", id: runId(first) });
      assert.equal(a.record(first.id, { verdict: "pass" }), true);
      await a.endRunAs(resumed.id, "reviewer", "report", cwd);
      await verify(w, resumed, "pass");
    }
  });
}

test("high-stakes review uses the reviewed non-git directory, not the session's git checkout", async (t) => {
  const { a, w, root } = await setup(t);
  const other = path.join(root, "outside-git");
  fs.mkdirSync(other);
  const target = await build(a, other);
  await build(a, w.project);
  const pre = await start(a, "reviewer", "[pre-pr] review the branch", { cwd: w.project });
  await end(a, pre, "reviewer", PASS, w.project);
  const r = await start(a, "reviewer", "[high-stakes] review the whole change", { cwd: other });
  await end(a, r, "reviewer", PASS, other);
  await verify(w, r, "pass", target);
});

test("normal FAIL then repair: resume snapshots the repair builder, not the original or next builder", async (t) => {
  const { a, w } = await setup(t);
  w.state.answer = "allow once";
  const cwd = worktree(w, "reviewed");
  const b1 = await build(a, cwd);
  const first = await start(a, "reviewer", "[pre-pr] review the branch", { cwd });
  await end(a, first, "reviewer", FAIL, cwd);
  const b2 = await build(a, cwd);
  const resumed = await start(a, "reviewer", "review the repair", { action: "resume", id: runId(first) });
  await build(a, cwd);
  assert.equal(a.record(first.id, { verdict: "pass" }), true);
  await a.endRunAs(resumed.id, "reviewer", "report", cwd);
  await verify(w, first, "fail", b1);
  await verify(w, resumed, "pass", b2);
});

for (const reload of [false, true]) {
  test(`an incomplete high-stakes review snapshots at resume${reload ? " after reload" : ""}`, async (t) => {
    const { a, w, root } = await setup(t);
    const cwd = path.join(root, "outside-git");
    fs.mkdirSync(cwd);
    const b1 = await build(a, cwd);
    await build(a, w.project);
    const pre = await start(a, "reviewer", "[pre-pr] review the branch", { cwd: w.project });
    await end(a, pre, "reviewer", PASS, w.project);
    const first = await start(a, "reviewer", "[high-stakes] review the whole change", { cwd });
    a.endRunRecord(first.id, { verdict: "incomplete", reason: "checks remain" });
    await persisted(w, (hs) => hs?.incomplete?.runId === runId(first));
    const b2 = await build(a, cwd);
    if (reload) await a.down("reload");
    const parent = reload ? await w.adapter("reload") : a;
    const resumed = await start(parent, "reviewer", "finish the checks", { action: "resume", id: runId(first) });
    await build(parent, cwd);
    assert.equal(a.record(first.id, { verdict: "pass" }), true);
    await parent.endRunAs(resumed.id, "reviewer", "report");
    await verify(w, resumed, "pass", b2);
    await verify(w, first, "incomplete", b1);
  });
}

test("a review ending after reload does not infer a lost snapshot from the current builder", async (t) => {
  const { a, w } = await setup(t, { noRepo: true });
  const cwd = w.project;
  await build(a, cwd);
  const first = await start(a, "reviewer", "[second-opinion] review the change", { cwd });
  await a.down("reload");
  const parent = await w.adapter("reload");
  await build(parent, cwd);
  await parent.endRunAs(first.id, "reviewer", "report", cwd);
  const old = (await traces(w, "review_done")).find((row) => row.runId === runId(first));
  assert.equal(old?.builderRunId, undefined);
});
