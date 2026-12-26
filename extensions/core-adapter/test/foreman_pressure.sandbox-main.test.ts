import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { main, memLinux } from "../foreman-pressure.ts";
import { isSandboxRefusal } from "../hookio.ts";
import { moduleData, opOfRecord, PORTS, portHash } from "../parity-ports.ts";
import { emptyRecord, guardedIo } from "../paritykit.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

test("registered pressure ops use argparse, carry no roots and mask only the three live machine numbers", async () => {
  const entry = PORTS.foreman_pressure!;
  assert.deepEqual(entry.ops, ["sample", "read"]);
  assert.equal(await entry.load(), main);
  const record = emptyRecord();
  for (const [argv, op] of [[ ["read", "--sta=state"], "read" ], [ ["sample", "--state=state", "--limits={}"], "sample" ], [ ["read"], "other" ] ] as const) {
    record.argv = [...argv];
    assert.equal(opOfRecord("foreman_pressure", record), op);
  }
  const { volatile, roots } = moduleData("foreman_pressure");
  assert.deepEqual(roots, []);
  const live = ["loadPerCore", "load1PerCore", "freeDiskGB"];
  assert.deepEqual(volatile.map((v) => v.name), live);
  for (const [i, field] of live.entries()) {
    assert.match(`{"${field}": 1.5}`, volatile[i]!.pattern);
    assert.doesNotMatch(`{"${field}": null}`, volatile[i]!.pattern);
  }
});

test("changing swaplines changes the pressure port hash", (t) => {
  const root = mkTestTmp("pf-pressure-port-hash-");
  t.after(() => rmTestTmp(root));
  for (const file of PORTS.foreman_pressure!.files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "test contents");
  }
  const swaplines = path.join(root, "extensions/core-adapter/swaplines.ts");
  const before = portHash("foreman_pressure", root);
  fs.writeFileSync(swaplines, "changed swap line");
  assert.notEqual(portHash("foreman_pressure", root), before);
});

test("state, fixture and workspace escape refuse; proc meminfo alone degrades", async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-pressure-root-"));
  t.after(() => rmTestTmp(dir));
  const root = path.join(dir, "inside");
  const outside = path.join(dir, "outside.json");
  fs.mkdirSync(root);
  fs.writeFileSync(outside, "{}");
  const io = guardedIo(root);
  await assert.rejects(main(["read", "--state", outside], io), isSandboxRefusal);
  io.fs.writeFile("host.json", "{}");
  await assert.rejects(main(["sample", "--state", "../created.json", "--limits", "{}", "--fixture", "host.json"], io), isSandboxRefusal);
  const sampleArgs = ["sample", "--state", "new/state.json", "--limits", "{}"];
  await assert.rejects(main([...sampleArgs, "--fixture", outside], io), isSandboxRefusal);
  await assert.rejects(main([...sampleArgs, "--workspace", ".."], io, { platform: "linux" }), isSandboxRefusal);
  assert.equal(memLinux(io), null);
  assert.deepEqual(fs.readdirSync(root), ["host.json"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["inside", "outside.json"]);
  assert.equal(fs.readFileSync(outside, "utf8"), "{}");
  const out = await main(sampleArgs, io, { platform: "linux" });
  assert.equal(out.exit, 0);
  assert.equal(JSON.parse(out.stdout).host.freeMemMB, null);
  assert.equal(JSON.parse(out.stdout).host.swapUsedMB, null);
  assert.equal(JSON.parse(out.stdout).host.totalMemMB, null);
  assert.equal(fs.readFileSync(path.join(root, "new", "state.json"), "utf8"), out.stdout.trimEnd());
});

test("pressure state uses host paths even when simulating the other platform", async (t) => {
  const root = fs.realpathSync.native(mkTestTmp("pf-pressure-root-"));
  t.after(() => rmTestTmp(root));
  const io = guardedIo(root);
  io.fs.writeFile("host.json", "{}");
  const platform = process.platform === "win32" ? "linux" : "win32";
  const out = await main(["sample", "--state", "new/state.json", "--limits", "{}", "--fixture", "host.json"], io, { platform });
  assert.equal(out.exit, 0, out.stderr);
  assert.equal(fs.readFileSync(path.join(root, "new", "state.json"), "utf8"), out.stdout.trimEnd());
});
