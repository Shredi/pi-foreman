// The prompting-guides skill ships with the package and carries the audit mode: Pi's loader accepts it, its description keeps the old trigger and the boundary and adds the audit triggers, its body names the two audit reference pages, and each reference page opens with its source and check date.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SKILL_DIR = path.join(REPO, "skills", "prompting-guides");
const ENV_KEYS = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"] as const;
let saved: Record<string, string | undefined> = {};
let tmp = "";

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync(mkTestTmp("prompting-guides-audit-"));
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

// Read text with LF line endings: a Windows checkout (core.autocrlf) gives CRLF, and the line checks split on "\n".
function readText(file: string): string {
  return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

const PROMPT_AUDIT = "references/prompt-audit.md";
const HARNESS_AUDIT = "references/harness-audit.md";

test("the skills/ dir loads prompting-guides through Pi's loadSkills with zero diagnostics", () => {
  const result = loadSkills({ cwd: tmp, agentDir: process.env.PI_CODING_AGENT_DIR as string, skillPaths: [path.join(REPO, "skills")], includeDefaults: false });
  assert.deepEqual(result.diagnostics, []);
  const skill = result.skills.find((s) => s.name === "prompting-guides");
  assert.ok(skill, JSON.stringify(result.skills.map((s) => s.name)));
  assert.equal(skill.disableModelInvocation, false);
});

test("the description keeps the old trigger and the boundary, and adds the four audit triggers", () => {
  const result = loadSkills({ cwd: tmp, agentDir: process.env.PI_CODING_AGENT_DIR as string, skillPaths: [path.join(REPO, "skills")], includeDefaults: false });
  const skill = result.skills.find((s) => s.name === "prompting-guides");
  assert.ok(skill);
  const d = skill.description;
  assert.ok(d.length > 0 && d.length <= 1024, `description is ${d.length} chars`);
  assert.ok(d.includes("remove instructions written for older models"));
  assert.ok(d.includes("Not for"));
  for (const phrase of ["audit the prompts", "prompt audit", "harness audit", "find outdated rules in the harness"]) {
    assert.ok(d.includes(`"${phrase}"`) || d.includes(`'${phrase}'`), `missing trigger phrase: ${phrase}`);
  }
});

test("the body stays under 200 lines, has the Audit mode section naming both references, and states the measured-nothing sentence", () => {
  const body = readText(path.join(SKILL_DIR, "SKILL.md"));
  assert.ok(body.split("\n").length <= 200, "the body stays under about 200 lines");
  const start = body.indexOf("\n## 5. Audit mode");
  assert.ok(start >= 0, "missing ## 5. Audit mode heading");
  const section = body.slice(start + 1).split(/\n## /)[0];
  assert.ok(section.includes(PROMPT_AUDIT), "Audit mode does not name the prompt-audit reference");
  assert.ok(section.includes(HARNESS_AUDIT), "Audit mode does not name the harness-audit reference");
  assert.ok(section.includes("ran nothing and measured nothing"), "Audit mode lacks the measured-nothing sentence");
  assert.ok(body.includes("claude-api-prompt-audit") && body.includes("claude-api-harness-audit"), "step 2 does not list the two new knowledge ids");
});

test("both reference pages open with Source and Checked lines, list their contents first, and forbid editing unless asked", () => {
  for (const rel of [PROMPT_AUDIT, HARNESS_AUDIT]) {
    const file = path.join(SKILL_DIR, rel);
    assert.ok(fs.existsSync(file), `${rel} does not exist`);
    const text = readText(file);
    const head = text.split("\n").slice(0, 10).join("\n");
    assert.match(head, /^Source: https:\/\/raw\.githubusercontent\.com\/anthropics\/skills\/main\/skills\/claude-api\/shared\/[a-z-]+\.md$/m, `${rel}: Source line`);
    assert.match(head, /^Checked: \d{4}-\d{2}-\d{2}$/m, `${rel}: Checked line`);
    const lines = text.split("\n");
    const first = lines.findIndex((l) => l.startsWith("## "));
    assert.equal(lines[first], "## Contents", `${rel}: first ## section is not Contents`);
    const next = lines.findIndex((l, i) => i > first && l.startsWith("## "));
    const bullets = lines.slice(first + 1, next < 0 ? undefined : next).filter((l) => l.startsWith("- "));
    assert.ok(bullets.length >= 3, `${rel}: contents list has ${bullets.length} entries`);
    assert.match(text, /\bno file\b[^.]*\bunless\b/i, `${rel}: no-edit-unless-asked rule missing`);
  }
});

test("NOTICE credits the claude-api audit guides from anthropics/skills under Apache License 2.0", () => {
  const notice = readText(path.join(REPO, "NOTICE"));
  assert.ok(notice.includes("anthropics/skills"), "NOTICE does not name anthropics/skills");
  assert.ok(notice.includes("Apache License 2.0"), "NOTICE does not name Apache License 2.0");
});

test("config/knowledge.json has both audit sources, each pointing at an existing target", () => {
  const manifest = JSON.parse(readText(path.join(REPO, "config", "knowledge.json")));
  const byId = new Map(manifest.sources.map((s: { id: string }) => [s.id, s]));
  const expect: Array<[string, string, string]> = [
    ["claude-api-prompt-audit", "prompt-audit.md", PROMPT_AUDIT],
    ["claude-api-harness-audit", "harness-audit.md", HARNESS_AUDIT],
  ];
  for (const [id, page, target] of expect) {
    const src = byId.get(id) as { url: string; target: string } | undefined;
    assert.ok(src, `missing knowledge source ${id}`);
    assert.equal(src.url, `https://raw.githubusercontent.com/anthropics/skills/main/skills/claude-api/shared/${page}`);
    assert.equal(src.target, `skills/prompting-guides/${target}`);
    assert.ok(fs.existsSync(path.join(REPO, src.target)), `${id}: target ${src.target} does not exist`);
  }
});

// Keep sections: what is never a removal finding. Each page lists a Keep entry and carries its section.
function sectionOf(text: string, heading: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === heading);
  assert.ok(start >= 0, `missing heading ${heading}`);
  const next = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start, next < 0 ? undefined : next).join("\n");
}

const MODEL_GUIDES = [
  { family: "Claude Opus 5.6", file: "claude-opus-5-6", id: "claude-opus-5-6", url: "https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6" },
  { family: "Claude Sonnet 5.6", file: "claude-sonnet-5-6", id: "claude-sonnet-5-6", url: "https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-6" },
  { family: "Google Gemini 4", file: "gemini-4", id: "gemini-prompting", url: "https://aistudio.google.com/docs/prompting-strategies.md" },
];

function routingRows(): string[] {
  return sectionOf(readText(path.join(SKILL_DIR, "SKILL.md")), "## 2. Read the one matching reference")
    .split("\n").filter((line) => line.startsWith("|"));
}

test("every reference in the prompting-guides routing table is a file", () => {
  const refs = [...routingRows().join("\n").matchAll(/`(references\/[^`]+\.md)`/g)];
  assert.ok(refs.length > 0, "no reference paths in routing table");
  for (const [, ref] of refs) {
    assert.ok(fs.statSync(path.join(SKILL_DIR, ref), { throwIfNoEntry: false })?.isFile(), `${ref} is not a file`);
  }
});

for (const { family, file, url } of MODEL_GUIDES) {
  test(`${family} is routed to a guide that opens with Source, Checked and Contents`, () => {
    const ref = `references/${file}.md`;
    const row = routingRows().find((line) => line.split("|")[1].trim() === family);
    assert.ok(row?.includes(`\`${ref}\``), `missing route for ${family} to ${ref}`);
    const text = readText(path.join(SKILL_DIR, ref));
    const firstSection = text.search(/^## /m);
    assert.ok(firstSection > 0, `${ref}: missing sections`);
    const intro = text.slice(0, firstSection).split("\n");
    assert.ok(intro.includes(`Source: ${url}`), `${ref}: missing Source line`);
    assert.ok(intro.includes("Checked: 2026-12-23"), `${ref}: missing Checked line`);
    assert.match(text.slice(firstSection), /^## Contents\n\n- /, `${ref}: Contents must be the first section`);
  });
}

test("knowledge manifest lists all three model guides and every prompting-guides target is a file", () => {
  const { sources } = JSON.parse(readText(path.join(REPO, "config", "knowledge.json"))) as {
    sources: { id: string; url: string; target?: string; sha256?: string }[];
  };
  for (const { id, file, url } of MODEL_GUIDES) {
    const source = sources.find((entry) => entry.id === id);
    assert.ok(source, `missing knowledge source ${id}`);
    assert.equal(source.url, url);
    assert.equal(source.target, `skills/prompting-guides/references/${file}.md`);
    assert.match(source.sha256 ?? "", /^[a-f0-9]{64}$/, `${id}: missing accepted hash`);
  }
  for (const { id, target } of sources) {
    if (!target?.startsWith("skills/prompting-guides/")) continue;
    assert.ok(fs.statSync(path.join(REPO, target), { throwIfNoEntry: false })?.isFile(), `${id}: ${target} is not a file`);
  }
});

test("both audit pages list a Keep entry in their contents and carry a ## Keep section", () => {
  for (const rel of [PROMPT_AUDIT, HARNESS_AUDIT]) {
    const text = readText(path.join(SKILL_DIR, rel));
    const contents = sectionOf(text, "## Contents");
    assert.match(contents, /^- Keep/m, `${rel}: contents lacks a Keep entry`);
    assert.ok(text.split("\n").some((l) => l.startsWith("## Keep")), `${rel}: no ## Keep section`);
  }
});

test("harness-audit Keep names checks against written criteria and hidden-criterion graders", () => {
  const text = readText(path.join(SKILL_DIR, HARNESS_AUDIT));
  const keep = sectionOf(text, "## Keep");
  assert.match(keep, /written criteria/i, "Keep lacks checks against written criteria");
  assert.match(keep, /hidden-criterion/i, "Keep lacks hidden-criterion graders");
  assert.match(keep, /criteria or policy|named policy/i, "Keep lacks the named-policy rule for reviewers");
  assert.match(keep, /flag/i, "Keep does not give a reviewer with no named policy the flag action");
  assert.match(keep, /request/i, "Keep does not say the request-assembly group runs in the harness audit");
});

test("prompt-audit Keep names format-pinning examples, and Group 3 excludes them", () => {
  const text = readText(path.join(SKILL_DIR, PROMPT_AUDIT));
  const keep = sectionOf(text, "## Keep");
  assert.match(keep, /format-pinning/i, "Keep lacks format-pinning examples");
  assert.match(keep, /length alone/i, "Keep lacks the length-alone rule");
  const group3 = text.split("\n").find((l) => l.includes("examples that no longer match the output")) as string;
  assert.ok(group3, "Group 3 line missing");
  assert.match(group3, /format-pinning/i, "Group 3 does not exclude format-pinning examples");
});

test("each SKILL.md names the other skill: repo-audit body points at prompting-guides audit mode, prompting-guides section 5 points at repo-audit", () => {
  const repoAudit = readText(path.join(REPO, "skills", "repo-audit", "SKILL.md"));
  assert.ok(repoAudit.includes("prompting-guides"), "repo-audit body does not name prompting-guides");
  assert.ok(repoAudit.includes("audit mode"), "repo-audit body does not name the audit mode");
  const guides = readText(path.join(SKILL_DIR, "SKILL.md"));
  const section = sectionOf(guides, "## 5. Audit mode");
  assert.ok(section.includes("repo-audit"), "prompting-guides section 5 does not name repo-audit");
});
