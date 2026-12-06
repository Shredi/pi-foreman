// The finding-logic-bugs skill ships with the package: Pi's loader accepts it, it is model-invoked, the reviewer's default list names it, and the body names the probe folder, the test runner and the high-stakes use.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { parseFrontmatter } from "../skillvisibility.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"] as const;
let saved: Record<string, string | undefined> = {};
let tmp = "";

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync(mkTestTmp("finding-logic-bugs-skill-"));
  fs.mkdirSync(path.join(tmp, "home"), { recursive: true });
  process.env.HOME = path.join(tmp, "home");
  process.env.USERPROFILE = path.join(tmp, "home");
  process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmTestTmp(tmp);
});

test("the skills/ dir loads finding-logic-bugs through Pi's loadSkills with zero diagnostics and keeps model invocation on", () => {
  const result = loadSkills({ cwd: tmp, agentDir: process.env.PI_CODING_AGENT_DIR as string, skillPaths: [path.join(REPO, "skills")], includeDefaults: false });
  assert.deepEqual(result.diagnostics, []);
  const skill = result.skills.find((s) => s.name === "finding-logic-bugs");
  assert.ok(skill, JSON.stringify(result.skills.map((s) => s.name)));
  assert.ok(skill.description.length > 0 && skill.description.length <= 1024);
  assert.equal(skill.disableModelInvocation, false);
  assert.ok(skill.description.includes('"find logic bugs"'));
  assert.ok(skill.description.includes("Not for style"));
});

test("the frontmatter name equals the directory name and the skill is always on (no visibility: search)", () => {
  const file = path.join(REPO, "skills", "finding-logic-bugs", "SKILL.md");
  const fm = parseFrontmatter(fs.readFileSync(file, "utf8"));
  assert.equal(fm.name, "finding-logic-bugs");
  assert.notEqual(fm.metadata?.visibility, "search", "the reviewer reads it from its catalog, so it must stay listed");
});

test("the body names the probe folder, the test runner, the high-stakes use and the foreman's hand-on", () => {
  const body = fs.readFileSync(path.join(REPO, "skills", "finding-logic-bugs", "SKILL.md"), "utf8");
  assert.ok(body.includes("`$FOREMAN_OUT`"), "probes go into the output folder");
  assert.ok(body.includes("`test_run`"), "probes run through the test queue");
  assert.ok(body.includes("high-stakes"), "the skill names the high-stakes review");
  assert.ok(body.includes("failing-first"), "the foreman hands the probe to the builder as the failing-first test");
  assert.match(body, /Source: Anthropic, "Finding logic bugs" \(https:\/\/www\.anthropic\.com\/research\/finding-logic-bugs\)/, "the source article is cited");
  assert.ok(body.split("\n").length <= 200, "the body stays under about 200 lines");
});

test("the reviewer's default skill list names finding-logic-bugs after security-review", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, "config", "foreman.defaults.json"), "utf8"));
  assert.deepEqual(cfg.roles.reviewer.skills, ["security-review", "finding-logic-bugs"]);
  const role = fs.readFileSync(path.join(REPO, "agents", "reviewer.md"), "utf8");
  assert.ok(role.includes("`finding-logic-bugs`"), "the reviewer file says when to read the skill");
});
