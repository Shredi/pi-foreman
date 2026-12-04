// "Where this belongs" (D280): the plan form requires the section at [plan-review] (md and html); the skeleton, the session template, the foreman rule and the
// reviewer text carry it; the builder text carries the part report closeout.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { planFormIssues, PLAN_REQUIRED_HEADINGS } from "../ownertext.ts";
import { world } from "./_r46world.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string): string => fs.readFileSync(path.join(root, p), "utf8");
const BODY = "# W\n\n## Summary\n\n**Goal:** ship.\n\n## Work\nx\n";

test("the required heading list names the section; planFormIssues names it when absent and accepts it when present", () => {
  assert.deepEqual(PLAN_REQUIRED_HEADINGS, ["Where this belongs"]);
  assert.ok(planFormIssues(BODY, { requiredHeadings: PLAN_REQUIRED_HEADINGS }).some((i) => /Where this belongs/.test(i)));
  assert.deepEqual(planFormIssues(`${BODY}\n## Where this belongs\nThe harness.\n`, { requiredHeadings: PLAN_REQUIRED_HEADINGS }), []);
});

test("a [plan-review] launch is refused without the section and accepted with it (md)", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  fs.writeFileSync(w.planFile, BODY);
  assert.match((await a.reviewLaunch()).blocked ?? "", /Where this belongs/);
  fs.writeFileSync(w.planFile, `${BODY}\n## Where this belongs\nThe harness.\n`);
  assert.equal((await a.reviewLaunch()).blocked, null);
});

test("the plan skeleton, the session template, the foreman rule and the reviewer texts carry the section", () => {
  assert.match(read("instructions/plan-skeleton.html"), /<h2>Where this belongs<\/h2>/);
  assert.match(read("scripts/foreman_session.py"), /## Where this belongs/);
  assert.match(read("instructions/foreman.md"), /Where this belongs/);
  // The plan-review paragraph lives once, in instructions/reviewer.md (it reaches every review role); the role file carries none of it.
  const s = read("instructions/reviewer.md");
  assert.match(s, /Where this belongs/);
  assert.match(s, /DECISION:/);
  assert.doesNotMatch(read("agents/reviewer.md"), /Where this belongs/);
});

test("the builder text asks for work_report; the foreman text names the parts launch field", () => {
  assert.match(read("agents/builder.md"), /work_report/);
  assert.match(read("instructions/foreman.md"), /parts/);
});
