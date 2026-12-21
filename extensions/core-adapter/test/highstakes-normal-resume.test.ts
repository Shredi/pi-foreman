import assert from "node:assert/strict";
import { test } from "node:test";
import { commitIn, endRecord, hsRun, launch, setup, worktree } from "./_hsrig.ts";

for (const targetHere of [false, true]) for (const failHere of [false, true]) {
  const place = (here: boolean) => here ? "session" : "sibling";
  test(`normal resume: ${place(targetHere)} target, ${place(failHere)} high-stakes FAIL`, async (t) => {
    const { w, a } = await setup(t);
    const sibling = worktree(w, "sibling", true);
    commitIn(w.project, "src/x.ts");
    const target = targetHere ? w.project : sibling;
    const failed = failHere ? w.project : sibling;
    const pre = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: target });
    assert.equal(pre.blocked, null);
    await endRecord(a, pre, "reviewer", { verdict: "pass" }, target);
    if (failed !== target) {
      const other = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: failed });
      assert.equal(other.blocked, null);
      await endRecord(a, other, "reviewer", { verdict: "pass" }, failed);
    }
    await hsRun(a, "FAIL", failed);

    const result = await a.checkCall("subagent", { action: "resume", id: `run-${pre.id}`, message: "Review the corrections." });
    if (target === failed) assert.match(result?.reason ?? "", /\[high_stakes_unrevised\]/);
    else assert.equal(result, undefined);
  });
}
