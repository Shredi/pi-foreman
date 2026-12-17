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
  assert.deepEqual(entry.files, ["foreman-update-check.ts", "paritykit.ts", "spawn.ts", "ledgerargs.ts", "pyjson.ts", "pytext.ts", "hookio.ts", "pypath.ts"].map((name) => `extensions/core-adapter/${name}`));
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
  assert.deepEqual(checkPortFile(path.join(import.meta.dirname, "../foreman-update-check.ts")), []);
});
