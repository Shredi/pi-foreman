// highStakesLedgerBlock through applyLedgerItems: the items field, else every open item, a +N line past the cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyLedgerItems, reviewLedgerBlock } from "../ledgerblock.ts";
import { combineLedgerText } from "../ledgerpath.ts";

test("ledgerblock: a high-stakes launch lists the items of its items field, not those its task text cites", () => {
  const ledger = "# L\n\n- [ ] 1. one\n- [ ] 2. two\n- [ ] 3. three\n- [ ] 4. four\n- [ ] 5. five\n- [ ] V. verify\n";
  const hs = { agent: "reviewer", task: "[high-stakes] review items 1-5" };
  applyLedgerItems(hs, ledger, new Set(), null, [], null, undefined, new Map([[hs, "high-stakes" as const]]), undefined, () => [1, 3, 5]);
  const lines = hs.task.split("\n").filter((l) => l.startsWith("- [ ]"));
  assert.deepEqual(lines, ["- [ ] 1. one", "- [ ] 3. three", "- [ ] 5. five"]);
  assert.doesNotMatch(hs.task, /more items on the ledger/);
});

test("ledgerblock: a high-stakes launch with no items field lists both open and closed items; past 12 prioritizes open first and counts the rest", () => {
  const few = "# L\n\n- [ ] 1. one\n- [x] 2. two\n- [ ] 3. three\n";
  const a = { agent: "reviewer", task: "[high-stakes] review" };
  applyLedgerItems(a, few, new Set(), null, [], null, undefined, new Map([[a, "high-stakes" as const]]), undefined, () => []);
  assert.deepEqual(a.task.split("\n").filter((l) => l.startsWith("- [")), ["- [ ] 1. one", "- [x] 2. two", "- [ ] 3. three"]);
  const many = `# L\n\n${Array.from({ length: 10 }, (_, i) => `- [x] ${i + 1}. done ${i + 1}`).join("\n")}\n${Array.from({ length: 4 }, (_, i) => `- [ ] ${i + 11}. open ${i + 11}`).join("\n")}\n`;
  const b = { agent: "reviewer", task: "[high-stakes] review" };
  applyLedgerItems(b, many, new Set(), null, [], null, undefined, new Map([[b, "high-stakes" as const]]), undefined, () => []);
  const bLines = b.task.split("\n").filter((l) => l.startsWith("- ["));
  assert.equal(bLines.length, 12);
  assert.deepEqual(bLines.slice(0, 4), ["- [ ] 11. open 11", "- [ ] 12. open 12", "- [ ] 13. open 13", "- [ ] 14. open 14"]);
  assert.match(b.task, /\(\+2 more items on the ledger, not shown\)\n\[end of ledger items\]/);
});

test("ledgerblock: combineLedgerText feeds reviewLedgerBlock with closed items from .done.md even when live has an unclosed fence", () => {
  const live = "# L\n- [ ] 1. open\n```\nunclosed\n";
  const done = "- [x] 2. done\n";
  const combined = combineLedgerText(live, done);
  const block = reviewLedgerBlock(combined, "review items 1 and 2", "/w/.workflow/LEDGER-t.md", [1]);
  assert.match(block, /- \[ \] 1\. open/);
  assert.match(block, /- \[x\] 2\. done/);
});
