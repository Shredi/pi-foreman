// D360: the launch `skill` key is read from every place the launch accepts it: a single launch's top level and its `options`, and a group call's top
// level and its `options` (pi-subagents applies a group's top-level `skill` to every child). The skill hint and the drop hint read the same value.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { launchSkillValue } from "../skillhint.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const ROLE_SKILLS = ["security-review", "finding-logic-bugs"];
const ROLES = { reviewer: { skills: ROLE_SKILLS }, explorer: { skills: ROLE_SKILLS } };

test("launchSkillValue: a single launch reads its top-level skill, then its options.skill", () => {
  const single = { agent: "reviewer", task: "x", options: { skill: ["probe-skill-alpha"] } };
  assert.deepEqual(launchSkillValue(single, single), ["probe-skill-alpha"]);
  const both = { agent: "reviewer", task: "x", skill: "top-one", options: { skill: ["probe-skill-alpha"] } };
  assert.equal(launchSkillValue(both, both), "top-one", "the top-level key wins");
  const none = { agent: "reviewer", task: "x" };
  assert.equal(launchSkillValue(none, none), undefined);
});

test("launchSkillValue: a group entry reads the call's top-level skill, then the call's options.skill", () => {
  const entry = { agent: "reviewer", task: "x" };
  const top = { tasks: [entry], skill: ["probe-skill-beta"] };
  assert.deepEqual(launchSkillValue(entry, top), ["probe-skill-beta"]);
  const opts = { tasks: [entry], options: { skill: ["probe-skill-gamma"] } };
  assert.deepEqual(launchSkillValue(entry, opts), ["probe-skill-gamma"]);
  assert.equal(launchSkillValue(entry, { tasks: [entry] }), undefined);
});

async function launch(t: Parameters<typeof r11Rig>[0], input: Record<string, unknown>, probes: string[] = []) {
  const r = await r11Rig(t, {}, { ctx: reviewAllowOpts().ctx, config: { ...reviewAllowOpts().config, roles: ROLES }, deps: { mcpChild: { resolveRoot: () => null } } });
  for (const probe of probes) {
    const dir = path.join(r.project, ".pi", "skills", probe);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${probe}\ndescription: probe skill\n---\nbody\n`);
  }
  const { id, res } = await r.launch(input);
  assert.notEqual(res?.block, true, "a hint never refuses the launch");
  await r.started(id, input, `run-${id}`);
  return { skillHint: r.events("skill_launch_hint").map((e) => e.reason), drop: r.events("skill_drop_hint").map((e) => [e.role, e.reason]) };
}

test("a single launch with options.skill names the skill: no skill hint for a skill the key already gives", async (t) => {
  const out = await launch(t, { agent: "reviewer", task: "use the skill probe-skill-delta here", options: { skill: ["probe-skill-delta"] } }, ["probe-skill-delta"]);
  assert.deepEqual(out.skillHint, [], "the options key gives the skill");
});

test("a group call with a top-level skill: no skill hint for its entries", async (t) => {
  const out = await launch(t, { tasks: [{ agent: "explorer", task: "use the skill probe-skill-epsilon here" }], skill: ["probe-skill-epsilon"] }, ["probe-skill-epsilon"]);
  assert.deepEqual(out.skillHint, [], "the group key reaches every child");
});

test("a group call with options.skill: no skill hint for its entries", async (t) => {
  const out = await launch(t, { tasks: [{ agent: "explorer", task: "use the skill probe-skill-zeta here" }], options: { skill: ["probe-skill-zeta"] } }, ["probe-skill-zeta"]);
  assert.deepEqual(out.skillHint, []);
});

test("a single launch whose options.skill leaves out a role skill: drop hint names it", async (t) => {
  const out = await launch(t, { agent: "reviewer", task: "review the diff", options: { skill: ["verifying-permission-gate"] } });
  assert.deepEqual(out.drop, [["reviewer", "security-review,finding-logic-bugs"]]);
});

test("a group call whose top-level skill leaves out a role skill: drop hint names it for the entry", async (t) => {
  const out = await launch(t, { tasks: [{ agent: "explorer", task: "review the diff" }], skill: ["verifying-permission-gate"] });
  assert.deepEqual(out.drop, [["explorer", "security-review,finding-logic-bugs"]]);
});
