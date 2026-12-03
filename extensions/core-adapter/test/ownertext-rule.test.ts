// The one plain-language rule for owner text: OWNER_TEXT_POINTS is the single source; the foreman prompt carries it verbatim,
// the plan-review facts line points at it, and both hints name owner text.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyVariants } from "../ledgercall.ts";
import { OWNER_TEXT_POINTS, ownerFactsLines, questionHint } from "../ownertext.ts";

const root = path.join(import.meta.dirname, "..", "..", "..");
const rules = fs.readFileSync(path.join(root, "instructions", "foreman.md"), "utf8").replace(/\r\n/g, "\n");
const defaults = { ladder: "on", ownerScript: "on", ownerReadable: "on", reviewMarks: "on", show: "on", protect: "on", proactive: "on" };

test("the rendered foreman prompt carries OWNER_TEXT_POINTS verbatim once, only with ownerReadable on", () => {
  const on = applyVariants(rules, defaults);
  assert.equal(on.split(OWNER_TEXT_POINTS).length - 1, 1);
  assert.match(on, /Text between sessions \(briefs, rulings, results, reports, handoff notes, ledger, commit messages\) stays dense/);
  assert.ok(!applyVariants(rules, { ...defaults, ownerReadable: "off" }).includes(OWNER_TEXT_POINTS));
});

test("the foreman prompt asks for the answer first, then the reasons by importance, outside OWNER_TEXT_POINTS", () => {
  const want = "In a reply or report to the owner, give the answer or result first, then the reasons, ordered by importance, not by time; steps that must happen in order stay in order.";
  const on = applyVariants(rules, defaults);
  assert.equal(on.split(want).length - 1, 1);
  assert.ok(!OWNER_TEXT_POINTS.includes("answer or result first"), "the shared constant also judges fixed-order texts (reviewer openings, plan steps)");
  assert.ok(on.indexOf(OWNER_TEXT_POINTS) < on.indexOf(want));
  assert.ok(!applyVariants(rules, { ...defaults, ownerReadable: "off" }).includes(want));
});

test("the facts line carries the points, also for a plan that cannot be read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-rule-"));
  try {
    fs.writeFileSync(path.join(dir, "a.md"), "# P\n\n## For the owner\nWe ship it.\n");
    const lines = ownerFactsLines(["a.md", "missing.md"], dir);
    for (const l of lines) assert.ok(l.endsWith(`; judge it as owner text: ${OWNER_TEXT_POINTS}`), l);
    assert.match(lines[0], /^Summary section \(a\.md\): present/);
    assert.match(lines[1], /plan not readable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the question hint names owner text and keeps its pinned words", () => {
  const q = questionHint({ questions: [{ question: "Change `index.ts`?" }] }, "") ?? "";
  assert.match(q, /owner text.*plain|plain.*owner text/s);
  assert.match(q, /jargon/);
});
