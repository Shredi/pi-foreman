// D274: a launch whose task names a skill the child cannot load gets a hint that points to the launch `skill` key; the launch itself is never blocked.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { launchSkillKeys, skillHintLine, unloadableSkillsNamed } from "../skillhint.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

test("unloadableSkillsNamed: whole tokens, six characters or more, not in catalog or launch key", () => {
  const avail = ["zebra-quartz", "plan", "security-review", "zebra"];
  assert.deepEqual(unloadableSkillsNamed("use zebra-quartz now", avail, [], []), ["zebra-quartz"]);
  assert.deepEqual(unloadableSkillsNamed("read the plan first", avail, [], []), [], "short names are common words");
  assert.deepEqual(unloadableSkillsNamed("use zebra-quartz now", avail, ["zebra-quartz"], []), [], "in the role catalog");
  assert.deepEqual(unloadableSkillsNamed("use zebra-quartz now", avail, [], ["Zebra-Quartz"]), [], "in the launch skill key");
  assert.deepEqual(unloadableSkillsNamed("see my-zebra-quartz-x", avail, [], []), [], "inside another word");
  assert.deepEqual(unloadableSkillsNamed("load security-review.", avail, [], []), ["security-review"], "end of sentence");
});

test("launchSkillKeys reads a string or a list", () => {
  assert.deepEqual(launchSkillKeys({ skill: "a-b, c-d" }), ["a-b", "c-d"]);
  assert.deepEqual(launchSkillKeys({ skill: ["a-b"] }), ["a-b"]);
  assert.deepEqual(launchSkillKeys({ skill: false }), []);
  assert.deepEqual(launchSkillKeys({}), []);
});

test("the hint line names the launch skill key", () => {
  assert.match(skillHintLine("builder", ["zebra-quartz"]), /pass skill: \["zebra-quartz"\] in the launch/);
});

async function launchText(t: Parameters<typeof r11Rig>[0], name: string, extra: Record<string, unknown>): Promise<{ blocked: boolean; text: string }> {
  const r = await r11Rig(t, {}, { ctx: reviewAllowOpts().ctx, config: { ...reviewAllowOpts().config }, deps: { mcpChild: { resolveRoot: () => null } } });
  const dir = path.join(r.project, ".pi", "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: probe skill\n---\nbody\n`);
  const input = { agent: "reviewer", task: `check it with ${name}`, ...extra };
  const { id, res } = await r.launch(input);
  const text = JSON.stringify(await r.started(id, input, `run-${id}`));
  return { blocked: res?.block === true, text };
}

test("a task naming a skill the child cannot load: hint, launch not blocked", async (t) => {
  const out = await launchText(t, "probe-skill-alpha", {});
  assert.equal(out.blocked, false);
  assert.match(out.text, /the task names skill probe-skill-alpha/);
  assert.match(out.text, /pass skill: \[\\"probe-skill-alpha\\"\]/);
});

test("the same skill in the launch skill key: no hint", async (t) => {
  const out = await launchText(t, "probe-skill-beta", { skill: ["probe-skill-beta"] });
  assert.equal(out.blocked, false);
  assert.doesNotMatch(out.text, /the task names skill/);
});
