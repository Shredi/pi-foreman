// D128: a re-review keeps open high-stakes findings and, after a cap lift, the latest FAIL's cap entries, not superseded findings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build, end, hsRun, launch, setup, settle } from "./_hsrig.ts";

const EARLIER = "[pi-foreman earlier findings]";
const HS = "[pi-foreman high-stakes findings]";

async function normalFail(a: Awaited<ReturnType<typeof setup>>["a"], cwd: string) {
  const s = await launch(a, "reviewer", "review items 1", { cwd });
  assert.equal(s.blocked, null, String(s.blocked));
  await end(a, s, "reviewer", "1. FAIL src/n.ts:2 normal problem\nOverall verdict: FAIL", cwd);
  return s;
}

test("high-stakes FAIL then normal FAIL: the next re-review gets both blocks", async (t) => {
  const { w: { project: cwd }, a } = await setup(t);
  await build(a, {}, cwd);
  await hsRun(a, "FAIL", cwd);
  await normalFail(a, cwd);
  await settle(a);
  assert.match((await launch(a, "reviewer", "review items 1", { cwd })).blocked ?? "", /\[review_loop\]/);
  await a.ownerPrompt();
  const next = await launch(a, "reviewer", "review items 1", { cwd });
  assert.equal(next.blocked, null, String(next.blocked));
  const task = String(next.input.task);
  assert.ok(task.includes(HS), task);
  assert.ok(task.includes(EARLIER) && task.includes("normal problem"), task);
});

test("normal FAIL then high-stakes FAIL: only the high-stakes findings survive the cap lift", async (t) => {
  const { w: { project: cwd }, a } = await setup(t);
  await build(a, {}, cwd);
  const hs = await launch(a, "reviewer", "[high-stakes] review the whole change", { cwd }); // launched while the PASS stands, ends after the normal FAIL
  assert.equal(hs.blocked, null, String(hs.blocked));
  await end(a, await launch(a, "builder", "fix it", { cwd }), "builder", "done", cwd);
  await normalFail(a, cwd);
  await end(a, hs, "reviewer", "1. FAIL src/x.ts:1 broken\nOverall verdict: FAIL", cwd);
  await settle(a);
  assert.match((await launch(a, "reviewer", "review items 1", { cwd })).blocked ?? "", /\[review_loop\]/);
  await a.ownerPrompt();
  const next = await launch(a, "reviewer", "review items 1", { cwd });
  assert.equal(next.blocked, null, String(next.blocked));
  const task = String(next.input.task);
  assert.match(task, /\[pi-foreman high-stakes findings\][\s\S]*?src\/x\.ts:1 broken/);
  assert.match(task, /\[pi-foreman earlier findings\][\s\S]*?F1 defect:.*broken/);
  assert.doesNotMatch(task, /normal problem/);
});
