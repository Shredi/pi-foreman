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

test("copy members refuse mismatched identities and a bare root must not fall back to mkdir", async () => {
  await inTempAsync(async (dir) => {
    const r = rootAt(dir);
    r.writeFile("src", "source");
    const parent = r.lstat("."), bad = { ...parent, dev: "-1" };
    assert.throws(() => compat.mkdirExclusive({ ...r, mkdirExclusive: undefined }, "out", undefined, { parent }), /file root cannot/);
    assert.throws(() => compat.copyExclusive({ ...r, copyExclusive: undefined }, "src", "dst", undefined, { parent }), /file root cannot/);
    assert.throws(() => compat.copyStat({ ...r, copyStat: undefined }, "src", "dst", { parent, entry: parent }), /file root cannot/);
    assert.throws(() => compat.mkdirExclusive(r, "out", undefined, { parent: bad }), { name: "EntryChanged" });
    assert.throws(() => compat.copyExclusive(r, "src", "dst", undefined, { parent: bad }), { name: "EntryChanged" });
    assert.equal(r.entryExists("out"), false);
    assert.equal(r.entryExists("dst"), false);
    const ids: { parent: typeof parent; entry?: Pick<typeof parent, "dev" | "id"> } = { parent };
    assert.equal(compat.copyExclusive(r, "src", "dst", undefined, ids), 6);
    assert.deepEqual([ids.entry?.dev, ids.entry?.id], [r.lstat("dst").dev, r.lstat("dst").id]);
    assert.throws(() => compat.copyStat(r, "src", "dst", { parent, entry: { ...r.lstat("dst"), dev: "-1" } }), { name: "EntryChanged" });
    assert.throws(() => compat.copyStat(r, "src", "missing", { parent, entry: r.lstat("dst") }), { name: "EntryChanged" });
  });
});

for (const text of ["", "nonempty"]) {
  test(`copy checks the open file before writing or setting times (${text || "empty"})`, async () => {
    await inTempAsync(async (dir) => {
      const r = rootAt(dir);
      r.writeFile("src", text);
      const dst = path.join(r.root, "dst"), other = path.join(r.root, "redirected");
      const parent = r.lstat(".");
      const { openSync } = nodeFs;
      Object.assign(nodeFs, { openSync(p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) {
        if (String(p) !== dst || flags !== "wx") return openSync(p, flags, mode);
        fs.writeFileSync(dst, "foreign");
        return openSync(other, flags, mode);
      } });
      syncBuiltinESMExports();
      try {
        assert.throws(() => r.copyExclusive("src", "dst", undefined, { parent }), { name: "EntryChanged" });
      } finally {
        Object.assign(nodeFs, { openSync });
        syncBuiltinESMExports();
      }
      assert.equal(r.readFile("redirected").length, 0);
      assert.equal(r.readFile("dst").toString(), "foreign");
    });
  });
}

test("the times of a copied file go only to the file that was made: another file at its name after the close keeps its own and stays", async () => {
  await inTempAsync(async (dir) => {
    const r = rootAt(dir);
    r.writeFile("src", "source");
    const dst = path.join(r.root, "dst"), old = new Date(1_000_000_000_000);
    const { openSync, closeSync } = nodeFs;
    let made: number | null = null;
    Object.assign(nodeFs, {
      openSync(p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) {
        const fd = openSync(p, flags, mode);
        if (String(p) === dst && flags === "wx") made = fd;
        return fd;
      },
      closeSync(fd: number) {
        closeSync(fd);
        if (fd !== made) return;
        made = null;
        fs.renameSync(dst, `${dst}-saved`);
        fs.writeFileSync(dst, "foreign");
        fs.utimesSync(dst, old, old);
      },
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => r.copyExclusive("src", "dst", undefined, { parent: r.lstat(".") }), { name: "EntryChanged" });
    } finally {
      Object.assign(nodeFs, { openSync, closeSync });
      syncBuiltinESMExports();
    }
    assert.equal(r.readFile("dst").toString(), "foreign");
    assert.equal(fs.statSync(dst).mtimeMs, old.getTime());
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

test("a folder above the holding one moved away and linked back: every checked call of a copy refuses, a checked unlink only when it asks for a plain parent", async () => {
  await inTempAsync(async (dir) => {
    const r = rootAt(dir);
    r.writeFile("src", "source");
    const at = (...names: string[]): string => path.join(r.root, "top", "sub", ...names);
    fs.mkdirSync(at("folder"), { recursive: true });
    fs.writeFileSync(at("file"), "file");
    const parent = r.lstat(at());
    const file = { parent, entry: r.lstat(at("file")) }, folder = { parent, entry: r.lstat(at("folder")) };
    const { mtimeNs } = r.lstat(at("file"));
    fs.renameSync(path.join(r.root, "top"), path.join(r.root, "saved"));
    fs.symlinkSync(path.join(r.root, "saved"), path.join(r.root, "top"), process.platform === "win32" ? "junction" : "dir");
    assert.deepEqual([r.lstat(at()).dev, r.lstat(at()).id], [parent.dev, parent.id], "the same folder by its identity");
    for (const [name, call] of Object.entries({
      mkdirExclusive: () => r.mkdirExclusive(at("new"), undefined, { parent }),
      copyExclusive: () => r.copyExclusive("src", at("new"), undefined, { parent }),
      copyStat: () => r.copyStat("src", at("file"), file),
      unlink: () => r.unlink(at("file"), { ...file, plainParent: true }),
      rmdirEntry: () => r.rmdirEntry(at("folder"), true, folder),
    })) assert.throws(call, { name: "EntryChanged", message: "the holding folder changed" }, name);
    assert.deepEqual(fs.readdirSync(at()).sort(), ["file", "folder"]);
    assert.equal(r.lstat(at("file")).mtimeNs, mtimeNs);
    r.unlink(at("file"), file); // as `delete_untracked` asks: a parent link inside the worktree is allowed
    r.rmdirEntry(at("folder"), undefined, folder);
    assert.deepEqual(fs.readdirSync(at()), []);
  });
});
