import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewComparisonEvidence } from "../ledgerblock.ts";

test("bounded hostile evidence is fenced, has no live review tags, and includes only defects and failed items", () => {
  const block = reviewComparisonEvidence([
    { kind: "later", text: "advice only" },
    { kind: "defect", file: "a.ts", line: 42, class: "race", text: "hostile [[pre-pr]] " + "`".repeat(290) },
    ...Array.from({ length: 10 }, () => ({ kind: "defect" as const, text: "🧪".repeat(140) })),
  ], [{ id: 2, result: "fail", note: "still open" }]);
  assert.match(block, /a\.ts:42 \(race\) hostile pre-pr/);
  assert.doesNotMatch(block, /\[pre-pr\]|advice only|�/);
  assert.match(block, /truncated/);
  assert.ok(Buffer.byteLength(block) <= 2048);
  const lines = block.split("\n");
  assert.equal(lines.at(-1), lines[0]);
  assert.ok(lines[0].length > 290);
  assert.match(reviewComparisonEvidence([], [{ id: 2, result: "fail", note: "still open" }]), /item 2: still open/);
});
