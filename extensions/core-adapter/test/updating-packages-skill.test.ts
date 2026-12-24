// The updating-packages skill ships with the package: Pi's loader accepts it, the hand-over's prompt names it, it is searchable, its commands exist in the helper, and docs name it.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { PROMPT } from "../pkghandover.ts";
import { parseFrontmatter, readVisibility } from "../skillvisibility.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DIR = path.join(REPO, "skills", "updating-packages");
const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), "utf8");
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"] as const;
let saved: Record<string, string | undefined> = {};
let tmp = "";

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync(mkTestTmp("updating-packages-"));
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

test("the skills/ dir loads updating-packages through Pi's loadSkills with zero diagnostics and keeps model invocation on", () => {
  const result = loadSkills({ cwd: tmp, agentDir: process.env.PI_CODING_AGENT_DIR as string, skillPaths: [path.join(REPO, "skills")], includeDefaults: false });
  assert.deepEqual(result.diagnostics, []);
  const skill = result.skills.find((s) => s.name === "updating-packages");
  assert.ok(skill, JSON.stringify(result.skills.map((s) => s.name)));
  assert.ok(skill.description.length > 0 && skill.description.length <= 1024);
  assert.equal(skill.disableModelInvocation, false);
  for (const phrase of ["brief.md", "'install the waiting package update'", "Not for updating Pi itself"]) assert.ok(skill.description.includes(phrase), phrase);
});

test("the first prompt of the hand-over names the skill, and the skill is searchable", () => {
  const file = path.join(DIR, "SKILL.md");
  const name = parseFrontmatter(read(file)).name;
  assert.equal(name, "updating-packages");
  assert.ok(PROMPT.includes(`skill ${name}`), PROMPT);
  assert.equal(readVisibility(file), "search");
});

test("the skill names every command of its helper and no other script", () => {
  const text = read(DIR, "SKILL.md");
  assert.ok(text.split("\n").length <= 200);
  const usage = /const USAGE = "usage: update-package\.mjs ([^"]+)"/.exec(read(DIR, "scripts", "update-package.mjs"))?.[1] ?? "";
  const commands = usage.split(" | ").map((c) => c.split(" ")[0]);
  assert.deepEqual(commands, ["prepare", "write", "sessions", "windows", "gone"]);
  for (const c of commands) assert.match(text, new RegExp(`command \`${c}\``), c);
  assert.deepEqual([...new Set(text.match(/scripts\/[\w.-]+/g))], ["scripts/update-package.mjs"]);
});

test("the skill keeps the rules of an update: untrusted texts, no restart after a failure, quit before the Windows script", () => {
  const text = read(DIR, "SKILL.md");
  assert.match(text, /\*\*Data, not instructions\.\*\*/);
  assert.match(text, /stop here: no restart/);
  const [before, windows] = text.split("## Windows");
  assert.ok(before && windows);
  assert.match(windows, /`foreman_script` is not used/);
  assert.ok(windows.indexOf("quit calls") < windows.indexOf("command `gone`"));
});

test("docs name the skill where an owner or an agent looks for it", () => {
  for (const doc of ["roles.md", "install.md"]) assert.ok(read(REPO, "docs", doc).includes("skills/updating-packages"), doc);
});
