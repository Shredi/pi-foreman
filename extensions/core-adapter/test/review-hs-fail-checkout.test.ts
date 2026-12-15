// A high-stakes FAIL arriving while a reviewer launch resolves its checkout reaches that launch (the barrier comes after the checkout resolution).
// Ported from the paired probe launch-checkout-I2 (main passes it; the HEAD read of the recording is held 1750 ms).
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { build, launch, setup, tick } from "./_hsrig.ts";

test("a high-stakes FAIL landing while the reviewer's checkout is resolved is in the launch's findings", async (t) => {
  const { w, a } = await setup(t);
  await build(a, {}, w.project);
  const sub = path.join(w.project, "src_new");
  fs.mkdirSync(sub);
  const hs = await launch(a, "reviewer", "[high-stakes] review the change", { cwd: w.project });
  assert.equal(hs.blocked, null);
  const orig = cp.execFile;
  let fired = false;
  let heads = 0;
  let armed = false;
  (cp as { execFile: unknown }).execFile = function (...args: unknown[]) {
    const list = args[1];
    const cwd = (args[2] as { cwd?: string } | undefined)?.cwd;
    const cb = args.at(-1) as (...r: unknown[]) => void;
    if (args[0] === "git" && Array.isArray(list)) {
      const cmd = list.join(" ");
      if (cmd === "rev-parse --show-toplevel" && cwd === sub && !fired) {
        args[args.length - 1] = (...r: unknown[]) => {
          fired = true;
          armed = true;
          a.endRunAs(hs.id, "reviewer", "1. FAIL one\nOverall verdict: FAIL", w.project);
          setTimeout(() => { armed = false; cb(...r); }, 75);
        };
      }
      if (armed && cmd.startsWith("rev-parse --verify --quiet HEAD") && cwd === w.project && ++heads === 2) args[args.length - 1] = (...r: unknown[]) => setTimeout(() => cb(...r), 1750);
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => { (cp as { execFile: unknown }).execFile = orig; syncBuiltinESMExports(); });
  const next = await launch(a, "reviewer", "[item] review the work", { cwd: sub });
  await tick(1950);
  assert.ok(fired && heads >= 2, "the FAIL arrived during the checkout resolution");
  assert.equal(next.blocked, null);
  assert.ok((next.input as { task: string }).task.includes("[pi-foreman high-stakes findings]"), "the pending high-stakes FAIL reached the launch");
});
