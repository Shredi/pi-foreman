import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { judgeReadScope, readPaths } from "../judgereads.ts";

test("escaped directory listings retain their own ceiling and charge smaller remainders", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-listing-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "listing"));
  // NEL is valid in Windows filenames and expands from one character to four in listings.
  const names = Array.from({ length: 200 }, (_, i) => `${String(i).padStart(3, "0")}${"\u0085".repeat(120)}`);
  assert.ok(names.reduce((n, name) => n + name.length + 1, 0) < 65536);
  assert.ok(names.reduce((n, name) => n + name.replace(/\u0085/g, "\\x85").length + 1, 0) > 65536);
  for (const name of names) fs.writeFileSync(path.join(root, "listing", name), "");
  const scope = judgeReadScope({ cwd: root, worktree: root, agentDir: path.join(root, "agent"), config: {} })!;
  for (const [initial, expected] of [[524288, 65536], [1000, 1000]] as const) {
    const budget = { left: initial };
    const got = readPaths(["listing/"], scope, budget);
    assert.equal(got.records[0].outcome, "dir");
    assert.equal(got.blocks[0].body.length, expected);
    assert.ok(got.blocks[0].body.endsWith("\n[cut]"));
    assert.ok(got.blocks[0].body.includes("\\x85"));
    assert.equal(budget.left, initial - expected);
  }
});
