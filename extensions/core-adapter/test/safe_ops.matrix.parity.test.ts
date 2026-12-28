// Live parity of the decision of `worktree_remove` over the combined states of a worktree and the flags of the request (_safeops-matrix.ts): stdout, exit code, files,
// the ordered git calls and the tree at each. The rows are a covering array: each value and each pair of values occurs.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { sameOp } from "./_safeops.ts";
import { ALL_PAIRS, MATRIX, coveringRows, matrixCase, lateRows, pairsOf, rowName, type Row } from "./_safeops-matrix.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const rows = coveringRows(3);
const clean = Object.fromEntries(Object.entries(MATRIX).map(([k, values]) => [k, values[0]])) as Row;
// Most rows of the array are refused early. Include some with nothing in the way of the later checks.
const late = [
  ...lateRows(75511, 10), { ...clean, base: "unknown" }, { ...clean, merged: "ahead" },
  { ...clean, merged: "ahead", verified: "stale" },
] satisfies Row[];

test("the rows hold every pair of values", () => {
  const seen = new Set(rows.flatMap(pairsOf));
  assert.deepEqual(ALL_PAIRS.filter((p) => !seen.has(p)), []);
});

// Windows needs a privilege (or Developer Mode) for the matrix's relative file symlink. A drive-letter junction would be removed after Git, not kept.
let links = true;
if (process.platform === "win32") {
  const top = mkTestTmp("pf-matrix-links-");
  try {
    fs.symlinkSync("missing", path.join(top, "probe"), "file");
  } catch (e) {
    if (!["EPERM", "EACCES", "ENOTSUP"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    links = false;
  } finally {
    rmTestTmp(top);
  }
}
const needsLinks = (r: Row) => r.notesLink !== "none" || r.leftovers === "link";

const linkFreeOutcomes = new Set<string>();
[...rows, ...late].forEach((row, i) => {
  test(`worktree_remove, row ${i + 1}: ${rowName(row)}`, { timeout: 120_000, skip: !links && row.leftovers === "link" }, async (t) => {
    const run = await sameOp(t, matrixCase(row));
    if (run && !needsLinks(row)) linkFreeOutcomes.add(run.answer.ok ? "removed" : (run.answer.precondition ?? run.answer.error));
  });
});

test("matrix reaches the over-cap archive report and clears empty leftovers", async (t) => {
  const run = await sameOp(t, matrixCase({ ...clean, settings: "valid", disposableNotes: "over cap", leftovers: "empty folders" }));
  if (!run) return;
  assert.equal(run.answer.ok, true);
  assert.deepEqual(run.answer.workflowArchive.leftOutDisposable, [".workflow/node_modules/cache"]);
  assert.ok(run.calls.some((c) => c.argv[7] === "remove" && c.tree.some(([p]) => p === "wt/.pi/settings.json")));
  assert.ok(!run.end.some(([p]) => p === "wt"));
});

test("matrix keeps near-miss settings", async (t) => {
  const run = await sameOp(t, matrixCase({ ...clean, settings: "near miss" }));
  if (run) assert.equal(run.answer.precondition, "ignored_files");
});

test("matrix reports a file left after Git", async (t) => {
  const run = await sameOp(t, matrixCase({ ...clean, leftovers: "file" }));
  if (!run) return;
  assert.equal(run.answer.error, "worktree_remains");
  assert.ok(run.end.some(([p]) => p === "wt/left/keep"));
  linkFreeOutcomes.add(run.answer.error);
});

test("matrix distinguishes plain notes links from disposable links", async (t) => {
  const plain = await sameOp(t, matrixCase({ ...clean, notesLink: "plain" }));
  if (!plain) return;
  assert.equal(plain.answer.precondition, "worktree_dirty");
  const disposable = await sameOp(t, matrixCase({ ...clean, notesLink: "below disposable" }));
  assert.equal(disposable?.answer.ok, true);
  assert.deepEqual(disposable.answer.workflowArchive.leftOutDisposable, [".workflow/node_modules/note-link"]);
});

test("matrix keeps a leftover file symlink even with a disposable notes link", { skip: !links }, async (t) => {
  const run = await sameOp(t, matrixCase({ ...clean, notesLink: "below disposable", leftovers: "link" }));
  if (!run) return;
  assert.equal(run.answer.error, "worktree_remains");
  assert.ok(run.end.some(([p, kind]) => p === "wt/left/link" && kind === "link"));
});

test("the rows without links reach every decision of the check", (t) => {
  if (linkFreeOutcomes.size === 0) return t.skip("no Python");
  const decisions = ["base_branch_unknown", "default_branch", "ignored_files", "not_merged", "removed", "stash_references_branch", "verified_merged_stale", "worktree_dirty", "worktree_locked", "worktree_remains"];
  assert.deepEqual(decisions.filter((d) => !linkFreeOutcomes.has(d)), [], [...linkFreeOutcomes].join(" "));
});
