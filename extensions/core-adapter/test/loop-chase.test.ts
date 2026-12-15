// High-stakes and corresponding ordinary verdicts share a comparison scope, not a launch stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HighStakes, hsStateOfEntry } from "../highstakes.ts";
import { commitIn, endRecord, launch, setup, worktree } from "./_hsrig.ts";
import type { WorldOpts } from "./_r46world.ts";

const fail = (text: string) => ({ verdict: "fail" as const, findings: [{ kind: "defect" as const, file: "a.ts", class: "race", text }] });

test("high-stakes comparison uses structured evidence in the next ordinary review of the same checkout", async (t) => {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const { w, a } = await setup(t, { world: { sent } });
  w.state.answer = "allow once";
  const cwd = worktree(w, "wta");
  commitIn(cwd, "a.ts");
  assert.equal((await launch(a, "builder", "build item 1", { cwd, size: { files: ["a.ts"] }, risk: ["design"] })).blocked, null);
  const pass = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd });
  await endRecord(a, pass, "reviewer", { verdict: "pass" }, cwd);
  const hs = await launch(a, "reviewer", "[high-stakes] review the branch", { cwd });
  await endRecord(a, hs, "reviewer", fail("structured high-stakes finding"), cwd);
  const hints = () => sent.filter(({ message }) => message.customType === "pi-foreman-review-comparison");
  assert.equal(hints().length, 0, "preceding PASS broke the pair");
  const normal = await launch(a, "reviewer", "[pre-pr] review the revision", { cwd });
  await endRecord(a, normal, "reviewer", fail("distinct normal finding"), cwd);
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /Prior FAIL[\s\S]*structured high-stakes finding[\s\S]*Current FAIL[\s\S]*distinct normal finding/);
});

test("an after-reload high-stakes resume may have a gate key but not original checkout evidence", () => {
  const hs = new HighStakes();
  const saved = hsStateOfEntry({ fired: null, runIds: [{ id: "old", cwd: "/checkout" }], runs: [], bases: {} });
  assert.ok(saved);
  hs.load(saved);
  hs.beginKeyed("call", "/checkout", "/checkout", "old");
  hs.markResumed("call");
  hs.settle("call", "new", false);
  assert.equal(hs.gateKeyOf("new"), "/checkout");
  assert.equal(hs.originalGateKeyOf("new"), null);
  hs.beginKeyed("fresh", "/checkout", "/checkout");
  hs.settle("fresh", "same-id", false);
  hs.beginKeyed("resume", "/checkout", "/recomputed", "same-id");
  hs.markResumed("resume");
  hs.settle("resume", "same-id", false);
  assert.equal(hs.gateKeyOf("same-id"), "/recomputed");
  assert.equal(hs.originalGateKeyOf("same-id"), "/checkout");
});
