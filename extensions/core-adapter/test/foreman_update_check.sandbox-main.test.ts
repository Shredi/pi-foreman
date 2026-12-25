import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { main } from "../foreman-update-check.ts";
import { isSandboxRefusal } from "../hookio.ts";
import { moduleData, opOfRecord, PORTS } from "../parity-ports.ts";
import { emptyRecord, guardedIo } from "../paritykit.ts";
import { checkPortFile } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const module = "foreman_update_check";

test("update-check registration uses argparse and declares unrecorded .pi inputs", async () => {
  const entry = PORTS[module]!;
  assert.equal(await entry.load(), main);
  assert.deepEqual(entry.files, ["foreman-update-check.ts", "forksource.ts", "pkgfeed.ts", "paritykit.ts", "spawn.ts", "ledgerargs.ts", "pyjson.ts", "pytext.ts", "hookio.ts", "pypath.ts"].map((name) => `extensions/core-adapter/${name}`));
  assert.deepEqual(entry.ops, ["text", "json"]);
  assert.equal(entry.unrecorded, true);
  const rec = emptyRecord();
  for (const [argv, op] of [[[], "text"], [["--js"], "json"], [["--jso"], "json"], [["--unknown"], "text"]] as const) {
    rec.argv = [...argv];
    assert.equal(opOfRecord(module, rec), op);
  }
  const { roots, volatile } = moduleData(module);
  assert.deepEqual([roots, volatile], [[".pi"], []]);
});

test("lock, package root and agent directory cannot escape the update-check sandbox", async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-update-root-"));
  t.after(() => rmTestTmp(dir));
  const inside = path.join(dir, "inside");
  fs.mkdirSync(inside);
  fs.writeFileSync(path.join(dir, "lock.json"), "{}");
  const io = guardedIo(inside, { packageRoot: inside, env: { PI_CODING_AGENT_DIR: "agent" }, spawn: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }) });
  io.fs.writeFile("packages.lock.json", '{"packages":[{"name":"pi-claude-bridge","version":"github:x/y"}]}');
  await assert.rejects(main(["--lock", "../lock.json"], io), isSandboxRefusal);
  await assert.rejects(main(["--lock", "packages.lock.json"], { ...io, packageRoot: dir }), isSandboxRefusal);
  await assert.rejects(main([], { ...io, env: { PI_CODING_AGENT_DIR: dir } }), isSandboxRefusal);
  assert.equal((await main([], io)).exit, 0);
  assert.deepEqual(fs.readdirSync(inside), ["packages.lock.json"]);
  for (const file of ["foreman-update-check.ts", "forksource.ts", "pkgfeed.ts"]) assert.deepEqual(checkPortFile(path.join(import.meta.dirname, "..", file)), [], file);
});

test("a sandbox refusal inside the source question of a fork pin fails main, and is no missing answer", async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-update-source-"));
  t.after(() => rmTestTmp(dir));
  const asked: string[] = [];
  const io = guardedIo(dir, {
    packageRoot: dir, env: { PI_CODING_AGENT_DIR: "agent" }, spawn: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false }),
    fetch: async (url) => {
      assert.ok(typeof url === "string");
      asked.push(url);
      throw new Error("file access outside the sandbox: x");
    },
  });
  io.fs.writeFile("packages.lock.json", '{"packages":[{"name":"pi-claude-bridge","version":"github:me/fork#0123456"}]}');
  await assert.rejects(main([], io), isSandboxRefusal);
  assert.deepEqual(asked, ["https://api.github.com/repos/me/fork"]);
});
