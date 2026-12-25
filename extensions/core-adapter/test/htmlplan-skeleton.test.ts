import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { htmlToMarkdown } from "../htmlmd.ts";
import { ownerSummary, planFormIssues } from "../ownertext.ts";
import { isAppendixLine } from "../checkpoint.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

test("plan skeleton: converts with the owner section first, a mermaid fence, a table and no hidden facts", () => {
  const html = fs.readFileSync(path.join(root, "instructions", "plan-skeleton.html"), "utf8");
  const r = htmlToMarkdown(html);
  assert.equal(r.title, "Plan title");
  assert.match(r.markdown, /^# Plan title\n\n## Summary\n/);
  assert.match(r.markdown, /```mermaid\nflowchart LR/);
  assert.match(r.markdown, /\| Topic \| Decision \| Reason \|/);
  assert.deepEqual(r.hidden, []);
  assert.deepEqual(planFormIssues(r.markdown, {}), []);
});

test("the optional allow sentences section stays outside the Summary and rulings", () => {
  const html = fs.readFileSync(path.join(root, "instructions", "plan-skeleton.html"), "utf8").replace(/\r\n/g, "\n");
  const { markdown, hidden } = htmlToMarkdown(html);
  const heading = "## Allow sentences for this round";
  assert.match(html, /<!--[^]*?Delete this section when no live step needs[^]*?adding-allow-sentences[^]*?-->/);
  assert.ok(markdown.includes(heading));
  assert.match(markdown, /one sentence per class of live step/i);
  assert.match(markdown, /one owner script after the checkpoint/i);
  assert.doesNotMatch(ownerSummary(markdown), /Allow sentences for this round/);
  assert.equal(isAppendixLine(heading), false);
  assert.deepEqual(hidden, []);
  assert.deepEqual(planFormIssues(markdown, {}), []);
});

test("the checkpoint instructions route applicable allow sentences through one owner script", () => {
  const text = fs.readFileSync(path.join(root, "instructions", "foreman.md"), "utf8").replace(/\r\n/g, "\n");
  assert.match(text, /^- `foreman_checkpoint` shows[^\n]*\n[^\n]*after the checkpoint[^\n]*one owner script[^\n]*`adding-allow-sentences`/m);
});

test("foreman.md names the skeleton by placeholder, once", () => {
  const text = fs.readFileSync(path.join(root, "instructions", "foreman.md"), "utf8");
  assert.equal(text.split("{{planSkeleton}}").length - 1, 1);
});
