// A reviewer launch waits for a review still being recorded (a high-stakes FAIL included), whatever its occasion: the findings reach it.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build } from "./_hsrig.ts";

test("immediate pre-pr launch waits for a high-stakes FAIL when checkout lookup runs slowly", async (t) => {
  const { w, a } = await setup(t);
  await build(a, {}, w.project);
  const hs = await launch(a, "reviewer", "[high-stakes] review the whole change", { cwd: w.project });
  assert.equal(hs.blocked, null);
  const orig = cp.execFile;
  let held = false;
  const slow = (...args: unknown[]): unknown => {
    const list = args[1];
    if (!held && args[0] === "git" && Array.isArray(list) && list.join(" ") === "rev-parse --show-toplevel") {
      held = true;
      const cb = args[args.length - 1] as (...r: unknown[]) => void;
      args[args.length - 1] = (...r: unknown[]) => setTimeout(() => cb(...r), 1800);
    }
    return Reflect.apply(orig, cp, args);
  };
  (cp as unknown as { execFile: unknown }).execFile = slow;
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  a.endRunAs(hs.id, "reviewer", "1. FAIL a\nOverall verdict: FAIL", w.project);
  await new Promise((resolve) => setImmediate(resolve));
  const next = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: w.project });
  const handed = String((next.input as { task?: unknown }).task).includes("[pi-foreman high-stakes findings]");
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(next.blocked, null);
  assert.equal(held, true);
  assert.ok((await w.traceEvents()).some((e) => e.event === "review_high_stakes" && e.verdict === "fail"));
  assert.equal(handed, true, "normal reviewer must get prior high-stakes findings");
});
