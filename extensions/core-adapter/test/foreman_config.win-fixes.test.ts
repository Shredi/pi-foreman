// Fixes for the Windows CI failures of step 08 that can be checked on any OS.
//  - the twin sandbox reads the L1 files from a copy inside its own file root (the package may lie on another drive than the temp dir)
//  - the port ends a message with CRLF when its platform is win32, like Python's text-mode stderr (the parity tests expect `\r?\n`)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { createFileRoot } from "../paritykit.ts";
import { runConfigWith } from "../foreman-config-cli.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { sandbox } from "./_configtwin.ts";

test("twin sandbox: the package root of the context lies inside the file root and holds the L1 files", () => {
  const sb = sandbox("cfgwin-");
  assert.equal(sb.ctx.root, sb.pkg);
  assert.ok(sb.pkg.startsWith(sb.tmp + path.sep));
  for (const f of ["foreman.defaults.json", "foreman.schema.json"]) assert.ok(sb.ctx.fs.readFile(path.join(sb.ctx.root, "config", f)).length > 0);
  assert.equal(sb.load().errors.length, 0);
});

test("a message ends with CRLF on win32 and LF elsewhere", async () => {
  const tmp = fs.realpathSync.native(mkTestTmp("cfgwin-nl-"));
  try {
    const io = { spawn: async () => { throw new Error("spawn"); }, fs: createFileRoot(tmp, { cwd: tmp }), now: () => 0, stdin: "", env: {}, cwd: tmp, fetch: async () => { throw new Error("fetch"); } };
    const run = (platform: string) => runConfigWith(["merged", "--agent-dir", path.join(tmp, "a")], io, { root: path.join(tmp, "pkg"), platform });
    assert.match((await run("win32")).stderr, /[^\r]\r\n$/);
    assert.match((await run("linux")).stderr, /[^\r]\n$/);
  } finally {
    rmTestTmp(tmp);
  }
});
