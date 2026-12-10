// A resumed reviewer keeps the review occasion of its target (index.ts ownOccasion): a [pre-pr] resume after a PASS on unchanged work
// is no repeat; a resume of a plain item review there still is, and a fresh plain launch still is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { launch, setup, build } from "./_hsrig.ts";
import type { Rig } from "./_hsrig.ts";

const resume = (a: Rig, first: { id: string }) => launch(a, "reviewer", "continue", { action: "resume", id: `run-${first.id}` });

/** A reviewer with `task` runs and ends with no verdict (a timed-out run); then a build and its PASS stand and nothing changes. */
async function resumedAfterPass(t: Parameters<typeof setup>[0], task: string) {
  const { a, w } = await setup(t);
  const first = await launch(a, "reviewer", task);
  assert.equal(first.blocked, null, String(first.blocked));
  await build(a, {}, w.project);
  const r = await resume(a, first);
  return r;
}

test("a resume of a [pre-pr] review after a PASS on unchanged work is not refused as a repeat", async (t) => {
  const r = await resumedAfterPass(t, "[pre-pr] review the branch");
  assert.equal(r.blocked, null, String(r.blocked));
});

test("a resume of a plain item review after a PASS on unchanged work is still refused", async (t) => {
  const r = await resumedAfterPass(t, "review the items");
  assert.match(r.blocked ?? "", /the last review passed/);
});

test("a fresh plain review after a PASS on unchanged work is still refused", async (t) => {
  const { a, w } = await setup(t);
  await build(a, {}, w.project);
  const plain = await launch(a, "reviewer", "review the items");
  assert.match(plain.blocked ?? "", /the last review passed/);
});
