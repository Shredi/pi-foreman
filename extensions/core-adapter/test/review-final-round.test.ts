// Final-round faults: withdrawal records are no review rounds for the loop stop; a late high-stakes FAIL withdraws the PASS with no slot left; a snapshot rejected before the chain awaits it never escapes.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, endRecord, pr, hsRun, traces, commitIn } from "./_hsrig.ts";
import type { RecSpec } from "./_verdict-rig.ts";

const FAIL: RecSpec = { verdict: "fail", findings: [{ kind: "defect", class: "race", file: "a.ts", line: 1, text: "race" }] };
const failAt = (file: string): RecSpec => ({ verdict: "fail", findings: [{ kind: "defect", class: "race", file, line: 1, text: "missing wait" }] });

// the loop stop reads the real rounds only: the same text on different files is the chase rule; a late withdrawal between two rounds is no round
for (const deliver of [false, true]) {
  test(`Loop stop (chase) holds with a late withdrawal between the rounds: ${deliver}`, async (t) => {
    const { w, a } = await setup(t);
    const proj = fs.realpathSync.native(w.project);
    await build(a, {}, proj);
    commitIn(proj, "new.ts");
    const r = await launch(a, "reviewer", "[pre-pr] review", { cwd: proj });
    assert.equal(r.blocked, null);
    await endRecord(a, r, "reviewer", failAt("a.ts"), proj);
    const old = await launch(a, "reviewer", "[pre-pr] review again", { cwd: proj });
    assert.equal(old.blocked, null);
    await a.down("reload");
    const b = await w.adapter("reload");
    if (deliver) {
      assert.ok(a.record(old.id, failAt("b.ts")));
      b.endEvent({ runId: `run-${old.id}`, agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd: proj, output: "report" }] });
      await pr(b);
    }
    const next = await launch(b, "reviewer", "[pre-pr] review a third time", { cwd: proj });
    assert.equal(next.blocked, null);
    await endRecord(b, next, "reviewer", failAt("c.ts"), proj);
    const after = await launch(b, "builder", "fix it", { cwd: proj });
    assert.match(after.blocked ?? "", /review_loop/);
  });
}

test("A late high-stakes FAIL after a replacement used the last slot closes the PR gate", async (t) => {
  const { w, a } = await setup(t, { cfg: { tools: { pr: true } } });
  const proj = fs.realpathSync.native(w.project);
  await build(a, {}, proj);
  await hsRun(a, "FAIL", proj);
  const recovery = await launch(a, "reviewer", "[pre-pr] review again", { cwd: proj });
  assert.equal(recovery.blocked, null);
  await endRecord(a, recovery, "reviewer", { verdict: "pass" as const }, proj);
  assert.equal(await pr(a), "");
  const second = await launch(a, "reviewer", "[high-stakes] review 2", { cwd: proj });
  assert.equal(second.blocked, null);
  await a.down("reload");
  const b = await w.adapter("reload");
  await hsRun(b, "PASS", proj);
  assert.equal(await pr(b), "");
  assert.ok(a.record(second.id, FAIL));
  b.endEvent({ runId: `run-${second.id}`, agent: "reviewer", status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd: proj, output: "report" }] });
  assert.notEqual(await pr(b), "");
});

test("A snapshot rejected before the chain awaits it never escapes as an unhandled rejection", async (t) => {
  const { w, a } = await setup(t);
  const proj = fs.realpathSync.native(w.project);
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 1. item\n- [ ] V. verify\n");
  const run = await launch(a, "reviewer", "[pre-pr] review", { cwd: proj, items: [1] });
  assert.equal(run.blocked, null);
  assert.ok(a.record(run.id, { verdict: "pass" as const, items: [{ id: 1, result: "pass" as const }] }));
  const orig = cp.execFile;
  let threw = false;
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (!threw && args[0] === "git" && Array.isArray(list) && list.join(" ").startsWith("rev-parse --verify --quiet HEAD") && new Error().stack?.includes("onRunEndReview")) {
      threw = true;
      throw new Error("one-off Git error in snapshot");
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  a.endRunAs(run.id, "reviewer", "report", proj);
  const refusal = await pr(a);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(threw);
  assert.notEqual(refusal, "");
  assert.ok((await traces(w, "review_sync_error")).length > 0);
  assert.deepEqual(unhandled, []);
});
