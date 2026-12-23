// piroot.ts: Pi's package folder and its entry from package.json exports, for scripts that run outside Pi.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { findPiRoot, importPi } from "../piroot.ts";

const PI = "@earendil-works/pi-coding-agent";
const INSTALLED = path.resolve(import.meta.dirname, "../../../node_modules", PI);

/** A folder with the given package.json (a string is written as is) and files. */
function pkg(t: TestContext, manifest: unknown, files: Record<string, string> = {}): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-piroot-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (manifest !== undefined) fs.writeFileSync(path.join(dir, "package.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test("the installed Pi loads through its package.json exports", async () => {
  const pi = await importPi([INSTALLED]);
  assert.equal(typeof pi?.DefaultPackageManager, "function");
  assert.equal(typeof pi?.SettingsManager.create, "function");
});

test("the entry is the one exports names, not a guessed dist/index.js", async (t) => {
  const root = pkg(t, { name: PI, type: "module", exports: { ".": { types: "./x.d.ts", import: "./lib/entry.js" } } }, {
    "lib/entry.js": "export const from = 'exports';\n",
    "dist/index.js": "export const from = 'guess';\n",
  });
  assert.deepEqual(findPiRoot([root]), { root, entry: path.join(root, "lib", "entry.js") });
  assert.equal(((await importPi([root])) as unknown as { from: string }).from, "exports");
});

test("no candidate is Pi's package: null, for no, empty, missing, unreadable and foreign folders", async (t) => {
  const missing = path.join(pkg(t, undefined), "absent");
  const candidates = [undefined, null, "", missing, pkg(t, undefined), pkg(t, "{ not json"), pkg(t, "null"), pkg(t, { name: "other", exports: { ".": { import: "./a.js" } } }, { "a.js": "" })];
  assert.equal(findPiRoot([]), null);
  assert.equal(findPiRoot(candidates), null);
  assert.equal(await importPi(candidates), null);
});

test("the first candidate that is Pi's package wins", (t) => {
  const make = () => pkg(t, { name: PI, exports: { ".": { import: "./i.js" } } }, { "i.js": "" });
  const [first, second] = [make(), make()];
  assert.equal(findPiRoot([undefined, pkg(t, undefined), first, second])?.root, first);
});

test("a Pi package without a usable entry throws and names the fault", async (t) => {
  for (const exports of [undefined, null, "./i.js", {}, { ".": "./i.js" }, { ".": { require: "./i.js" } }, { ".": { import: { default: "./i.js" } } }]) {
    const root = pkg(t, { name: PI, exports }, { "i.js": "" });
    assert.throws(() => findPiRoot([root]), /names no import entry in exports/, JSON.stringify(exports));
    await assert.rejects(importPi([root]), /names no import entry in exports/);
  }
  const gone = pkg(t, { name: PI, exports: { ".": { import: "./gone.js" } } });
  assert.throws(() => findPiRoot([gone]), /gone\.js does not exist/);
});
