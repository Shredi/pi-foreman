// Note-sorting rule (instructions/foreman.md, docs/retro.md): both retro.report=on and retro.report=off renders carry the four note-sorting clauses;
// the on render also carries the reporting-obligation phrase, and the off render has no whole-word `foreman_report`.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyVariants } from "../ledgercall.ts";

const root = path.join(import.meta.dirname, "..", "..", "..");
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p), "utf8").replace(/\r\n/g, "\n");

const DEFAULTS: Record<string, string> = {
  ledgerHelper: "tool", reviewPerRevision: "on", trivialPath: "builder", ladder: "on", sizing: "on", multiSession: "on",
  "tools.pr": "on", "retro.report": "on", factRulings: "on", launchBriefs: "on", research: "on", orientationRoots: "on", reviewMarks: "on", show: "on",
  protect: "on", ownerScript: "on", ownerReadable: "on", proactive: "on", planReview: "on", reviewPanel: "off",
};

const REPORTING_OBLIGATION = "a harness fault or its workaround also gets the report";

function assertFourClauses(rendered: string): void {
  assert.ok(rendered.includes("Sort a private note or memory before you save it:"), "sort-before-saving clause");
  assert.match(rendered, /harness fault or its workaround[^\n.]*may stay until the fix/, "fault-or-workaround-note-may-stay-until-the-fix clause");
  assert.ok(rendered.includes("knowledge any installation needs goes into the repository (a skill or a doc) through a round"), "repository-through-a-round clause");
  assert.ok(rendered.includes("only facts about this user or site stay private"), "only-user-or-site-facts-private clause");
}

test("retro.report=on renders all four note-sorting clauses and the reporting-obligation phrase", () => {
  const on = applyVariants(read("instructions", "foreman.md"), { ...DEFAULTS, "retro.report": "on" });
  assertFourClauses(on);
  assert.ok(on.includes("(the note may stay until the fix)"));
  assert.ok(on.includes(REPORTING_OBLIGATION));
  assert.match(on, /\bforeman_report\b/);
});

test("retro.report=off renders all four note-sorting clauses without the reporting obligation or whole-word foreman_report", () => {
  const off = applyVariants(read("instructions", "foreman.md"), { ...DEFAULTS, "retro.report": "off" });
  assertFourClauses(off);
  assert.ok(off.includes("a note on a harness fault or its workaround may stay until the fix"));
  assert.ok(!off.includes(REPORTING_OBLIGATION));
  assert.doesNotMatch(off, /\bforeman_report\b/);
  assert.ok(off.includes("foreman_reports"), "foreman_reports elsewhere stays unaffected");
});

test("docs/retro.md Reporting at the source carries the note-sorting sentence and keeps its heading", () => {
  const doc = read("docs", "retro.md");
  const start = doc.indexOf("\n## Reporting at the source\n");
  assert.ok(start > 0, "heading unchanged");
  const end = doc.indexOf("\n### The report store\n", start);
  assert.ok(end > start);
  const section = doc.slice(start, end);
  assert.match(section, /Before saving a private note or memory/);
  assert.ok(section.includes("the note may stay until the fix"));
  assert.ok(section.includes("knowledge any installation needs goes into the repository through a round"));
  assert.ok(section.includes("only facts about this user or site stay private"));
});
