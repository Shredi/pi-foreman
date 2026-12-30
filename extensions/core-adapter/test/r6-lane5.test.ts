import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveAll } from "../configload.ts";
import { listOf } from "../modellist.ts";
import { listed, plan } from "./_listlaunch.ts";
import { mk, plain } from "./_configtwin.ts";
import { ChildLadder, childMaxTurns, LadderState, strongAbove } from "../ladder.ts";
import { applyLaunchModels } from "../launchmodel.ts";
import { cliModelOf, foremanModelSpec } from "../session.ts";
import { sanitizeTrace, TRACE_FIELDS } from "../trace.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const readJson = (p: string) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
test("5a: a climb-eligible handoff proposes a strong launch with no reason", () => {
  const st = new LadderState();
  st.onLaunch("c1", "builder", true);
  st.onLaunched("c1", "run1");
  st.onRunEnd({ runId: "run1", summary: "RUNG_UP: context\nDone: x", status: "completed", role: "builder", resultPath: null });
  const input = { agent: "builder", task: "t", model: undefined as string | undefined };
  assert.equal(plan(input, { builder: listed("p/small:medium", "p/big:medium") }, st).climbs[0]?.reason, "context");
  assert.equal(input.model, "p/big:medium");
});

test("5c: the claude-bridge presets use Sonnet for explorer and builder and prefer Sonnet for reviewer", () => {
  const sonnet = "claude-bridge/claude-sonnet-5-5";
  const opus = "claude-bridge/claude-opus-5-5";
  for (const [file, reviewer] of [["claude-bridge", [sonnet, opus]], ["claude-bridge-sonnet-reviewer", sonnet]] as const) {
    const roles = plain(resolveAll(mk(readJson(`config/presets/${file}.json`)), "claude-bridge")) as Record<string, { model: unknown }>;
    for (const r of ["explorer", "builder"]) assert.equal(roles[r].model, sonnet, `${file} ${r}`);
    assert.deepEqual(roles.reviewer.model, reviewer, `${file} reviewer`);
    assert.equal(listOf(roles.builder).at(-1)?.model, opus);
  }
});

test("5d: a listed explorer pick is kept by the foreman planner; child sessions still map the role", () => {
  const roles = { explorer: listed("p/small", "p/more") };
  const input = { agent: "explorer", task: "t", model: "p/more" };
  assert.equal(plan(input, roles, new LadderState()).picks.get(input)?.picked, "foreman");
  assert.equal(input.model, "p/more");
  applyLaunchModels(input, roles, "high", undefined);
  assert.equal(input.model, "p/small");
});

test("5d: --model at startup counts as user-picked (model-pick path)", () => {
  assert.equal(cliModelOf(["node", "pi", "--model", "p/m"]), "p/m");
  assert.equal(cliModelOf(["node", "pi", "--model=p/m"]), "p/m");
  assert.equal(cliModelOf(["node", "pi"]), undefined);
  assert.equal(foremanModelSpec("p/overlay", undefined, "p/m"), null);
  assert.equal(foremanModelSpec("p/overlay", undefined, undefined), "p/overlay");
  assert.equal(foremanModelSpec("p/overlay", "p/s"), null);
});

test("5e: the default explorer strongAbove is 200000, other roles 100000", () => {
  const d = readJson("config/foreman.defaults.json");
  assert.equal(d.roles.explorer.strongAbove, 200000);
  assert.equal(d.ladder.strongAbove, 100000);
  assert.equal(strongAbove({ roles: d.roles, ladder: d.ladder }, undefined, "explorer"), 200000);
  assert.equal(strongAbove({ roles: d.roles, ladder: d.ladder }, undefined, "builder"), 100000);
  const l = new ChildLadder({ strongAbove: 200000, bottom: true });
  assert.equal(l.onUsage({ input: 1000 }), null);
  assert.equal(l.onUsage({ input: 150000 }), null);
  assert.equal(l.onUsage({ input: 210000 })?.trigger, "context");
});

test("5f: ladder.maxTurns.<role> (builder 100) wins; childMaxTurns is the fallback; child_turn_limit carries the limit", () => {
  const d = readJson("config/foreman.defaults.json");
  assert.equal(childMaxTurns({ ladder: d.ladder }, undefined, "builder"), 100);
  assert.equal(childMaxTurns({ ladder: d.ladder, roles: d.roles }, undefined, "reviewer"), 100);
  assert.equal(childMaxTurns({ ladder: { childMaxTurns: 9 } }, undefined, "builder"), 9);
  assert.equal(childMaxTurns({ ladder: { childMaxTurns: 9, maxTurns: { builder: 7 } } }, undefined, "builder"), 7);
  const l = new ChildLadder({ maxTurns: 2 });
  l.onUsage({});
  l.onUsage({});
  const steer = l.onUsage({});
  assert.deepEqual([steer?.trigger, steer?.count, steer?.limit], ["turns", 3, 2]);
  assert.ok((TRACE_FIELDS as readonly string[]).includes("limit"));
  assert.deepEqual(sanitizeTrace({ event: "child_turn_limit", role: "builder", turns: 3, limit: 2 }), { event: "child_turn_limit", role: "builder", turns: 3, limit: 2 });
});
