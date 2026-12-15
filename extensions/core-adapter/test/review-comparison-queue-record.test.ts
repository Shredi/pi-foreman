// A review comparison runs on its own chain: a comparison still looking up its scope never delays the record of the next verdict, so a FAIL queued behind it still blocks a PR after a reload.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, pr, tick } from "./_hsrig.ts";

for (const kind of ["pre-pr", "high-stakes"]) {
  test(`a ${kind} FAIL after a PASS whose comparison lookup hangs is recorded and blocks after a reload`, async (t) => {
    const { w, a } = await setup(t, { ceremony: { reviewPerRevision: false }, world: { realSnapshot: true } });
    await build(a, {}, w.project);
    assert.equal(await pr(a), "");
    const first = await launch(a, "reviewer", "[pre-pr] branch review", { cwd: w.project });
    const second = await launch(a, "reviewer", `[${kind}] independent branch review`, { cwd: w.project });
    assert.equal(first.blocked, null);
    assert.equal(second.blocked, null);
    const orig = cp.execFile;
    let release: (() => void) | undefined;
    let taken = false;
    (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
      const list = args[1];
      if (!taken && args[0] === "git" && Array.isArray(list) && list.join(" ") === "rev-parse --show-toplevel") {
        taken = true;
        const cb = args[args.length - 1] as (...r: unknown[]) => void;
        args[args.length - 1] = (...r: unknown[]) => { release = () => cb(...r); }; // never completes until the test ends
      }
      return Reflect.apply(orig, cp, args);
    };
    syncBuiltinESMExports();
    t.after(async () => {
      (cp as unknown as { execFile: unknown }).execFile = orig;
      syncBuiltinESMExports();
      release?.();
      await tick(350);
    });
    const state = () => (w.ceremonyEntries().at(-1) as { data: { reviews: { run?: string }[] } }).data;
    a.endRunAs(first.id, "reviewer", "Overall verdict: PASS", w.project);
    for (let i = 0; i < 200 && state().reviews.at(-1)?.run !== "run-" + first.id; i++) await tick(10); // the record is saved; a comparison lookup may still hang
    assert.equal(state().reviews.at(-1)?.run, "run-" + first.id);
    a.endRunAs(second.id, "reviewer", "1. FAIL faulty change\nOverall verdict: FAIL", w.project);
    await tick(500);
    await a.down("reload");
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
    const b = await w.adapter("reload");
    assert.notEqual(await pr(b), "", "a completed FAIL behind the comparison of another verdict blocks this PR");
  });
}
