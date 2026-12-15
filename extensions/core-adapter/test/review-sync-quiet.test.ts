// The launch barrier waits until the review sync chain is quiet: a FAIL appended while a launch waits reaches that launch.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, tick } from "./_hsrig.ts";

test("another completion while the shared barrier waits lands before the reviewer reads its findings", async (t) => {
  const { w, a } = await setup(t);
  await build(a, {}, w.project);
  const regular = await launch(a, "reviewer", "[pre-pr] concurrent review", { cwd: w.project });
  assert.equal(regular.blocked, null);
  const hs = await launch(a, "reviewer", "[high-stakes] review the whole change", { cwd: w.project });
  assert.equal(hs.blocked, null);
  const orig = cp.execFile;
  let held = 0;
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (held < 2 && args[0] === "git" && Array.isArray(list) && list.join(" ") === "rev-parse --show-toplevel") {
      const delay = ++held === 1 ? 500 : 1500;
      const cb = args[args.length - 1] as (...r: unknown[]) => void;
      args[args.length - 1] = (...r: unknown[]) => setTimeout(() => cb(...r), delay);
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  a.endRunAs(regular.id, "reviewer", "Overall verdict: PASS", w.project);
  for (let i = 0; i < 100 && held === 0; i++) await tick(10);
  assert.equal(held, 1);
  const pending = launch(a, "reviewer", "[pre-pr] receive all open findings", { cwd: w.project });
  await tick(60);
  a.endRunAs(hs.id, "reviewer", "1. FAIL two\nOverall verdict: FAIL", w.project);
  const next = await pending;
  assert.equal(next.blocked, null);
  assert.ok(String((next.input as { task?: unknown }).task).includes("[pi-foreman high-stakes findings]"), "the FAIL appended while the launch waited reached it");
});
