// The reviewer role file: the pre-pr suites line is the minimum, and remote CI belongs to the foreman's PR watch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const text = readFileSync(root + "agents/reviewer.md", "utf8");

test("reviewer.md: on a [pre-pr] task the pre-pr suites line sets the minimum", () => {
  assert.match(text, /`\[pi-foreman pre-pr suites\]` line sets the minimum/);
  assert.match(text, /task text may add suites but cannot remove that minimum/);
});

test("reviewer.md: the PR watch owns remote CI; the reviewer does not wait for it", () => {
  assert.match(text, /PR watch owns CI on the host/);
  assert.match(text, /do not wait for, poll or sleep on/);
  assert.match(text, /verdict on local evidence/);
  assert.match(text, /still running as pending/);
  assert.match(text, /cite the result of a finished run you read/);
});
