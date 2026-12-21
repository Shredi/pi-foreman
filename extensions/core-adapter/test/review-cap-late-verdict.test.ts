import assert from "node:assert/strict";
import { test } from "node:test";
import { latestCeremonyState } from "../planstate.ts";
import { commitIn, endRecord, launch, pr, setup } from "./_hsrig.ts";
import type { RecSpec } from "./_verdict-rig.ts";

const fail: RecSpec = { verdict: "fail", findings: [{ kind: "defect", file: "src/x.ts", line: 1, text: "defect" }] };

test("a FAIL delivered after parent reload leaves the cap count unchanged and does not open the PR gate", async (t) => {
  const { w, a } = await setup(t);
  const cwd = w.project;
  commitIn(cwd, "src/x.ts");
  const first = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd });
  assert.equal(first.blocked, null);
  await endRecord(a, first, "reviewer", fail, cwd);
  const count = () => latestCeremonyState(w.ceremonyEntries())?.capCount?.[cwd];
  assert.equal(count(), 1);

  const pending = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd });
  assert.equal(pending.blocked, null);
  await a.down("reload");
  const b = await w.adapter("reload");
  assert.ok(a.record(pending.id, fail));
  b.endEvent({ runId: `run-${pending.id}`, agent: "reviewer", success: true, status: "completed", results: [{ agent: "reviewer", success: true, status: "completed", cwd }] });

  assert.match(await pr(b), /\[pr_refused:no_review\]/);
  assert.equal(count(), 1);
  assert.equal((await launch(b, "builder", "fix the work", { cwd, size: { files: ["src/x.ts"] } })).blocked, null);
});
