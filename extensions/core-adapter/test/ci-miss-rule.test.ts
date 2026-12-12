// The foreman instruction's CI-runs rule names the miss record line (instructions/foreman.md, docs/development.md: the rule is instruction-only).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("the CI-runs rule asks for one `CI miss record:` line per miss record the watch named", () => {
  const text = fs.readFileSync(new URL("../../../instructions/foreman.md", import.meta.url), "utf8");
  assert.ok(text.includes("`CI miss record: <head> <failed check> would select <groups>`"));
  assert.ok(text.includes("(no map)") && text.includes("`cause <cause>`") && text.includes("`foreman_test_miss`"));
  // the sentence sits in the CI-runs paragraph, after the every-failed-run sentence and before the result.md sentence
  const a = text.indexOf("Every failed run is on record");
  const b = text.indexOf("CI miss record:");
  const c = text.indexOf("A child's result.md carries the same list.");
  assert.ok(a >= 0 && a < b && b < c);
});
