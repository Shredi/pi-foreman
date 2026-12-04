// A7/A8: the builder checks its own change before it reports done (a fast check), and it writes a test per named condition that fails
// before the change. The foreman numbers the named conditions as parts of the brief. The phrases are short and stable; the wording may change around them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p: string) => readFileSync(root + p, "utf8");

test("A7: the builder runs a fast check of its own change (typecheck, lint, changed modules) before it reports done", () => {
  const text = read("agents/builder.md");
  assert.match(text, /run a fast check of your own change/);
  assert.match(text, /the repo's typecheck, its lint and the tests of the modules you changed/);
  assert.match(text, /a full suite is never part of it/);
  assert.match(text, /the fast-check commands among them/);
});

test("A8: the builder writes a failing-first test per named condition and names it in the part note", () => {
  const text = read("agents/builder.md");
  assert.match(text, /write a test that fails before your change and passes after it/);
  assert.match(text, /run it once before the fix/);
  assert.match(text, /each part's note names the test that covers it: file and test name/);
});

test("A8: the foreman numbers the named conditions of a builder brief as parts", () => {
  assert.match(read("instructions/foreman.md"), /number every named condition of the task as a part \(`parts`\), so the builder names a failing-first test for each/);
});

test("A8: the part-report section of the ladder says the builder names the failing-first test of each part", () => {
  assert.match(read("docs/ladder.md"), /names the failing-first test of each part in that part's note/);
});

test("A7: with a parts line the fast-check result goes into each part note", () => {
  assert.match(read("agents/builder.md"), /the note also carries the fast-check result \(for example `tsc ok, lint ok, 12 pass`\)/);
});
