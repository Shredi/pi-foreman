// A failed link of the review sync chain is traced, withdraws the PASSes and never poisons later launches.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, pr } from "./_hsrig.ts";

test("one Git exception cannot poison every future launch, and the gates stay closed", async (t) => {
  const { w, a } = await setup(t);
  await build(a, {}, w.project);
  const l = await launch(a, "reviewer", "[pre-pr] review whole change", { cwd: w.project });
  assert.equal(l.blocked, null);
  const orig = cp.execFile;
  let threw = false;
  let armed = false;
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (!threw && armed && args[0] === "git" && Array.isArray(list) && list.join(" ").startsWith("rev-parse --verify --quiet HEAD")) {
      threw = true;
      throw new Error("one-off Git error");
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  a.endRunAs(l.id, "reviewer", "Overall verdict: PASS", w.project);
  armed = true;
  await a.launch("explorer").catch((e: Error) => e.message);
  assert.ok(threw);
  const second = await a.launch("explorer").catch((e: Error) => e.message);
  assert.equal(second, undefined, "an explorer on a healthy system must not inherit the earlier failure");
  assert.ok((await w.traceEvents()).some((e) => e.event === "review_sync_error"));
  assert.notEqual(await pr(a), "", "a result that could not be recorded leaves no PASS standing");
});
