// The idle wait of a test names the run it waits for: the idle event of the preceding run's comparison, emitted while the target's run end is
// still pending, does not satisfy it (paired probe idle-I3: zero hints at return, one later).
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { build, endRecord, launch, setup, tick } from "./_hsrig.ts";
import { untilComparisonIdle, type WorldOpts } from "./_r46world.ts";

const fail = (text: string) => ({ verdict: "fail" as const, findings: [{ kind: "defect" as const, file: "a.ts", class: "race", text }] });

test("the idle wait for the second FAIL's run is not satisfied by the first run's idle event", async (t) => {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const { w, a } = await setup(t, { world: { sent } });
  await untilComparisonIdle(a, () => {}, await build(a, {}, w.project)); // the idle list is cumulative: the seed's run went idle or will
  const hs = await launch(a, "reviewer", "[high-stakes] review the branch", { cwd: w.project });
  assert.equal(hs.blocked, null);
  const orig = cp.execFile;
  let release: (() => void) | undefined;
  let taken = false;
  let second = false;
  (cp as { execFile: unknown }).execFile = function (...args: unknown[]) {
    const cb = args.at(-1) as (...r: unknown[]) => void;
    if (args[0] === "git" && Array.isArray(args[1]) && args[1].join(" ") === "rev-parse --show-toplevel") {
      if (!taken) {
        taken = true; // the first run's scope lookup is held until the test releases it
        args[args.length - 1] = (...r: unknown[]) => { release = () => cb(...r); };
      } else if (second) args[args.length - 1] = (...r: unknown[]) => setTimeout(() => cb(...r), 650);
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => { (cp as { execFile: unknown }).execFile = orig; syncBuiltinESMExports(); });
  await endRecord(a, hs, "reviewer", fail("first failure"), w.project);
  for (let i = 0; i < 100 && !release; i++) await tick(10);
  assert.ok(release, "the first lookup is held");
  const normal = await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: w.project });
  assert.equal(normal.blocked, null);
  second = true;
  const hints = () => sent.filter((x) => x.message.customType === "pi-foreman-review-comparison").length;
  await untilComparisonIdle(a, () => { release?.(); return endRecord(a, normal, "reviewer", fail("second failure"), w.project); }, `run-${normal.id}`);
  assert.equal(hints(), 1, "the hint is out when the wait for the target run returns");
});
