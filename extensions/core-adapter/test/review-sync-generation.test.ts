// A PASS of a run that ended before a review-sync failure never lands after the withdrawal (index.ts syncGen), and a PASS reader waits for the chain.
//   links that write PASS evidence and carry the generation (index.ts): run-end PASS record (Probe 6), passMarks / passSnaps (onRunEndReview), touch-up (revised:false),
//   high-stakes PASS record (hsRunEnd), plan PASS record (recordPlanReviews), same_tree alias (coverNow / coverHead / restoreGate).
// Reachable here: Probe 6 (record + passMarks link), the high-stakes link, dupReview (Probes 1 / 1b). Unreachable in the rig, covered by the shared check only: the alias
// (an alias needs a standing PASS, which the withdrawal already fails: coverAliases reads the newest record per checkout), the plan record (needs a failing first link in a plan run) and the touch-up.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, end, endRecord, pr, traces } from "./_hsrig.ts";

/** The first `git rev-parse HEAD` started from a function whose stack names `match` (any caller when null) throws. */
function gitHeadThrows(t: { after: (f: () => void) => void }, match: string | null): { arm: () => void; threw: () => boolean } {
  const orig = cp.execFile;
  let threw = false;
  let armed = false;
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (!threw && armed && args[0] === "git" && Array.isArray(list) && list.join(" ").startsWith("rev-parse --verify --quiet HEAD")) {
      const st = new Error().stack ?? "";
      if (match === null || st.includes(match)) {
        threw = true;
        throw new Error("one-off Git error");
      }
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  return { arm: () => { armed = true; }, threw: () => threw };
}

test("a later link of the failed run's own end appends no PASS after the first link failed (PR gate stays closed)", async (t) => {
  const { w, a } = await setup(t, { cfg: { tools: { pr: true } } });
  const proj = fs.realpathSync.native(w.project);
  const b = await launch(a, "builder", "build the widget", { cwd: proj });
  await end(a, b, "builder", "done", proj);
  const r1 = await launch(a, "reviewer", "[pre-pr] review change", { cwd: proj });
  assert.equal(r1.blocked, null);
  const g = gitHeadThrows(t, "onRunEndReview");
  g.arm();
  a.endRunAs(r1.id, "reviewer", "Overall verdict: PASS", proj);
  const refusal = await pr(a);
  assert.ok(g.threw(), "the passMarks link threw");
  assert.ok((await traces(w, "review_sync_error")).length >= 1);
  assert.ok((await traces(w, "review_pass_skipped")).length >= 1, "the record link skipped its PASS");
  assert.notEqual(refusal, "", "no PASS stands after the failed link");
});

test("a high-stakes PASS whose run ended before a sync failure is not recorded after it", async (t) => {
  const { w, a } = await setup(t, { cfg: { tools: { pr: true } } });
  const proj = fs.realpathSync.native(w.project);
  const b = await launch(a, "builder", "build the widget", { cwd: proj });
  await end(a, b, "builder", "done", proj);
  await end(a, await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: proj }), "reviewer", "Overall verdict: PASS", proj); // a high-stakes review follows a normal PASS
  const r1 = await launch(a, "reviewer", "[pre-pr] review change", { cwd: proj });
  const h = await launch(a, "reviewer", "[high-stakes] review the whole change", { cwd: proj });
  assert.equal(h.blocked, null, String(h.blocked));
  const g = gitHeadThrows(t, "onRunEndReview");
  g.arm();
  a.endRunAs(r1.id, "reviewer", "Overall verdict: PASS", proj);
  a.endRunAs(h.id, "reviewer", "Overall verdict: PASS", proj);
  await pr(a); // waits for the chain
  assert.ok(g.threw());
  assert.equal((await traces(w, "review_high_stakes")).filter((e) => e.verdict === "pass").length, 0, "no high-stakes PASS recorded after the failure");
  assert.ok((await traces(w, "review_pass_skipped")).length >= 1);
});

for (const [name, second] of [["Probe 1", false], ["Probe 1b", true]] as const) {
  test(`${name}: a recovery reviewer launched right after a sync failure is not refused as a repeat (dupReview waits for the chain)${second ? " (an earlier PASS mark exists)" : ""}`, async (t) => {
    const { w, a } = await setup(t, { cfg: { ceremony: { highStakes: {} } } });
    const proj = fs.realpathSync.native(w.project);
    const b = await launch(a, "builder", "build the widget", { cwd: proj });
    await end(a, b, "builder", "done", proj);
    if (second) {
      const r0 = await launch(a, "reviewer", "[pre-pr] review 1", { cwd: proj });
      await endRecord(a, r0, "reviewer", { verdict: "pass" } as never, proj);
      await new Promise((x) => setTimeout(x, 150));
    }
    const r1 = await launch(a, "reviewer", "[pre-pr] review change", { cwd: proj });
    assert.equal(r1.blocked, null);
    const g = gitHeadThrows(t, null);
    a.endRunAs(r1.id, "reviewer", "Overall verdict: PASS", proj);
    g.arm();
    const r2 = await launch(a, "reviewer", "review item 1", { cwd: proj });
    assert.ok(g.threw(), "a sync link threw");
    assert.equal(r2.blocked, null, `a normal reviewer launch after the sync failure is not refused: ${r2.blocked}`);
  });
}
