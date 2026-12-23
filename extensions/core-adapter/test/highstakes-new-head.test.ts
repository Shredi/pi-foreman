import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { emptyState, launchRefusal, type HsRun } from "../highstakes.ts";
import { build, commitIn, end, git, hsPass, hsRun, launch, persisted, pr, prNote, REMINDER, settle, setup, type Rig } from "./_hsrig.ts";

const DONE = /\[high_stakes_done\]/;
const extra = (a: Rig, cwd: string) => launch(a, "reviewer", "[high-stakes] Review the whole change", { cwd });
const normal = (a: Rig, cwd: string) => launch(a, "reviewer", "[pre-pr] Review the whole change", { cwd });
const pass = async (a: Rig, cwd: string) => {
  const r = await normal(a, cwd);
  assert.equal(r.blocked, null);
  await end(a, r, "reviewer", "Overall verdict: PASS", cwd);
  return r;
};

const H1 = "1".repeat(40), H2 = "2".repeat(40);
const passed: HsRun = { verdict: "pass", head: H1, cwd: "/checkout", revised: false, handed: false, cleared: true };
const failed: HsRun = { ...passed, verdict: "fail" };
const refusal = (runs: HsRun[], head: string | null, running = false, revised = false) => {
  const input = { single: true, resume: false, state: { ...emptyState(), runs }, running, gate: { last: "pass" as const, revised }, root: passed.cwd, head };
  return launchRefusal(input);
};

test("the repeat needs two known, different heads and a standing normal PASS; running still refuses", () => {
  assert.equal(refusal([passed], H1)?.reason, "high_stakes_done");
  assert.equal(refusal([passed], null)?.reason, "high_stakes_done");
  assert.equal(refusal([{ ...passed, head: null }], H2)?.reason, "high_stakes_done");
  assert.equal(refusal([passed], H2, true)?.reason, "high_stakes_done");
  assert.equal(refusal([passed, { ...passed, head: H2 }], "3".repeat(40))?.reason, "high_stakes_done");
  assert.equal(refusal([failed, passed], H2)?.reason, "high_stakes_done");
  assert.equal(refusal([passed], H2, false, true)?.reason, "high_stakes_early");
  assert.equal(refusal([passed], H2), null);
});

test("uncommitted changes do not use the repeat; a new committed HEAD does", async (t) => {
  const { w, a } = await setup(t);
  commitIn(w.project, "first.txt");
  await pass(a, w.project);
  await hsPass(a, w.project);
  assert.match((await extra(a, w.project)).blocked ?? "", DONE);
  fs.writeFileSync(path.join(w.project, "next.txt"), "not committed\n");
  await pass(a, w.project);
  assert.match((await extra(a, w.project)).blocked ?? "", DONE);
  commitIn(w.project, "next.txt", "not committed\n");
  await pass(a, w.project);
  assert.equal((await extra(a, w.project)).blocked, null);
});

test("a checkout with an unborn current HEAD cannot use the optional repeat", async (t) => {
  const { w, a } = await setup(t);
  commitIn(w.project, "first.txt");
  await pass(a, w.project);
  await hsPass(a, w.project);
  git(w.project, "checkout", "-q", "--orphan", "unborn");
  assert.match((await extra(a, w.project)).blocked ?? "", DONE);
});

test("an incomplete extra review uses no pass and neither blocks nor reminds on the PR", async (t) => {
  const { w, a } = await setup(t);
  commitIn(w.project, "first.txt");
  await pass(a, w.project);
  await hsPass(a, w.project);
  await persisted(w, (state) => state?.fired?.reasons.includes("foreman") && state.runs.length === 1);
  commitIn(w.project, "second.txt");
  await pass(a, w.project);
  const incomplete = await extra(a, w.project);
  assert.equal(incomplete.blocked, null);
  await end(a, incomplete, "reviewer", "No verdict: ran out of time", w.project);
  await persisted(w, (state) => state?.incomplete?.runId === `run-${incomplete.id}` && state.runs.length === 1);
  assert.equal(await pr(a), "");
  assert.doesNotMatch(await prNote(a), REMINDER);
  const retry = await extra(a, w.project);
  assert.equal(retry.blocked, null);
  assert.ok(String(retry.input.task).includes(`run-${incomplete.id}`));
});

for (const reload of [false, true]) test(`FAIL of the extra pass holds PR and finish until a normal PASS sees its findings (${reload ? "reload" : "live"})`, async (t) => {
  const { w, a } = await setup(t);
  commitIn(w.project, "first.txt");
  await build(a);
  await pass(a, w.project);
  await hsPass(a, w.project);
  await persisted(w, (hs) => hs?.runs?.length === 1);
  if (reload) await a.down();
  const b = reload ? await w.adapter("reload") : a;
  assert.match((await extra(b, w.project)).blocked ?? "", DONE);
  commitIn(w.project, "second.txt");
  await pass(b, w.project);
  // Start a normal review before the FAIL; its later PASS did not get the findings.
  const stale = await normal(b, w.project);
  assert.equal(stale.blocked, null);
  await hsRun(b, "FAIL", w.project);
  await end(b, stale, "reviewer", "Overall verdict: PASS", w.project);
  await persisted(w, (hs) => hs?.runs?.length === 2);
  if (reload) await b.down();
  const c = reload ? await w.adapter("reload") : b;
  assert.match(await pr(c), /\[pr_refused:high_stakes_failed\]/);
  assert.match(await settle(c), /high-stakes.*(?:FAIL|findings)/i);
  const clearing = await pass(c, w.project);
  assert.match(String(clearing.input.task), /src\/x\.ts:1 broken/);
  assert.doesNotMatch(await pr(c), /high_stakes_failed/);
  assert.doesNotMatch(await settle(c), /high-stakes.*(?:FAIL|findings)/i);
  commitIn(w.project, "third.txt");
  await pass(c, w.project);
  assert.match((await extra(c, w.project)).blocked ?? "", DONE, "no third verdict, even on a new head");
});

test("a fork keeps the PASS budget, a child does not apply the foreman's launch gate, and a verdict run does not resume as high-stakes", async (t) => {
  const { w, a } = await setup(t);
  commitIn(w.project, "first.txt");
  await pass(a, w.project);
  const first = await hsPass(a, w.project);
  assert.match((await launch(a, "reviewer", "continue", { action: "resume", id: `run-${first.id}` })).blocked ?? "", /high_stakes_resume/);
  await a.down();
  const fork = await w.adapter("fork");
  assert.match((await extra(fork, w.project)).blocked ?? "", DONE);
  commitIn(w.project, "second.txt");
  await pass(fork, w.project);
  assert.equal((await extra(fork, w.project)).blocked, null);
  await fork.down();
  const child = await w.adapter("startup", { roleChild: true });
  assert.doesNotMatch((await extra(child, w.project)).blocked ?? "", /high_stakes_(?:done|early)/);
});
