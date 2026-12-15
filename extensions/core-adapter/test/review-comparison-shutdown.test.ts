// A session that has begun shutdown publishes no comparison, also for verdicts that end while shutdown is still running.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, tick } from "./_hsrig.ts";

test("no comparison is published once shutdown has begun", async (t) => {
  const sent: { message: { customType?: string } }[] = [];
  const { w, a } = await setup(t, { ceremony: { reviewPerRevision: false }, world: { sent } });
  await build(a, {}, w.project);
  const runs: string[] = [];
  for (const name of ["pending", "first", "second"]) {
    const next = await launch(a, "reviewer", `[pre-pr] branch review ${name}`, { cwd: w.project });
    assert.equal(next.blocked, null);
    runs.push(next.id);
  }
  const orig = cp.execFile;
  let release: (() => void) | undefined;
  let taken = false;
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (!taken && args[0] === "git" && Array.isArray(list) && list.join(" ") === "rev-parse --show-toplevel") {
      taken = true;
      const cb = args[args.length - 1] as (...r: unknown[]) => void;
      args[args.length - 1] = (...r: unknown[]) => { release = () => cb(...r); };
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
    release?.();
  });
  a.endRunAs(runs[0], "reviewer", "Overall verdict: PASS", w.project);
  const state = () => (w.ceremonyEntries().at(-1) as { data: { reviews: { run?: string }[] } }).data;
  for (let i = 0; i < 200 && state().reviews.at(-1)?.run !== "run-" + runs[0]; i++) await tick(10); // the record is saved; a comparison lookup may still hang
  assert.equal(state().reviews.at(-1)?.run, "run-" + runs[0]);
  await tick(50); // a comparison lookup, where there is one, is now hanging
  const down = a.down("reload");
  await tick(120); // shutdown is running (a wait for recording would still be waiting)
  for (const id of runs.slice(1)) a.endRunAs(id, "reviewer", "1. FAIL faulty change\nOverall verdict: FAIL", w.project);
  release?.();
  await down;
  await tick(100);
  assert.equal(sent.filter(({ message }) => message.customType === "pi-foreman-review-comparison").length, 0, "a session that has begun shutdown cannot publish a comparison");
});
