// Ledger finish-stale-checkouts item 3: the own checkout is named "." even when the session cwd is spelled differently (Windows short temp path, symlink).
import assert from "node:assert/strict";
import { test } from "node:test";
import { openPathList, openPathNote, type ReviewGates } from "../reviewgates.ts";

const NOPE = { last: null, revised: true } as const;
const o = { cwd: "/a/short/project", own: "/a/real/project" };

test("openPathNote: the own checkout is named '.' when the cwd spells it differently", () => {
  const g: ReviewGates = { "/a/real/project": { ...NOPE } };
  assert.equal(openPathNote(g, o), "Checkout without a standing PASS: . (built, no review yet).");
});

test("openPathList: the own checkout is named '.' when the cwd spells it differently, a side checkout keeps its path", () => {
  const g: ReviewGates = { "/a/real/project": { ...NOPE }, "/a/side/wt": { ...NOPE } };
  assert.equal(openPathList(g, o), " (checkouts without a standing PASS: ., /a/side/wt)");
});

test("openPathList: a single own key with no hint reason is named '.'", () => {
  const g: ReviewGates = { "/a/real/project": { ...NOPE } };
  assert.equal(openPathList(g, o), " (checkouts without a standing PASS: .)");
});
