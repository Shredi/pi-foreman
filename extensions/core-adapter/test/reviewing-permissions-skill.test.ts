import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { readVisibility } from "../skillvisibility.ts";
import { readSource } from "./_permission-review-source.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const repo = path.resolve(import.meta.dirname, "../../..");
const read = (file: string) => readSource(path.join(repo, file));
const skillDir = "skills/reviewing-permissions";
const script = "scripts/permission-counts.mjs";

test("Pi loads the packaged permission review skill as a searchable, runnable workflow", (t) => {
  const tmp = mkTestTmp("pf-review-skill-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const manifest = JSON.parse(read("package.json"));
  const skillPaths = manifest.pi.skills.map((p: string) => path.join(repo, p)).filter((p: string) => p === path.join(repo, "skills"));
  const loaded = loadSkills({ cwd: tmp, agentDir: tmp, skillPaths, includeDefaults: false });
  assert.deepEqual(loaded.diagnostics, []);
  const skill = loaded.skills.find((s) => s.name === "reviewing-permissions");
  assert.ok(skill);
  assert.equal(skill.disableModelInvocation, false);
  assert.match(skill.description, /'review permissions'.*'permission review'.*Not for/);
  assert.equal(readVisibility(skill.filePath), "search");
  const body = read(`${skillDir}/SKILL.md`);
  assert.ok(body.split("\n").length < 200);
  for (const phrase of [script, "fine as it is", "needs a sentence", "needs a harness fix", "adding-allow-sentences", "row id", "data", "unknown", "not joined"]) assert.ok(body.includes(phrase), phrase);
  assert.ok(fs.existsSync(path.join(repo, skillDir, script)));
});

test("the steward pass reviews permissions after the retro counters and adds the table to the report", () => {
  const instruction = read("instructions/steward.md");
  assert.match(instruction, /^2\..*`retro`.*\n3\. .*`reviewing-permissions`.*table.*report.*\n4\. Launch/m);
});

test("the decision log docs and steward inventory name the permission review and its script", () => {
  const permissions = read("docs/permissions.md").split("## Decision log")[1]?.split("## Config keys")[0] ?? "";
  for (const field of ["`answer`", "`parent-deny`", "`judge-limit-total`", script]) assert.ok(permissions.includes(field), field);
  for (const doc of ["docs/roles.md", "docs/retro.md", "docs/features.md"]) assert.match(read(doc), /reviewing-permissions/, doc);
});
