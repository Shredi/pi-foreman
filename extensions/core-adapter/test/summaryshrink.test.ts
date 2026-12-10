// Fix 2 of compact-size: cleanup of the previous compaction summary (file lists, fold of time-ordered sections).
// Synthetic text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FOLD_CAPS, SUMMARY_BUDGET, shrinkPreviousSummary } from "../summaryshrink.ts";

const LISTS = "<read-files>\na.ts\nb.ts\n</read-files>\n\n<modified-files>\nc.ts\n</modified-files>";
const TAIL = "---\n\n**Turn Context (split turn):**\n\n## Original Request\nsynthetic request\n\n## Progress So Far\n- synthetic progress";

test("T4: file-list blocks removed in 2 and 3 copies, blank lines around them too", () => {
  const body = `## Goal\nG\n\n## Critical Context\n- x\n\n${LISTS}\n\n## Next Steps\n- n\n\n${LISTS}`;
  const r = shrinkPreviousSummary(body, { keepFileLists: false });
  assert.equal(r.fileListBlocksRemoved, 4);
  assert.equal(r.text, "## Goal\nG\n\n## Critical Context\n- x\n\n## Next Steps\n- n");
  const three = shrinkPreviousSummary(`${body}\n\n${LISTS}`, { keepFileLists: false });
  assert.equal(three.fileListBlocksRemoved, 6);
  assert.doesNotMatch(three.text, /<(read|modified)-files>/);
});

test("T4: lists kept with keepFileLists; under budget the rest is byte-identical", () => {
  const body = `## Goal\n  odd   spacing \n\n\n- a\n\n${LISTS}`;
  assert.equal(shrinkPreviousSummary(body, { keepFileLists: true }).text, body);
  assert.equal(shrinkPreviousSummary(body, { keepFileLists: false }).text, "## Goal\n  odd   spacing \n\n\n- a");
});

test("T4: a list block alone leaves an empty text; an unclosed tag is left alone", () => {
  assert.equal(shrinkPreviousSummary(LISTS, { keepFileLists: false }).text, "");
  assert.equal(shrinkPreviousSummary("x\n<read-files>\na", { keepFileLists: false }).text, "x\n<read-files>\na");
});

function item(i: number, pad = 60): string {
  return `- [x] item ${String(i).padStart(4, "0")} ${"w".repeat(pad)}\n  - child of ${i}\n  - second child of ${i}`;
}
function synthetic(): { text: string; never: string[] } {
  const done: string[] = [];
  for (let i = 0; i < 1200; i++) done.push(item(i));
  done.splice(5, 0, "**Group label (synthetic)**", "| a | b |\n| - | - |\n| 1 | 2 |", "```md\n## Not a heading\n- [x] inside fence\n```");
  const goal = `## Goal\n${"Goal line synthetic.\n".repeat(400)}`;
  const progress = `## Progress\n\n### Done\n${done.join("\n")}\n\n### In Progress\n${"- [ ] doing\n".repeat(300)}\n### Blocked\n- (none)`;
  const constraints = `## Constraints & Preferences\n${Array.from({ length: 500 }, (_, i) => `- rule ${i} ${"r".repeat(50)}`).join("\n")}`;
  const decisions = `## Key Decisions\n${Array.from({ length: 400 }, (_, i) => `- **Decision ${i}**: ${"d".repeat(60)}\n  - why ${i}`).join("\n")}`;
  const next = `## Next Steps\n${"1. step\n".repeat(200)}`;
  const crit = `## Critical Context\n**Repos**\n${"- repo line\n".repeat(300)}\n${TAIL}`;
  const parts = [goal, constraints, progress, decisions, next, crit];
  return { text: `${parts.join("\n\n")}\n\n${LISTS}`, never: [goal, "### In Progress\n" + "- [ ] doing\n".repeat(300), "### Blocked\n- (none)", next] };
}

function section(text: string, heading: string): string {
  const i = text.indexOf(`\n${heading}\n`);
  assert.ok(i >= 0, heading);
  const rest = text.slice(i + 1);
  const m = /\n#{2,3} (?!Not a heading)/.exec(rest.slice(heading.length));
  return m ? rest.slice(0, heading.length + m.index) : rest;
}

test("T5: fold on a synthetic ~300k summary with the real shape", () => {
  const { text, never } = synthetic();
  assert.ok(text.length > 100_000, String(text.length));
  const r = shrinkPreviousSummary(text, { keepFileLists: false });
  assert.equal(r.fileListBlocksRemoved, 2);
  for (const [heading, cap] of Object.entries(FOLD_CAPS)) {
    const sec = section(r.text, heading);
    assert.ok(sec.length <= cap, `${heading} ${sec.length}`);
    assert.ok(r.folded[heading] > 0, heading);
  }
  const done = section(r.text, "### Done");
  assert.match(done, /^### Done\n- \[x\] \(pi-foreman\) \d+ older entries folded to keep the summary small; the ledger and git history hold the work\.\n- \[x\] item /);
  // oldest first: the newest item survives, the oldest is gone; no orphaned indented line right after the fold line
  assert.ok(done.includes("item 1199"));
  assert.ok(!done.includes("item 0000"));
  assert.ok(done.split("\n")[2].startsWith("- [x] item"));
  const dec = section(r.text, "## Key Decisions");
  assert.match(dec, /^## Key Decisions\n- \(pi-foreman\) \d+ older entries folded to keep the summary small\.\n- \*\*Decision /);
  assert.ok(dec.includes("Decision 399") && dec.includes("why 399"));
  assert.ok(!dec.includes("Decision 0:"));
  for (const keep of never) assert.ok(r.text.includes(keep), keep.slice(0, 30));
  // split-turn tail verbatim, and a `## ` line in a fence was no heading
  assert.ok(r.text.includes(TAIL));
  assert.ok(r.text.length < text.length / 2);
  assert.equal(r.overBudget, r.text.length > SUMMARY_BUDGET);
  assert.equal(r.overBudget, true, "the never-folded sections alone exceed the budget");
});

test("T5: fence with a heading inside, table run and group label are kept whole when they are the newest blocks", () => {
  const filler = Array.from({ length: 300 }, (_, i) => `- [x] old ${i} ${"o".repeat(60)}`).join("\n");
  const newest = "**Label**\n| a | b |\n| - | - |\n| 1 | 2 |\n```\n## fenced\n```\n  indented tail";
  const text = `## Goal\n${"g".repeat(30_000)}\n\n### Done\n${filler}\n${newest}\n\n## Next Steps\n- n`;
  const r = shrinkPreviousSummary(text, { keepFileLists: true });
  assert.ok(r.text.includes(`${newest}\n\n## Next Steps\n- n`));
  assert.ok(!r.text.includes("old 0 "));
});

test("T5: an existing fold line is merged; a single block above the cap stays alone and is traced", () => {
  const fold = "- [x] (pi-foreman) 7 older entries folded to keep the summary small; the ledger and git history hold the work.";
  const items = Array.from({ length: 300 }, (_, i) => `- [x] i${i} ${"x".repeat(60)}`).join("\n");
  const text = `## Goal\n${"g".repeat(30_000)}\n\n### Done\n${fold}\n${items}\n\n## Next Steps\n- n`;
  const r = shrinkPreviousSummary(text, { keepFileLists: true });
  const done = section(r.text, "### Done");
  assert.equal(done.match(/older entries folded/g)?.length, 1);
  const n = Number(/\) (\d+) older/.exec(done)?.[1]);
  assert.equal(n, 7 + r.folded["### Done"]);
  const big = `## Goal\n${"g".repeat(31_000)}\n\n## Key Decisions\n- ${"z".repeat(9_000)}\n\n## Next Steps\n- n`;
  const r2 = shrinkPreviousSummary(big, { keepFileLists: true });
  assert.equal(r2.text, big, "one block only: nothing to fold");
  assert.ok(big.length > SUMMARY_BUDGET, "the case reaches the one-block path above the budget");
  assert.equal(r2.overBudget, true);
  const huge = `## Goal\n${"g".repeat(41_000)}\n\n## Key Decisions\n- a\n- ${"z".repeat(9_000)}`;
  const r3 = shrinkPreviousSummary(huge, { keepFileLists: true });
  assert.match(r3.text, /## Key Decisions\n- \(pi-foreman\) 1 older entries folded[^\n]*\n- z{9000}$/);
  assert.equal(r3.overBudget, true);
});

test("T5: split-turn tail inside Critical Context is kept; sections after the tail are not parsed", () => {
  const text = `## Goal\n${"g".repeat(41_000)}\n\n## Critical Context\n- x\n${TAIL}`;
  const r = shrinkPreviousSummary(text, { keepFileLists: true });
  assert.equal(r.text, text);
  assert.equal(r.overBudget, true);
});

test("T5: a Done section of 50,000 short blocks folds in linear time", () => {
  const items = Array.from({ length: 50_000 }, (_, i) => `- [x] ${i}`).join("\n");
  const text = `## Goal\n${"g".repeat(30_000)}\n\n### Done\n${items}\n\n## Next Steps\n- n`;
  const t0 = Date.now();
  const r = shrinkPreviousSummary(text, { keepFileLists: true });
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
  assert.ok(section(r.text, "### Done").length <= FOLD_CAPS["### Done"]);
  assert.ok(r.folded["### Done"] > 40_000);
});
