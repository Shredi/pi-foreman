// r3 item 3: a launch `skill` key replaces roles.<role>.skills. The skill hint suggests a key that keeps the role's own skills, and a
// drop hint names the role skills a launch key leaves out (trace `skill_drop_hint`). Both are hints: the launch is never refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { roleSkillsDropped, skillAdviceLine, skillDropLine } from "../skillhint.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const ROLE_SKILLS = ["security-review", "finding-logic-bugs"];

test("skillAdviceLine: the suggested key lists the role's skills, the launch key's entries, then the missing name", () => {
  const line = skillAdviceLine("reviewer", ["zebra-quartz"], ROLE_SKILLS, ["verifying-permission-gate"]);
  assert.match(line, /pass skill: \["security-review", "finding-logic-bugs", "verifying-permission-gate", "zebra-quartz"\] in the launch/);
  assert.match(line, /the key replaces roles\.reviewer\.skills/);
});

test("roleSkillsDropped: a key that omits a role skill drops it; false, no key, or a key holding the role's skills drops nothing", () => {
  assert.deepEqual(roleSkillsDropped({ skill: ["verifying-permission-gate"] }, ROLE_SKILLS), ROLE_SKILLS);
  assert.deepEqual(roleSkillsDropped({ skill: "finding-logic-bugs" }, ROLE_SKILLS), ["security-review"]);
  assert.deepEqual(roleSkillsDropped({ skill: "security-review, finding-logic-bugs" }, ROLE_SKILLS), []);
  assert.deepEqual(roleSkillsDropped({ skill: ["Security-Review", "finding-logic-bugs"] }, ROLE_SKILLS), [], "names compare in any case");
  assert.deepEqual(roleSkillsDropped({ skill: false }, ROLE_SKILLS), [], "false is no skills for the launch: not a list that replaces");
  assert.deepEqual(roleSkillsDropped({}, ROLE_SKILLS), [], "no key: the role's skills stay");
  assert.deepEqual(roleSkillsDropped({ skill: [] }, ROLE_SKILLS), ROLE_SKILLS, "an empty key replaces the list too");
});

test("skillDropLine names the dropped skills and the fix", () => {
  assert.equal(
    skillDropLine("reviewer", ["security-review", "finding-logic-bugs"]),
    "pi-foreman: the launch skill key replaces roles.reviewer.skills, so the child loses security-review, finding-logic-bugs; add them to the key to keep them. The launch goes on.",
  );
});

const ROLES = { reviewer: { skills: ROLE_SKILLS } };

async function launch(t: Parameters<typeof r11Rig>[0], input: Record<string, unknown>, probe?: string) {
  const r = await r11Rig(t, {}, { ctx: reviewAllowOpts().ctx, config: { ...reviewAllowOpts().config, roles: ROLES }, deps: { mcpChild: { resolveRoot: () => null } } });
  if (probe) {
    const dir = path.join(r.project, ".pi", "skills", probe);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${probe}\ndescription: probe skill\n---\nbody\n`);
  }
  const { id, res } = await r.launch(input);
  assert.notEqual(res?.block, true, "a hint never refuses the launch");
  return { text: JSON.stringify(await r.started(id, input, `run-${id}`)), drop: r.events("skill_drop_hint") };
}

test("a launch key that leaves out a role skill: drop hint and trace event, launch not blocked", async (t) => {
  const out = await launch(t, { agent: "reviewer", task: "review the diff", skill: ["verifying-permission-gate"] });
  assert.match(out.text, /the launch skill key replaces roles\.reviewer\.skills, so the child loses security-review, finding-logic-bugs/);
  assert.deepEqual(out.drop.map((e) => [e.role, e.reason]), [["reviewer", "security-review,finding-logic-bugs"]]);
});

test("no drop hint for skill false, a key holding the role's skills, or no key", async (t) => {
  for (const extra of [{ skill: false }, { skill: ["security-review", "finding-logic-bugs", "verifying-permission-gate"] }, {}]) {
    const out = await launch(t, { agent: "reviewer", task: "review the diff", ...extra });
    assert.doesNotMatch(out.text, /replaces roles\.reviewer\.skills/, JSON.stringify(extra));
    assert.deepEqual(out.drop, [], JSON.stringify(extra));
  }
});

test("a skill hint suggests a key that keeps the role's own skills", async (t) => {
  const out = await launch(t, { agent: "reviewer", task: "use the skill probe-skill-delta here", skill: ["verifying-permission-gate"] }, "probe-skill-delta");
  assert.ok(out.text.includes('pass skill: [\\"security-review\\", \\"finding-logic-bugs\\", \\"verifying-permission-gate\\", \\"probe-skill-delta\\"]'), out.text);
});
