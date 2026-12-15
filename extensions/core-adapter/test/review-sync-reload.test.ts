// A reload while a FAIL is still being recorded: the record lands before the session ends, so the next session holds no PR on the earlier PASS.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, pr, tick } from "./_hsrig.ts";

for (const kind of ["high-stakes", "pre-pr"]) {
  test(`a pending ${kind} FAIL survives a reload and blocks a PR on the old PASS`, async (t) => {
    const { w, a } = await setup(t);
    await build(a, {}, w.project);
    const hs = await launch(a, "reviewer", `[${kind}] review the whole change`, { cwd: w.project });
    assert.equal(hs.blocked, null);
    const orig = cp.execFile;
    let held = false;
    (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
      const list = args[1];
      if (!held && args[0] === "git" && Array.isArray(list) && list.join(" ") === "rev-parse --show-toplevel") {
        held = true;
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
    a.endRunAs(hs.id, "reviewer", "1. FAIL a\nOverall verdict: FAIL", w.project);
    await tick(10);
    assert.ok(held);
    await a.down("reload");
    const b = await w.adapter("reload");
    assert.notEqual(await pr(b), "", "a completed FAIL cannot leave a previous PASS eligible to open a PR");
  });
}
