// Live parity of the decision of `worktree_remove` over the combined states of a worktree and the flags of the request (_safeops-matrix.ts): stdout, exit code, files,
// the ordered git calls and the tree at each. The rows are a covering array: each value and each pair of values occurs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sameOp } from "./_safeops.ts";
import { ALL_PAIRS, coveringRows, matrixCase, lateRows, pairsOf, rowName } from "./_safeops-matrix.ts";

const rows = coveringRows(3);
// most rows of the array are refused early, so some more pass the checks of the lock and the files; the rows of this seed reach every later decision but the unknown base
const late = lateRows(75511, 10);
late.push({ ...late[0]!, base: "unknown", stash: "none" });

test("the rows hold every pair of values", () => {
  const seen = new Set(rows.flatMap(pairsOf));
  assert.deepEqual(ALL_PAIRS.filter((p) => !seen.has(p)), []);
});

const outcomes = new Set<string>();
[...rows, ...late].forEach((row, i) => {
  test(`worktree_remove, row ${i + 1}: ${rowName(row)}`, { timeout: 120_000 }, async (t) => {
    const run = await sameOp(t, matrixCase(row));
    if (run) outcomes.add(run.answer.ok ? "removed" : (run.answer.precondition ?? run.answer.error));
  });
});

test("the rows reach every decision of the check", (t) => {
  if (outcomes.size === 0) return t.skip("no Python");
  const decisions = ["base_branch_unknown", "default_branch", "ignored_files", "not_merged", "removed", "stash_references_branch", "verified_merged_stale", "worktree_dirty", "worktree_locked"];
  assert.deepEqual(decisions.filter((d) => !outcomes.has(d)), [], [...outcomes].join(" "));
});
