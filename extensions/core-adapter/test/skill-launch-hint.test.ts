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

const suggested = (line: string): string => /pass skill: (\[[^\]]*\]) as a top-level key/.exec(line)?.[1] ?? "";

test("the hint line names skill as a top-level key beside agent and task, never inside options", () => {
  const line = skillHintLine("builder", ["zebra-quartz"], [], []);
  assert.equal(suggested(line), '["zebra-quartz"]');
  assert.match(line, /as a top-level key of the subagent call, beside agent and task/);
  assert.match(line, /never inside options/);
});

test("the hint line lists the role's own skills too, since skill replaces them for the launch", () => {
  const line = skillHintLine("reviewer", ["zebra-quartz"], ["security-review", "finding-logic-bugs"], []);
  assert.equal(suggested(line), '["security-review", "finding-logic-bugs", "zebra-quartz"]');
  assert.match(line, /replaces the role's skills/);
});

test("the hint line keeps the launch's own skill key: catalog, launch key, named, deduplicated case-insensitively", () => {
  const line = skillHintLine("reviewer", ["zebra-quartz", "Security-Review"], ["security-review"], ["Own-Skill", "SECURITY-REVIEW", "zebra-quartz"]);
  assert.equal(suggested(line), '["security-review", "Own-Skill", "zebra-quartz"]');
});

async function launchText(t: Parameters<typeof r11Rig>[0], name: string, extra: Record<string, unknown>): Promise<{ blocked: boolean; text: string; input: Record<string, unknown> }> {
  const r = await r11Rig(t, {}, { ctx: reviewAllowOpts().ctx, config: { ...reviewAllowOpts().config }, deps: { mcpChild: { resolveRoot: () => null } } });
  const dir = path.join(r.project, ".pi", "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: probe skill\n---\nbody\n`);
  const input = { agent: "reviewer", task: `check it with ${name}`, ...extra };
  const { id, res } = await r.launch(input);
  const text = JSON.stringify(await r.started(id, input, `run-${id}`));
  return { blocked: res?.block === true, text, input };
}

test("a task naming a skill the child cannot load: hint, launch not blocked", async (t) => {
  const out = await launchText(t, "probe-skill-alpha", {});
  assert.equal(out.blocked, false);
  assert.match(out.text, /the task names skill probe-skill-alpha/);
  assert.match(out.text, /pass skill: \[\\"security-review\\", \\"finding-logic-bugs\\", \\"probe-skill-alpha\\"\]/);
  assert.match(out.text, /as a top-level key of the subagent call/);
});

test("a skill given inside options: lifted to the top level, no hint", async (t) => {
  const out = await launchText(t, "probe-skill-gamma", { options: { skill: ["probe-skill-gamma"] } });
  assert.equal(out.blocked, false);
  assert.doesNotMatch(out.text, /the task names skill/);
  assert.deepEqual(out.input.skill, ["probe-skill-gamma"], "the launch carries skill at the top level");
  assert.equal("options" in out.input, false, "options is emptied and removed");
});

test("the same skill in the launch skill key: no hint", async (t) => {
  const out = await launchText(t, "probe-skill-beta", { skill: ["probe-skill-beta"] });
  assert.equal(out.blocked, false);
  assert.doesNotMatch(out.text, /the task names skill/);
});
