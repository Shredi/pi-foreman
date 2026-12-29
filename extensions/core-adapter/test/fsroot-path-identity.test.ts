import assert from "node:assert/strict";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import * as compat from "../fsroot-compat.ts";
import { rootAt } from "./_fsroot.ts";
import { inTempAsync } from "./_oskinds.ts";

test("readChecked reads the held file, never a different file opened at the same path", async () => {
  await inTempAsync(async (dir) => {
    const r = rootAt(dir);
    r.writeFile("note", "note");
    r.writeFile("other", "outside bytes");
    const ids = { parent: r.lstat("."), entry: r.lstat("note") };
    assert.equal(r.readChecked("note", ids).toString(), "note");
    const { openSync } = nodeFs;
    const other = path.join(r.root, "other"), note = path.join(r.root, "note");
    let opened = false;
    Object.assign(nodeFs, { openSync(p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) {
      if (String(p) !== note) return openSync(p, flags, mode);
      opened = true;
      return openSync(other, flags, mode);
    } });
    syncBuiltinESMExports();
    try {
      assert.throws(() => r.readChecked("note", ids), { name: "EntryChanged" });
      assert.ok(opened);
    } finally {
      Object.assign(nodeFs, { openSync });
      syncBuiltinESMExports();
    }
  });
});

test("checked unlink uses the live device, and a bare root must not fall back to remove", async () => {
  await inTempAsync(async (dir) => {
    const r = rootAt(dir);
    r.writeFile("note", "note");
    const parent = r.lstat("."), entry = r.lstat("note");
    assert.equal(entry.dev, fs.lstatSync(path.join(r.root, "note"), { bigint: true }).dev.toString());
    assert.throws(() => r.unlink("note", { parent, entry: { ...entry, dev: "-1" } }), { name: "EntryChanged" });
    assert.throws(() => r.unlink("note", { parent, entry: { ...entry, id: null } }), { name: "EntryChanged" });
    assert.throws(() => compat.unlink({ ...r, unlink: undefined }, "note", { parent, entry }), /file root cannot/);
    assert.equal(r.readFile("note").toString(), "note");
    r.unlink("note", { parent, entry });
    assert.equal(r.entryExists("note"), false);
  });
});
