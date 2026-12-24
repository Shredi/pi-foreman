import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";

const gates = fs.readFileSync(new URL("../../../docs/gates.md", import.meta.url), "utf8");
const permissions = fs.readFileSync(new URL("../../../docs/permissions.md", import.meta.url), "utf8");
const tools = fs.readFileSync(new URL("../../../docs/tools.md", import.meta.url), "utf8");

test("the gate register names the child outside-write exception on an owner verdict", () => {
  const row = gates.split(/\r?\n/).find((line) => line.startsWith("| `judge:owner`")) ?? "";
  assert.match(row, /`outside-write`.*`danger-write-outside`.*`danger-unknown-write-target`/);
  assert.match(row, /without asking or counting toward the repeat stop/);
});

test("stop-own documents ownership and the same redirect boundary as other built-in allows", () => {
  const row = gates.split(/\r?\n/).find((line) => line.startsWith("| `default-skip` (own test runs)")) ?? "";
  assert.match(row, /`redirectOk`.*`handoffRedirect`/);
  const stop = tools.split(/\r?\n/).find((line) => line.startsWith("**Stop your own test runs.**")) ?? "";
  assert.match(stop, /`foreman test-run --stop-own`.*`FOREMAN_TEST_OWNER`.*exits 2/);
  assert.match(stop, /null device.*scratch.*temp.*handoff.*`\.workflow`/);
  assert.match(stop, /ordinary worktree file.*outside.*harness state.*end the fast allow/);
  assert.match(permissions, /\| `default-skip` \|[^\r\n]*`foreman test-run --stop-own`/);
});

test("copy sources for a helper include kept sibling outputs and only the two named parity data roots", () => {
  const copy = tools.split(/\r?\n/).find((line) => line.startsWith("**Copy sources.**")) ?? "";
  assert.match(copy, /`\$FOREMAN_OUT`.*same parent session/);
  assert.match(copy, /`state\/parity\/corpus`.*`state\/parity\/blobs`.*`mask\.key`/);
  assert.match(copy, /not.*`foreman_move`|`foreman_move`.*not/);
});
