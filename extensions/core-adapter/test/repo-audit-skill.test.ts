// The repo-audit skill ships with the package: Pi's loader accepts it, it is model-invoked, its frontmatter marks it searchable and it names its trigger phrases and its boundary.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { isHiddenSkill, parseFrontmatter, readVisibility } from "../skillvisibility.ts";
import { parseMap } from "../../../scripts/foreman_test_groups.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// Windows checkouts hand the skill and reference text back with CRLF: every read goes through readText, so the line-based checks see LF.
const readText = (file: string) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"] as const;
let saved: Record<string, string | undefined> = {};
let tmp = "";

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync(mkTestTmp("repo-audit-skill-"));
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

test("the skills/ dir loads repo-audit through Pi's loadSkills with zero diagnostics and keeps model invocation on", () => {
  const result = loadSkills({ cwd: tmp, agentDir: process.env.PI_CODING_AGENT_DIR as string, skillPaths: [path.join(REPO, "skills")], includeDefaults: false });
  assert.deepEqual(result.diagnostics, []);
  const skill = result.skills.find((s) => s.name === "repo-audit");
  assert.ok(skill, JSON.stringify(result.skills.map((s) => s.name)));
  assert.ok(skill.description.length > 0 && skill.description.length <= 1024);
  assert.equal(skill.disableModelInvocation, false);
  const body = readText(path.join(REPO, "skills", "repo-audit", "SKILL.md"));
  assert.ok(body.includes("'audit the repo'"));
  assert.ok(skill.description.includes("'which review findings keep coming back'"));
  assert.ok(skill.description.includes("Not for security audits"));
  assert.ok(body.split("\n").length <= 200, "the body stays under about 200 lines");
});

test("the repo-audit description names the test-group trigger phrases and keeps the existing ones", () => {
  const result = loadSkills({ cwd: tmp, agentDir: process.env.PI_CODING_AGENT_DIR as string, skillPaths: [path.join(REPO, "skills")], includeDefaults: false });
  const skill = result.skills.find((s) => s.name === "repo-audit");
  assert.ok(skill);
  assert.ok(skill.description.length <= 1024);
  for (const phrase of ["'prepare test groups'", "'draft a test group map'", "'tune the test groups'", "'audit the repo'", "'which review findings keep coming back'", "Not for security audits"]) {
    assert.ok(skill.description.includes(phrase), `description lacks ${phrase}`);
  }
});

test("SKILL.md has a Part: test groups section that names both modes, keeps the run rules and links the reference", () => {
  const body = readText(path.join(REPO, "skills", "repo-audit", "SKILL.md"));
  const at = body.indexOf("## Part: test groups");
  assert.ok(at >= 0, "missing the ## Part: test groups heading");
  const section = body.slice(at);
  assert.ok(section.includes("prepare") && section.includes("tune"), "the section names the prepare and tune modes");
  assert.ok(section.includes("Rules of the run"), "the section says the run rules still apply");
  assert.ok(section.includes("references/test-groups.md"), "the section links the reference");
});

test("references/test-groups.md names the eight checks, the 14-day skip and the record rules", () => {
  const file = path.join(REPO, "skills", "repo-audit", "references", "test-groups.md");
  assert.ok(fs.existsSync(file), "the reference file exists");
  const text = readText(file);
  for (let i = 1; i <= 8; i++) assert.ok(new RegExp(`^\\| ${i} \\|`, "m").test(text), `check row ${i} is missing`);
  assert.ok(!/^\| 9 \|/m.test(text), "the check table has exactly eight rows");
  for (const label of ["each group runs alone", "run time per group", "single-file command", "hidden inputs", "shared rigs", "select-all paths", "ci jobs", "unstable tests"]) {
    assert.ok(text.toLowerCase().includes(label), `check label missing: ${label}`);
  }
  assert.ok(text.includes("14 days"), "the 14-day skip is stated");
  assert.ok(text.includes("DECISION:"), "narrowing is marked DECISION:");
  assert.ok(text.includes("state folder"), "the record location is named");
});

test("the JSON map example in references/test-groups.md parses with the harness's parseMap", () => {
  const text = readReference();
  const m = /```json\n([\s\S]*?)\n```/.exec(text);
  assert.ok(m, "the reference holds a json example");
  const parsed = parseMap(m[1]);
  assert.equal((parsed as { error?: string }).error, undefined, JSON.stringify(parsed));
});

test("CRLF copies of the reference keep the JSON example, the section slices and the check rows", () => {
  const crlf = path.join(tmp, "test-groups-crlf.md");
  fs.writeFileSync(crlf, readReference().replace(/\n/g, "\r\n"));
  const text = readText(crlf);
  const m = /```json\n([\s\S]*?)\n```/.exec(text);
  assert.ok(m, "the CRLF reference holds a json example");
  assert.equal((parseMap(m[1]) as { error?: string }).error, undefined);
  assert.match(sectionOf(text, "## Tune without a record"), /file type/);
  assert.match(text, /^\| 4 \|.*top-level folder.*imports/m);
});

test("repo-audit names its directory and its frontmatter marks it searchable", () => {
  const file = path.join(REPO, "skills", "repo-audit", "SKILL.md");
  const fm = parseFrontmatter(fs.readFileSync(file, "utf8"));
  assert.equal(fm.name, "repo-audit");
  assert.equal(fm.metadata.visibility, "search");
  assert.equal(readVisibility(file), "search");
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, "config", "foreman.defaults.json"), "utf8"));
  assert.ok(isHiddenSkill("repo-audit", { visible: cfg.skills.visible, hidden: cfg.skills.hidden }, "search"));
});

const readReference = () => readText(path.join(REPO, "skills", "repo-audit", "references", "test-groups.md"));
const sectionOf = (text: string, heading: string) => {
  const at = text.indexOf(heading);
  assert.ok(at >= 0, `missing ${heading}`);
  const next = text.indexOf("\n## ", at + heading.length);
  return text.slice(at, next < 0 ? undefined : next);
};

test("tune without a record gathers CI history once: --log-failed only for unmapped steps, file type kept, push runs from diff-tree", () => {
  const sec = sectionOf(readReference(), "## Tune without a record");
  assert.match(sec, /[Tt]ake `--log-failed` only for runs whose failing step name does not map to a group/);
  assert.match(sec, /file type/);
  assert.match(sec, /per-call timeout/);
  assert.match(sec, /cache file/);
  assert.match(sec, /git diff-tree --no-commit-id --name-only -r/);
  assert.match(sec, /not replayable/);
});

test("a would-be miss on an unstable test is not a widening, and without cause rows the catch rate is raw plus a filtered rate", () => {
  const sec = sectionOf(readReference(), "## Tune without a record");
  assert.ok(sec.includes("is an `unstable` finding, not a widening"), "unstable miss rule missing");
  assert.match(sec, /raw catch rate/);
  assert.match(sec, /3 or more unrelated branches/);
  assert.match(sec, /main-push cluster/);
});

test("the report gives the share of commits or replayed runs that select every group, with and without a record", () => {
  const ref = readReference();
  assert.match(sectionOf(ref, "## Tune without a record"), /share of .{0,80}select every group/);
  assert.match(sectionOf(ref, "## Tune with a record"), /share of .{0,80}select every group/);
});

test("check 4 greps path literals per top-level folder before it reads imports", () => {
  assert.match(readReference(), /^\| 4 \|.*top-level folder.*imports/m);
});

test("check 4 names the import-path and folder-scan patterns, sys.path and rglob", () => {
  const row = readReference().split("\n").find((l) => l.startsWith("| 4 |")) ?? "";
  assert.ok(row, "check 4 row missing");
  assert.match(row, /sys\.path/);
  assert.match(row, /rglob/);
});
