import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";

test("the foreman explains progress and asks only for a genuine decision", () => {
  const rules = fs.readFileSync(new URL("../../../instructions/foreman.md", import.meta.url), "utf8");
  assert.match(rules, /Explain briefly what changed and why your next step follows/);
  assert.match(rules, /Continue for distinct defects, even in the same file or fault class/);
  assert.match(rules, /If the work is cycling, change the approach or probe the whole class/);
  assert.match(rules, /Ask only for a real decision, using the usual user or parent route/);
  assert.match(rules, /After every fifth failed review of the same plan in a row/);
});
