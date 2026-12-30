// Risk and heavy proposals use the strongest listed models, independent of the foreman rank.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

type Rig = Awaited<ReturnType<typeof r11Rig>>;
const PRESETS = ["claude-bridge", "claude-bridge-sonnet-reviewer"] as const;
const PRESET = (name: string): Record<string, any> => JSON.parse(fs.readFileSync(new URL(`../../../config/presets/${name}.json`, import.meta.url), "utf8"));
const OPUS = "claude-bridge/claude-opus-5-5";
const SONNET = "claude-bridge/claude-sonnet-5-5";
const base = (m: unknown): string => String(m).split(":")[0];
const BIG = "x\n".repeat(1700);
const HAIKU = "claude-bridge/claude-haiku-5-5";
const builder = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ agent: "builder", task: "build it", ...extra });

const PLAN = "# Widget\n\n## For the owner\n\nGoal: ship the widget.\n\n## Goal\nShip it.\n\n## Where this belongs\nThe harness.\n";

/** The rig; at the heavy tier a builder needs an approved plan (a passing plan review, then the owner's checkpoint), so that is done first. */
type Opts = { tier?: string; builder?: string };
async function rig(t: Parameters<typeof r11Rig>[0], preset: string, foreman: string, o: Opts = {}): Promise<Rig> {
  const config = PRESET(preset);
  delete config.ceremony; // r11Rig spreads opts.config shallowly: a preset ceremony key would replace the rig's tier
  const roles = config.providers["claude-bridge"].roles;
  if (o.tier === "heavy") roles.explorer.model[0] = `${HAIKU}:medium`; // the plan claim check needs an explorer below any foreman's rank
  if (o.builder) roles.builder.model[0] = `${o.builder}:medium`;
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ details: { decision: string } }> }>();
  const a = await r11Rig(t, { default: o.tier ?? "standard", revisionRounds: { standard: 1 } }, { ctx: { ...reviewAllowOpts().ctx, model: { provider: "claude-bridge", id: foreman } }, config, piExtra: { registerTool: (d: { name: string }) => void tools.set(d.name, d as never) } });
  if (o.tier !== "heavy") return a;
  fs.mkdirSync(path.join(a.project, ".workflow", "scratch"), { recursive: true });
  fs.writeFileSync(path.join(a.project, ".workflow", "scratch", "plan-widget.md"), PLAN);
  const review = { agent: "reviewer", task: "[plan-review] review .workflow/scratch/plan-widget.md" };
  assert.equal(await a.claimCheck(review.task), undefined); // the plan review follows its claim check
  const { id, res } = await a.launch(review);
  assert.equal(res, undefined, res?.reason);
  await a.started(id, review, "run-plan");
  a.end({ runId: "run-plan", agent: "reviewer", success: true, status: "completed", results: [{ agent: "reviewer", status: "completed", success: true, output: "Overall verdict: PASS" }] });
  await new Promise((r) => setTimeout(r, 25));
  const ck = await tools.get("foreman_checkpoint")!.execute("ck", { path: ".workflow/scratch/plan-widget.md" }, undefined, undefined, a.ctx);
  assert.equal(ck.details.decision, "approve");
  return a;
}

// each sizing rule separately: [rule id, the declared fields that trigger it]
const RULES: [string, Record<string, unknown>][] = [
  ["risk_strong", { risk: ["guard"] }],
  ["risk_strong", { risk: ["design"] }],
];

for (const preset of PRESETS) for (const foreman of ["claude-opus-5-5", "claude-sonnet-5-5"]) {
  test(`${preset}, ${foreman} foreman: risk, heavy, and listed free picks are not rank-capped`, async (t) => {
    const a = await rig(t, preset, foreman);
    fs.writeFileSync(path.join(a.project, "big.py"), BIG);
    const ordinary = builder({ size: { files: ["big.py"] } });
    assert.equal((await a.launch(ordinary)).res, undefined);
    assert.equal(base(ordinary.model), SONNET);
    for (const [rule, fields] of RULES) {
      const input = builder(fields);
      const before = a.events("launch_sizing").length;
      const { res } = await a.launch(input);
      assert.equal(res, undefined, res?.reason);
      assert.equal(base(input.model), OPUS);
      assert.deepEqual(a.events("launch_sizing").slice(before).map((trace) => [trace.rule, trace.rung, trace.floor]), [[rule, "strong", "risk"]]);
    }
    const explicit = builder({ model: OPUS, risk: [] });
    assert.equal((await a.launch(explicit)).res, undefined);
    assert.equal(base(explicit.model), OPUS);
    const heavy = await rig(t, preset, foreman, { tier: "heavy" });
    const h = builder();
    assert.equal((await heavy.launch(h)).res, undefined);
    assert.equal(base(h.model), OPUS);
    assert.deepEqual(heavy.events("rung_top"), []);
    const guarded = builder({ risk: ["guard"] });
    const before = heavy.events("launch_sizing").length;
    assert.equal((await heavy.launch(guarded)).res, undefined);
    assert.equal(base(guarded.model), OPUS);
    assert.deepEqual(heavy.events("launch_sizing").slice(before).map((trace) => [trace.rung, trace.floor]), [["strong", "risk"]]);
  });
}

test("claude-bridge presets, Fable foreman: the sizing rules and the heavy tier still climb to Opus", async (t) => {
  for (const preset of PRESETS) for (const [rule, fields] of [RULES[0], RULES[1]] as [string, Record<string, unknown>][]) {
    const a = await rig(t, preset, "claude-fable-5-1");
    fs.writeFileSync(path.join(a.project, "big.py"), BIG);
    const input = builder(fields);
    const { res } = await a.launch(input);
    assert.equal(res, undefined, `${rule}: ${res?.reason}`);
    assert.equal(base(input.model), OPUS, rule);
    assert.deepEqual(a.events("rung_top"), []);
  }
  const heavy = await rig(t, "claude-bridge", "claude-fable-5-1", { tier: "heavy" });
  const input = builder();
  assert.equal((await heavy.launch(input)).res, undefined);
  assert.equal(base(input.model), OPUS);
  assert.deepEqual(heavy.events("rung_top"), []);
});
