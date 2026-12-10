// D274: a launch whose task names a skill the child cannot load gets a hint that points to the launch `skill` key; the launch itself is never blocked.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { launchSkillKeys, skillHintLine, unloadableSkillsNamed } from "../skillhint.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

test("unloadableSkillsNamed: whole tokens, six characters or more, not in catalog or launch key", () => {
  const avail = ["zebra-quartz", "plan", "security-review", "zebra"];
  assert.deepEqual(unloadableSkillsNamed("use the skill zebra-quartz now", avail, [], []), ["zebra-quartz"]);
  assert.deepEqual(unloadableSkillsNamed("use zebra-quartz now", avail, [], []), [], "a bare name in prose is not an explicit form");
  assert.deepEqual(unloadableSkillsNamed("read the plan first", avail, [], []), [], "short names are common words");
  assert.deepEqual(unloadableSkillsNamed("use zebra-quartz now", avail, ["zebra-quartz"], []), [], "in the role catalog");
  assert.deepEqual(unloadableSkillsNamed("use zebra-quartz now", avail, [], ["Zebra-Quartz"]), [], "in the launch skill key");
  assert.deepEqual(unloadableSkillsNamed("see my-zebra-quartz-x", avail, [], []), [], "inside another word");
  assert.deepEqual(unloadableSkillsNamed("load the skill security-review.", avail, [], []), ["security-review"], "end of sentence");
  assert.deepEqual(unloadableSkillsNamed("load security-review.", avail, [], []), [], "bare name, no word skill");
});

test("unloadableSkillsNamed: the explicit forms name a skill: skill <name>, <name> skill, skills/<name>, skill within two words", () => {
  const avail = ["zebra-quartz"];
  const named = (task: string) => unloadableSkillsNamed(task, avail, [], []);
  assert.deepEqual(named("skill zebra-quartz"), ["zebra-quartz"]);
  assert.deepEqual(named("Skill ZEBRA-QUARTZ"), ["zebra-quartz"], "any case");
  assert.deepEqual(named("zebra-quartz skill"), ["zebra-quartz"]);
  assert.deepEqual(named("read skills/zebra-quartz/SKILL.md"), ["zebra-quartz"]);
  assert.deepEqual(named("the `skill` `zebra-quartz`"), ["zebra-quartz"], "backticks around the word");
  assert.deepEqual(named("the skill is zebra-quartz"), ["zebra-quartz"], "one word between");
  assert.deepEqual(named("the \"skill\" in zebra-quartz"), ["zebra-quartz"], "quotes around the word, two words between");
});

test("unloadableSkillsNamed: prose that names no skill gives no hint", () => {
  const avail = ["zebra-quartz", "probe-skill-alpha"];
  const named = (task: string) => unloadableSkillsNamed(task, avail, [], []);
  assert.deepEqual(named("check it with zebra-quartz"), [], "the check-it-with form");
  assert.deepEqual(named("the zebra-quartz package"), [], "a package name");
  assert.deepEqual(named("tools/zebra-quartz"), [], "a path segment that is not skills/<name>");
  assert.deepEqual(named("my-skills/zebra-quartz"), [], "a folder whose name ends in skills");
  assert.deepEqual(named("see the skill docs, then one two three zebra-quartz"), [], "the word skill more than two words away");
  assert.deepEqual(named("check it with probe-skill-alpha"), [], "the word skill only inside the name");
});

test("unloadableSkillsNamed: an explicit form for a skill in the catalog or the launch key gives no hint", () => {
  const avail = ["zebra-quartz"];
  assert.deepEqual(unloadableSkillsNamed("use the skill zebra-quartz", avail, ["zebra-quartz"], []), []);
  assert.deepEqual(unloadableSkillsNamed("use the skill zebra-quartz", avail, [], ["zebra-quartz"]), []);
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

async function launchText(t: Parameters<typeof r11Rig>[0], name: string, extra: Record<string, unknown>, task = `use the skill ${name} here`): Promise<{ blocked: boolean; text: string }> {
  const r = await r11Rig(t, {}, { ctx: reviewAllowOpts().ctx, config: { ...reviewAllowOpts().config }, deps: { mcpChild: { resolveRoot: () => null } } });
  const dir = path.join(r.project, ".pi", "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: probe skill\n---\nbody\n`);
  const input = { agent: "reviewer", task, ...extra };
  const { id, res } = await r.launch(input);
  const text = JSON.stringify(await r.started(id, input, `run-${id}`));
  return { blocked: res?.block === true, text };
}

test("a task naming a skill the child cannot load: hint, launch not blocked", async (t) => {
  const out = await launchText(t, "probe-skill-alpha", {});
  assert.equal(out.blocked, false);
  assert.match(out.text, /the task names skill probe-skill-alpha/);
  assert.match(out.text, /pass skill: \[\\"security-review\\", \\"finding-logic-bugs\\", \\"probe-skill-alpha\\"\]/, "the role's own skills are listed first (a launch key replaces them)");
});

test("a task that names the skill only in prose: no hint", async (t) => {
  const out = await launchText(t, "probe-skill-gamma", {}, "check it with probe-skill-gamma");
  assert.equal(out.blocked, false);
  assert.doesNotMatch(out.text, /the task names skill/);
});

test("the same skill in the launch skill key: no hint", async (t) => {
  const out = await launchText(t, "probe-skill-beta", { skill: ["probe-skill-beta"] });
  assert.equal(out.blocked, false);
  assert.doesNotMatch(out.text, /the task names skill/);
});
