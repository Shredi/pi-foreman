// A comparison whose scope lookup is slow still reaches the foreman once the comparison chain is idle (paired probe loop-chase-I5: the hint is not part of the record).
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { build, endRecord, launch, setup } from "./_hsrig.ts";
import { untilComparisonIdle, type WorldOpts } from "./_r46world.ts";

const fail = (text: string) => ({ verdict: "fail" as const, findings: [{ kind: "defect" as const, file: "a.ts", class: "race", text }] });

test("a delayed scope lookup delays only the comparison hint, which is delivered when the chain is idle", async (t) => {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const { w, a } = await setup(t, { world: { sent } });
  await build(a, {}, w.project);
  const hs = await launch(a, "reviewer", "[high-stakes] review the branch", { cwd: w.project });
  assert.equal(hs.blocked, null);
  await endRecord(a, hs, "reviewer", fail("high-stakes failure"), w.project);
  const normal = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: w.project });
  assert.equal(normal.blocked, null);
  const orig = cp.execFile;
  (cp as { execFile: unknown }).execFile = function (...args: unknown[]) {
    const cb = args.at(-1) as (...r: unknown[]) => void;
    if (args[0] === "git" && Array.isArray(args[1]) && args[1].join(" ") === "rev-parse --show-toplevel") args[args.length - 1] = (...r: unknown[]) => setTimeout(() => cb(...r), 650);
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => { (cp as { execFile: unknown }).execFile = orig; syncBuiltinESMExports(); });
  await untilComparisonIdle(a, () => endRecord(a, normal, "reviewer", fail("ordinary failure"), w.project), `run-${normal.id}`);
  assert.equal(sent.filter((x) => x.message.customType === "pi-foreman-review-comparison").length, 1);
});
