// A high-stakes FAIL that lands while an asynchronous before-launch hook runs reaches the launch: the barrier is awaited again after the hooks.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, tick } from "./_hsrig.ts";
import { ADDON_KEY } from "../addon.ts";

test("a high-stakes FAIL completed during a before-launch hook reaches the next pre-pr reviewer", async (t) => {
  const { a, w } = await setup(t);
  await build(a, {}, w.project);
  const l = await launch(a, "reviewer", "[high-stakes] branch review", { cwd: w.project });
  assert.equal(l.blocked, null);
  const orig = cp.execFile;
  let held = false;
  let armed = false;
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (armed && !held && args[0] === "git" && Array.isArray(list) && list.join(" ").startsWith("rev-parse --verify --quiet HEAD")) {
      held = true;
      const cb = args[args.length - 1] as (...r: unknown[]) => void;
      args[args.length - 1] = (...r: unknown[]) => setTimeout(() => cb(...r), 1800);
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
  });
  let started!: () => void;
  const during = new Promise<void>((r) => { started = r; });
  let go!: () => void;
  const resume = new Promise<void>((r) => { go = r; });
  const off = (globalThis as unknown as Record<symbol, { onBeforeLaunch: (f: () => Promise<void>) => () => void }>)[ADDON_KEY].onBeforeLaunch(async () => { started(); await resume; });
  t.after(off);
  const next = launch(a, "reviewer", "[pre-pr] review change", { cwd: w.project });
  await during;
  a.endRunAs(l.id, "reviewer", "1. FAIL one\nOverall verdict: FAIL", w.project);
  armed = true;
  await tick(50);
  go();
  const result = await next;
  assert.equal(held, true);
  assert.equal(result.blocked, null);
  assert.ok((result.input as { task: string }).task.includes("[pi-foreman high-stakes findings]"), "open findings handed to the next reviewer");
});
