// review-prep: the foreman and reviewer texts that make a plan prove OS-dependent facts on a real system before the first pre-pr review.
// Pins the new bullet (Review and revision rounds), the two additions to the plan-review bullet (planReview=on), and the reviewer's first-review clause.
// The default settings are the ones foreman-text-variants.test.ts uses.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyVariants } from "../ledgercall.ts";

const root = path.join(import.meta.dirname, "..", "..", "..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8").replace(/\r\n/g, "\n");

const DEFAULTS: Record<string, string> = {
  ledgerHelper: "tool", reviewPerRevision: "on", trivialPath: "builder", ladder: "on", sizing: "on", multiSession: "on",
  "tools.pr": "on", "retro.report": "on", factRulings: "on", launchBriefs: "on", research: "on", orientationRoots: "on", reviewMarks: "on", show: "on",
  protect: "on", ownerScript: "on", ownerReadable: "on", proactive: "on", planReview: "on", reviewPanel: "off",
};

const BULLET_START = "- An OS-dependent change (paths, file locks, process groups, shell quoting) proves those facts on the real system before its first `pre-pr` review";
const PLAN_REVIEW_START = "  - Plan review (`ceremony.planReview`)";

test("the default render carries the real-system bullet once, under Review and revision rounds, after the factRulings bullets, at most 340 characters", () => {
  const out = applyVariants(read("instructions/foreman.md"), DEFAULTS).split("\n");
  const hits = out.filter((l) => l.startsWith(BULLET_START));
  assert.equal(hits.length, 1, "one bullet");
  const bullet = hits[0];
  assert.ok(bullet.length <= 340, `${bullet.length} characters`);
  assert.match(bullet, /one you can drive, or one the parent names/);
  assert.match(bullet, /else one CI run on all OS jobs/);
  assert.match(bullet, /commit the output as a test fixture without host names/);
  const section = out.indexOf("### Review and revision rounds");
  const next = out.indexOf("### Approvals");
  const at = out.indexOf(bullet);
  const factRulings = out.findIndex((l) => l.startsWith("- After a builder, a `reviewer` checks the work. If the reviewer records FAIL") && l.includes("A review task carries no rulings"));
  assert.ok(section >= 0 && at > section && at < next, "inside the section");
  assert.ok(factRulings > section && at > factRulings, "after the factRulings bullet");
});

test("the bullet is untagged: it renders with factRulings off too", () => {
  const out = applyVariants(read("instructions/foreman.md"), { ...DEFAULTS, factRulings: "off" }).split("\n");
  assert.equal(out.filter((l) => l.startsWith(BULLET_START)).length, 1);
});

test("the plan-review bullet names the Summary, unnamed-caller and platform checks of the claim check", () => {
  const out = applyVariants(read("instructions/foreman.md"), DEFAULTS).split("\n");
  const line = out.find((l) => l.startsWith(PLAN_REVIEW_START));
  assert.ok(line, "the plan-review bullet renders with planReview on");
  assert.match(line, /it reports the wrong, unverified and unread code claims, Summary contradictions, unnamed callers, unprobed OS premises, failure gaps; always leftovers of a FAIL\./);
  assert.match(line, /parts of the plan and the ledger agree; an OS change needs a real-system proof step\)/);
});

test("the plan-review bullet without planReview renders no claim-check text", () => {
  const out = applyVariants(read("instructions/foreman.md"), { ...DEFAULTS, planReview: "off" });
  assert.ok(!out.includes("unprobed OS premises"));
  assert.ok(!out.includes("a real-system proof step"));
});

test("the reviewer's first-review list carries the real-system step before the first pre-pr review", () => {
  const text = read("instructions/reviewer.md");
  assert.match(text, /a test for every named condition; for a change whose behaviour depends on the operating system, a step that settles it on the real system \(a host probe or one CI run on all OS jobs\) before the first pre-pr review; parts of the plan that agree with each other and with the ledger\./);
});
