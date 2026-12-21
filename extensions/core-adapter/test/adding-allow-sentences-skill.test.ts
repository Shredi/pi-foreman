// The adding-allow-sentences skill ships with the package: Pi's loader accepts it, it is model-invoked and searchable, it names its triggers and boundary, links its template, and docs name it.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { parseFrontmatter, readVisibility } from "../skillvisibility.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DIR = path.join(REPO, "skills", "adding-allow-sentences");
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"] as const;
let saved: Record<string, string | undefined> = {};
let tmp = "";

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync(mkTestTmp("adding-allow-sentences-"));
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

test("the skills/ dir loads adding-allow-sentences through Pi's loadSkills with zero diagnostics and keeps model invocation on", () => {
  const result = loadSkills({ cwd: tmp, agentDir: process.env.PI_CODING_AGENT_DIR as string, skillPaths: [path.join(REPO, "skills")], includeDefaults: false });
  assert.deepEqual(result.diagnostics, []);
  const skill = result.skills.find((s) => s.name === "adding-allow-sentences");
  assert.ok(skill, JSON.stringify(result.skills.map((s) => s.name)));
  assert.ok(skill.description.length > 0 && skill.description.length <= 1024);
  assert.equal(skill.disableModelInvocation, false);
  for (const phrase of ["'add an allow sentence'", "'stop asking me about this'", "`owner`"]) assert.ok(skill.description.includes(phrase), phrase);
  assert.ok(skill.description.includes("Not for a call the judge refused"));
});

test("adding-allow-sentences names its directory, is searchable, stays within 200 lines and names its template", () => {
  const file = path.join(DIR, "SKILL.md");
  const text = fs.readFileSync(file, "utf8");
  assert.equal(parseFrontmatter(text).name, "adding-allow-sentences");
  assert.equal(readVisibility(file), "search");
  assert.ok(text.split("\n").length <= 200);
  assert.ok(text.includes("`scripts/add-allow-sentences.sh`"));
  assert.ok(fs.existsSync(path.join(DIR, "scripts", "add-allow-sentences.sh")));
  assert.ok(text.includes("docs/permissions.md"));
});

test("deny wording is discoverable and limits deny sentences to the protected-target check", () => {
  const file = path.join(DIR, "SKILL.md");
  const text = fs.readFileSync(file, "utf8");
  assert.ok(String(parseFrontmatter(text).description).includes("'add a deny sentence'"));
  for (const eol of ["\n", "\r\n"]) {
    assert.match(text.replace(/\r?\n/g, eol), /## Deny sentences\r?\n[^]*`KIND=deny`/);
  }
  assert.match(text, /read only by the protected-target check/);
  assert.match(text, /not a standing approval or an instruction to the judge/);
});

test("docs/roles.md names the skill and docs/permissions.md points to it", () => {
  assert.ok(fs.readFileSync(path.join(REPO, "docs", "roles.md"), "utf8").includes("skills/adding-allow-sentences"));
  assert.ok(fs.readFileSync(path.join(REPO, "docs", "permissions.md"), "utf8").includes("skills/adding-allow-sentences"));
});
