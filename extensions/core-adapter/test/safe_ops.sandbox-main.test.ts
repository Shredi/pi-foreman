// The safe_ops.py port works through `io` only: no direct file or process access, no answer made of a path outside the file root, and nothing at all is touched for an
// operation that is not ported yet.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { NOT_PORTED } from "../board.ts";
import { isSandboxRefusal } from "../hookio.ts";
import { type FileRoot, guardedIo, type PortIo, throwingSpawner } from "../paritykit.ts";
import { main } from "../safe-ops.ts";
import { checkPortFile } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const FILES = ["safe-ops.ts", "safeops-archive.ts", "safeops-core.ts", "safeops-files.ts", "safeops-nested.ts", "safeops-read.ts", "safeops-worktree.ts"];
/** Every op of scripts/safe_ops.py and pr_ops.py that still runs in Python. */
const OPEN = ["worktree_add", "commit_ci", "pr_create", "pr_status", "pr_checks", "pr_comments", "pr_repo", "pr_find", "pr_batch", "pr_draft", "pr_rerun", "pr_label", "pr_body", "pr_attach"];

for (const file of FILES) test(`${file} has no direct file, process or network access`, () => assert.deepEqual(checkPortFile(path.resolve(import.meta.dirname, "..", file)), []));

test("an operation that is not ported answers NOT_PORTED and touches nothing", async () => {
  const fsThrows = new Proxy({} as FileRoot, { get: (_t, name) => { throw new Error(`file access: ${String(name)}`); } });
  const io: PortIo = { spawn: throwingSpawner, fs: fsThrows, now: () => 0, stdin: "", env: {}, cwd: path.resolve("."), fetch: () => { throw new Error("fetch"); } };
  for (const op of OPEN) {
    for (const more of [{}, { cwd: "." }, { cwd: ".", args: { src: "a", dst: "b", target: "c", name: "d" } }]) {
      assert.equal(await main([], { ...io, stdin: JSON.stringify({ op, ...more }) }), NOT_PORTED, op);
    }
  }
  // the same io throws for a ported one, so the check above can fail
  await assert.rejects(main([], { ...io, stdin: JSON.stringify({ op: "status", cwd: "." }) }), /file access/);
});

test("a folder outside the file root is a refusal, never an answer", async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-safeops-root-"));
  t.after(() => rmTestTmp(dir));
  const [root, outside] = [path.join(dir, "inside"), path.join(dir, "outside")];
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  const spawn = t.mock.fn(async () => { throw new Error("must not spawn"); });
  const io = guardedIo(root, { spawn });
  for (const cwd of [outside, path.join(root, "link")]) {
    for (const op of ["status", "log", "diff_stat", "branch_state"]) await assert.rejects(main([], { ...io, stdin: JSON.stringify({ op, cwd }) }), isSandboxRefusal);
  }
  assert.equal(spawn.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(outside), []);
});
