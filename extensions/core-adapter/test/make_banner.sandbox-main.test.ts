import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { main } from "../make-banner.ts";
import { isSandboxRefusal } from "../hookio.ts";
import { moduleData, opOfRecord, PORTS } from "../parity-ports.ts";
import { emptyRecord, guardedIo } from "../paritykit.ts";
import { checkPortFile } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

test("make_banner registration, ops, files and empty parity metadata", async () => {
  assert.deepEqual(checkPortFile(path.resolve(import.meta.dirname, "../make-banner.ts")), []);
  const entry = PORTS.make_banner!;
  assert.equal(await entry.load(), main);
  assert.deepEqual(entry.ops, ["generate", "check"]);
  assert.deepEqual(entry.files, ["extensions/core-adapter/make-banner.ts", "extensions/core-adapter/paritykit.ts", "extensions/core-adapter/hookio.ts", "extensions/core-adapter/pytext.ts"]);
  const rec = emptyRecord();
  for (const [argv, op] of [[[], "generate"], [["--check"], "check"], [["--other"], "generate"]] as const) {
    rec.argv = [...argv];
    assert.equal(opOfRecord("make_banner", rec), op);
  }
  const { volatile, roots } = moduleData("make_banner");
  assert.deepEqual([volatile, roots], [[], []]);
});

test("packageRoot outside sandbox refuses without host access", async (t) => {
  const dir = fs.realpathSync.native(mkTestTmp("pf-banner-root-"));
  t.after(() => rmTestTmp(dir));
  const inside = path.join(dir, "inside");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(inside);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "banner.svg"), "untouched");
  const io = guardedIo(inside);
  await assert.rejects(main([], { ...io, packageRoot: outside }), isSandboxRefusal);
  await assert.rejects(main(["--check"], { ...io, packageRoot: outside }), isSandboxRefusal);
  await assert.rejects(main([], { ...io, packageRoot: undefined }), isSandboxRefusal);
  assert.equal(fs.readFileSync(path.join(outside, "banner.svg"), "utf8"), "untouched");
  assert.deepEqual(fs.readdirSync(inside), []);
});
