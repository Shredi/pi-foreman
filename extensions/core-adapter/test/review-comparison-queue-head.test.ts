// A comparison's slow lookup does not delay the next FAIL's head read: the FAIL keeps the head it reviewed when a commit lands after it.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, pr, tick, git, commitIn } from "./_hsrig.ts";

test("a FAIL after a comparison with a slow lookup keeps its reviewed head against a later commit", async (t) => {
  const { w, a } = await setup(t, { ceremony: { reviewPerRevision: false }, world: { realSnapshot: true } });
  await build(a, {}, w.project);
  git(w.project, "branch", "reviewed");
  assert.equal(await pr(a, { head: "reviewed" }), "");
  const first = await launch(a, "reviewer", "[pre-pr] branch review", { cwd: w.project });
  const second = await launch(a, "reviewer", "[pre-pr] independent branch review", { cwd: w.project });
  assert.equal(first.blocked, null);
  assert.equal(second.blocked, null);
  const orig = cp.execFile;
  let taken = false;
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (!taken && args[0] === "git" && Array.isArray(list) && list.join(" ") === "rev-parse --show-toplevel") {
      taken = true;
      const cb = args[args.length - 1] as (...r: unknown[]) => void;
      args[args.length - 1] = (...r: unknown[]) => setTimeout(() => cb(...r), 1500);
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  const state = () => (w.ceremonyEntries().at(-1) as { data: { reviews: { run?: string }[] } }).data;
  a.endRunAs(first.id, "reviewer", "Overall verdict: PASS", w.project);
  for (let i = 0; i < 200 && state().reviews.at(-1)?.run !== "run-" + first.id; i++) await tick(10);
  assert.equal(state().reviews.at(-1)?.run, "run-" + first.id);
  a.endRunAs(second.id, "reviewer", "1. FAIL faulty change\nOverall verdict: FAIL", w.project);
  await tick(500);
  commitIn(w.project, "other.txt");
  assert.notEqual(await pr(a, { head: "reviewed" }), "", "a FAIL that finished before another commit still blocks the reviewed branch");
});
