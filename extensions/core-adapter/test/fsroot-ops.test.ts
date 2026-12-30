// The entry members of FileRoot (fsroot-ops.ts): each one beside the Python call it stands for, on equal folders of the running OS, then the
// sandbox rules (a link out of the root is an entry, never its target) and the fallbacks of fsroot-compat.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import nodeCrypto from "node:crypto";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import * as compat from "../fsroot-compat.ts";
import type { EntryOps } from "../fsroot-ops.ts";
import { blobBytes, type Effect } from "../paritykit.ts";
import { type Fake, likeWindows, LOOKS, membersOn, mountedFake, NO_TARGET, notProven, refusedOn, rootAt, type Root } from "./_fsroot.ts";
import { needPython } from "./_parity.ts";
import { codeOf, inTemp, inTempAsync, make, NotProven, PY_KIND, py, tree, usePython, volumeOf, WIN, withMountAsync, withOwnDisk, type Json, type Kind } from "./_oskinds.ts";

const root = process.getuid?.() === 0;

async function codeAfter(f: () => unknown): Promise<string | null> {
  try {
    await f();
    return null;
  } catch (e) {
    const code = codeOf(e);
    // Windows says "access denied" for both: Python calls it EACCES, libuv EPERM. The printed text is the same (pytext.ts).
    return WIN && code === "EPERM" ? "EACCES" : code;
  }
}

/** One operation by the member and by Python, each in its own equal folder: the same error code and the same entries afterwards. */
function same(name: string, setup: (dir: string) => void, mine: (r: Root) => unknown, code: string, expected?: string | null): void {
  test(`as Python: ${name}`, async (t) => {
    const info = await needPython(t);
    if (!info) return;
    usePython(info.executable);
    try {
      const a = await inTempAsync(async (dir) => {
        setup(dir);
        return { code: await codeAfter(() => mine(rootAt(dir))), after: tree(dir) };
      });
      const b = inTemp((dir) => {
        setup(dir);
        const r = py(dir, `import shutil, safe_ops\nout(attempt(lambda: ${code}))`);
        return { code: r.code, after: tree(dir) };
      });
      assert.deepEqual(a, b);
      if (expected !== undefined) assert.equal(a.code, expected);
    } catch (e) {
      if (!(e instanceof NotProven)) throw e;
      t.skip(`not proven: ${e.message}`);
    }
  });
}

const KINDS = ["file", "folder", "empty-folder", "file-link", "folder-link", "dangling-link", "junction", "marked-file", "marked-folder"] as const;

for (const src of ["file", "folder", "file-link", "folder-link", "junction"] as const) {
  for (const onto of ["file", "empty-folder", "nothing"] as const) {
    same(`rename ${src} onto ${onto}`, (d) => { make(d, "src", src); if (onto !== "nothing") make(d, "dst", onto); }, (r) => r.renameEntry("src", "dst"), `os.rename("src", "dst")`);
  }
}
same("rename a missing entry", () => {}, (r) => r.renameEntry("src", "dst"), `os.rename("src", "dst")`, "ENOENT");
same("rename to another case of the same name", (d) => make(d, "src", "file"), (r) => r.renameEntry("src", "SRC"), `os.rename("src", "SRC")`, null);
for (const kind of [...KINDS, "read-only-file", "read-only-folder", "read-only-file-link", "read-only-folder-link", "read-only-junction"] as const) {
  same(`unlink ${kind}`, (d) => make(d, "entry", kind), (r) => r.unlink("entry"), `os.unlink("entry")`);
  same(`rmdir ${kind}`, (d) => make(d, "entry", kind), (r) => r.rmdirEntry("entry"), `os.rmdir("entry")`);
}
same("unlink a missing entry", () => {}, (r) => r.unlink("entry"), `os.unlink("entry")`, "ENOENT");
same("rmdir a missing entry", () => {}, (r) => r.rmdirEntry("entry"), `os.rmdir("entry")`, "ENOENT");

test("rmdirEntry with a checked parent refuses a redirect within the file root", async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const outside = path.join(dir, "outside");
    const victim = path.join(outside, "entry");
    fs.mkdirSync(victim, { recursive: true });
    fs.symlinkSync(outside, path.join(dir, "parent"), WIN ? "junction" : "dir");
    const r = rootAt(dir);
    const realpathRaw = r.realpathRaw!.bind(r);
    let followed = false;
    r.realpathRaw = (p) => { followed = true; return realpathRaw(p); };
    const code = await codeAfter(() => r.rmdirEntry("parent/entry", true));
    assert.ok(fs.existsSync(victim), "the empty folder behind the redirect must stay");
    assert.equal(code, "ENOTDIR");
    assert.equal(followed, false, "reject before following a parent that lstat showed was not a directory");
  });
});

test("rmdirEntry with a checked parent refuses a redirect that lstat sees as a directory", async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const outside = path.join(dir, "outside");
    const parent = path.join(dir, "parent");
    const victim = path.join(outside, "entry");
    fs.mkdirSync(victim, { recursive: true });
    fs.symlinkSync(outside, parent, WIN ? "junction" : "dir");
    // As with a mounted volume on Windows, lstat reports a directory but the real path goes elsewhere.
    await likeWindows({ mounts: [parent] }, async () => {
      const r = rootAt(dir);
      const code = await codeAfter(() => r.rmdirEntry("parent/entry", true));
      assert.ok(fs.existsSync(victim), "the empty folder behind a directory-shaped redirect must stay");
      assert.equal(code, "ENOTDIR");
    });
  });
});

test("rmdirEntry with a checked parent removes an empty folder under a plain parent", () => {
  inTemp((dir) => {
    const entry = path.join(dir, "parent", "entry");
    fs.mkdirSync(entry, { recursive: true });
    rootAt(dir).rmdirEntry("parent/entry", true);
    assert.ok(fs.statSync(path.dirname(entry)).isDirectory());
    assert.equal(fs.existsSync(entry), false);
  });
});

for (const onto of ["file", "dangling-link", "nothing"] as const) {
  same(`hard link onto ${onto}`, (d) => { make(d, "src", "file"); if (onto !== "nothing") make(d, "dst", onto); }, (r) => r.link("src", "dst"), `os.link("src", "dst")`,
    onto === "nothing" ? null : "EEXIST");
}
for (const kind of ["file-link", "folder-link", "dangling-link"] as const) {
  // link(2) follows the link on macOS and takes the link itself on Linux.
  same(`hard link of a ${kind}`, (d) => make(d, "src", kind), (r) => r.link("src", "dst"), `os.link("src", "dst")`);
}
same("hard link of a missing file", () => {}, (r) => r.link("src", "dst"), `os.link("src", "dst")`, "ENOENT");
same("exclusive folder", () => {}, (r) => r.mkdirExclusive("dst", 0o700), `os.mkdir("dst", 0o700)`, null);
for (const onto of ["file", "folder", "dangling-link"] as const) {
  same(`exclusive folder onto ${onto}`, (d) => make(d, "dst", onto), (r) => r.mkdirExclusive("dst"), `os.mkdir("dst")`, "EEXIST");
}
same("exclusive copy", (d) => make(d, "src", "file"), (r) => r.copyExclusive("src", "dst"), `safe_ops._exclusive_copy_file("src", "dst")`, null);
same("exclusive copy onto a file", (d) => { make(d, "src", "file"); make(d, "dst", "file"); }, (r) => r.copyExclusive("src", "dst"), `safe_ops._exclusive_copy_file("src", "dst")`, "EEXIST");
same("exclusive copy of a missing file", () => {}, (r) => r.copyExclusive("src", "dst"), `safe_ops._exclusive_copy_file("src", "dst")`, "ENOENT");
if (!WIN) {
  same("exclusive copy of a link", (d) => make(d, "src", "file-link"), (r) => r.copyExclusive("src", "dst"), `safe_ops._exclusive_copy_file("src", "dst")`, "ELOOP");
  same("exclusive copy onto a dangling link", (d) => { make(d, "src", "file"); make(d, "dst", "dangling-link"); }, (r) => r.copyExclusive("src", "dst"),
    `safe_ops._exclusive_copy_file("src", "dst")`, "EEXIST");
}

/** entry/ with files, nested folders and every link kind the OS has; the targets lie beside it. */
function forest(dir: string): void {
  const top = path.join(dir, "entry");
  fs.mkdirSync(path.join(top, "a", "b", "c"), { recursive: true });
  for (const n of ["1", "2", "a/3", "a/b/4", "a/b/c/5"]) fs.writeFileSync(path.join(top, n), n);
  fs.mkdirSync(path.join(top, "a", "empty"));
  fs.mkdirSync(path.join(dir, "beside"));
  fs.writeFileSync(path.join(dir, "beside", "stays"), "stays");
  if (WIN) fs.symlinkSync(path.join(dir, "beside"), path.join(top, "a", "junction"), "junction");
  fs.symlinkSync(path.join(dir, "beside"), path.join(top, "a", "folder-link"), "dir");
  fs.symlinkSync(path.join(dir, "beside", "stays"), path.join(top, "a", "b", "file-link"), "file");
  fs.symlinkSync("missing", path.join(top, "dangling"), "file");
}
same("rmtree with links inside", forest, (r) => r.rmtree("entry"), `shutil.rmtree("entry")`, null);
same("rmtree of a missing folder", () => {}, (r) => r.rmtree("entry"), `shutil.rmtree("entry")`, "ENOENT");
/** real/a/top with a file and a folder, and `ln`, a link (a junction on Windows) to `real`: the top is reached through it. */
const linkedParent = (dir: string): void => {
  fs.mkdirSync(path.join(dir, "real", "a", "top", "sub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "real", "a", "top", "f"), "f");
  const real = fs.realpathSync.native(dir); // a junction needs a full target; the spelling of the temp folder may differ from its real path
  fs.symlinkSync(WIN ? path.join(real, "real") : "real", path.join(dir, "ln"), WIN ? "junction" : "dir");
  fs.symlinkSync(WIN ? path.join(real, "real", "a") : "real/a", path.join(dir, "ln-a"), WIN ? "junction" : "dir");
};
same("rmtree through a linked parent", linkedParent, (r) => r.rmtree("ln-a/top"), `shutil.rmtree("ln-a/top")`, null);
same("rmtree through a link higher up", linkedParent, (r) => r.rmtree("ln/a/top"), `shutil.rmtree("ln/a/top")`, null);
same("rmtree of a file", (d) => make(d, "entry", "file"), (r) => r.rmtree("entry"), `shutil.rmtree("entry")`, "ENOTDIR");
same("rmtree with a marked file inside", (d) => { fs.mkdirSync(path.join(d, "entry")); make(path.join(d, "entry"), "inner", "marked-file"); }, (r) => r.rmtree("entry"), `shutil.rmtree("entry")`, null);
same("rmtree of an empty read-only folder", (d) => make(d, "entry", "read-only-folder"), (r) => r.rmtree("entry"), `shutil.rmtree("entry")`, WIN ? "EACCES" : null);
/** entry/ with a folder before and after `middle`, and what `more` adds; the comparison shows what is left of them. */
const between = (middle: Kind, more?: (entry: string) => void) => (dir: string): void => {
  const top = path.join(dir, "entry");
  for (const n of ["a", "z"]) {
    fs.mkdirSync(path.join(top, n), { recursive: true });
    fs.writeFileSync(path.join(top, n, "file"), n);
  }
  make(top, "middle", middle);
  more?.(top);
};
for (const kind of ["read-only-folder", "read-only-file-link", "read-only-folder-link", "read-only-junction"] as const) {
  same(`rmtree with a ${kind} inside`, between(kind), (r) => r.rmtree("entry"), `shutil.rmtree("entry")`);
}
if (WIN) {
  // On POSIX a full folder without the write bit is the case of the modes below.
  const fill = (dir: string): void => { make(dir, "file", "file"); make(dir, "folder", "folder"); };
  same("rmdir of a read-only folder that is not empty", (d) => { make(d, "entry", "read-only-folder"); fill(path.join(d, "entry")); }, (r) => r.rmdirEntry("entry"), `os.rmdir("entry")`);
  same("rmtree of a full read-only folder", between("folder", (top) => fs.chmodSync(top, 0o555)), (r) => r.rmtree("entry"), `shutil.rmtree("entry")`, "EACCES");
  same("rmtree with a full read-only folder inside", between("read-only-folder", (top) => fill(path.join(top, "middle"))), (r) => r.rmtree("entry"), `shutil.rmtree("entry")`, "EACCES");
}
if (WIN) same("rmtree with a read-only file inside", (d) => { fs.mkdirSync(path.join(d, "entry")); make(path.join(d, "entry"), "inner", "read-only-file"); }, (r) => r.rmtree("entry"), `shutil.rmtree("entry")`, "EACCES");
else if (!root) {
  // The same rest and the same error in both: the walk stops at the first failure.
  for (const mode of [0o500, 0o000, 0o600]) {
    const lock = (bits: number) => (d: string): void => fs.chmodSync(path.join(d, "entry", "a", "b"), bits);
    test(`as Python: rmtree stops at a folder with mode ${mode.toString(8)}`, async (t) => {
      const info = await needPython(t);
      if (!info) return;
      usePython(info.executable);
      const side = async (act: (dir: string) => Promise<unknown>): Promise<Json> => inTempAsync(async (dir) => {
        forest(dir);
        lock(mode)(dir);
        const code = await act(dir);
        if (fs.existsSync(path.join(dir, "entry", "a", "b"))) lock(0o700)(dir);
        return { code, after: tree(dir) };
      });
      const a = await side((dir) => codeAfter(() => rootAt(dir).rmtree("entry")));
      const b = await side(async (dir) => py(dir, `import shutil\nout(attempt(lambda: shutil.rmtree("entry")))`).code);
      assert.deepEqual(a, b);
      assert.equal(a.code, "EACCES");
    });
  }
}

test("rmtree: a link, a junction and a marked folder at the top are refused, and what they hold stays", async (t) => {
  const info = await needPython(t);
  if (!info) return;
  usePython(info.executable);
  for (const kind of ["folder-link", "junction", "marked-folder"] as const) {
    if (!WIN && kind !== "folder-link") continue;
    await inTempAsync(async (dir) => {
      make(dir, "entry", kind);
      const before = tree(dir);
      await assert.rejects(rootAt(dir).rmtree("entry"), { message: "Cannot call rmtree on a symbolic link" });
      assert.deepEqual(tree(dir), before);
    });
  }
});

test("rmtree: a marked folder inside stops the walk and stays", { skip: !WIN }, async (t) => {
  const info = await needPython(t);
  if (!info) return;
  usePython(info.executable);
  await inTempAsync(async (dir) => {
    fs.mkdirSync(path.join(dir, "outer"));
    make(path.join(dir, "outer"), "entry", "marked-folder");
    assert.equal(await codeAfter(() => rootAt(dir).rmtree("outer")), "EACCES");
    assert.deepEqual(tree(dir), { outer: "folder", "outer/entry": "unreadable EACCES" });
    fs.rmdirSync(path.join(dir, "outer", "entry"));
  });
});

test("rmtree: `step` runs before each removal and can stop it; an entry that vanishes meanwhile is skipped", async () => {
  await inTempAsync(async (dir) => {
    fs.mkdirSync(path.join(dir, "t", "sub"), { recursive: true });
    for (const n of ["a", "b", "sub/c"]) fs.writeFileSync(path.join(dir, "t", n), "");
    const r = rootAt(dir);
    let calls = 0;
    await assert.rejects(r.rmtree("t", () => { if (++calls === 2) throw new Error("stop"); }), { message: "stop" });
    assert.equal(Object.keys(tree(dir)).length, 4, "one entry went before the stop");
    await r.rmtree("t", () => fs.rmSync(path.join(dir, "t", "sub"), { recursive: true, force: true }));
    assert.deepEqual(tree(dir), {});
  });
});

/**
 * rmtree(`top`) in the file root `<tmp>/root`. Right before removal number `at` (from the `step` hook, no race) the folder `swap` is moved aside and a link (a
 * junction on Windows) to `<tmp>/outside` takes its place; `outside` fills that folder first. The walk stops with the link error and each victim outside stays.
 */
async function swapDuringRmtree(o: { build: (root: string) => void; top: string; swap: string; at: number; outside: (out: string) => void; victims: string[]; fake?: (root: string) => Fake }): Promise<void> {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const rootDir = path.join(dir, "root");
    const out = path.join(dir, "outside");
    fs.mkdirSync(rootDir);
    fs.mkdirSync(out);
    o.build(rootDir);
    o.outside(out);
    let calls = 0;
    const step = (): void => {
      if (++calls !== o.at) return;
      fs.renameSync(path.join(rootDir, o.swap), path.join(rootDir, "aside"));
      fs.symlinkSync(out, path.join(rootDir, o.swap), WIN ? "junction" : "dir");
    };
    let error: unknown = null;
    const run = async (): Promise<void> => { error = await rootAt(rootDir).rmtree(o.top, step).then(() => null, (e: unknown) => e); };
    if (o.fake) await likeWindows(o.fake(rootDir), run);
    else await run();
    assert.ok(calls >= o.at, "the swap happened");
    for (const v of o.victims) assert.doesNotThrow(() => fs.lstatSync(path.join(out, v)), `${v} outside the root must stay`);
    assert.equal((error as Error | null)?.message, "Cannot call rmtree on a symbolic link");
  });
}

test("rmtree: a parent swapped for a link before a file is unlinked stops the walk; the file behind the link stays", async () => {
  await swapDuringRmtree({ build: (d) => { fs.mkdirSync(path.join(d, "t")); fs.writeFileSync(path.join(d, "t", "f"), ""); }, top: "t", swap: "t", at: 1,
    outside: (o) => fs.writeFileSync(path.join(o, "f"), "victim"), victims: ["f"] });
});

test("rmtree: a parent swapped for a link to a folder without that name is an error, never a vanished file", async () => {
  await swapDuringRmtree({ build: (d) => { fs.mkdirSync(path.join(d, "t")); fs.writeFileSync(path.join(d, "t", "f"), ""); }, top: "t", swap: "t", at: 1, outside: () => {}, victims: [] });
});

test("rmtree: a parent swapped before a link (a junction on Windows) inside the tree is removed stops the walk; the entry behind it stays", async () => {
  await swapDuringRmtree({
    build: (d) => {
      fs.mkdirSync(path.join(d, "t"));
      fs.mkdirSync(path.join(d, "kept"));
      if (WIN) fs.symlinkSync(path.join(d, "kept"), path.join(d, "t", "ln"), "junction");
      else fs.symlinkSync("missing", path.join(d, "t", "ln"));
    },
    top: "t", swap: "t", at: 1,
    outside: (o) => { if (WIN) fs.mkdirSync(path.join(o, "ln")); else fs.writeFileSync(path.join(o, "ln"), "victim"); }, victims: ["ln"],
  });
});

test("rmtree: a parent swapped before a subfolder is removed stops the walk; the empty folder behind the link stays", async () => {
  await swapDuringRmtree({ build: (d) => fs.mkdirSync(path.join(d, "t", "sub"), { recursive: true }), top: "t", swap: "t", at: 1,
    outside: (o) => fs.mkdirSync(path.join(o, "sub")), victims: ["sub"] });
});

test("rmtree: the folder above the top swapped before the top is removed stops it; the empty folder behind the link stays", async () => {
  await swapDuringRmtree({ build: (d) => fs.mkdirSync(path.join(d, "p", "t"), { recursive: true }), top: "p/t", swap: "p", at: 1,
    outside: (o) => fs.mkdirSync(path.join(o, "t")), victims: ["t"] });
});

test("rmtree: a folder above the parent swapped before a file is unlinked stops the walk; the file behind the link stays", async () => {
  await swapDuringRmtree({
    build: (d) => { fs.mkdirSync(path.join(d, "t", "a", "b"), { recursive: true }); fs.writeFileSync(path.join(d, "t", "a", "b", "file"), ""); },
    top: "t", swap: "t/a", at: 1,
    outside: (o) => { fs.mkdirSync(path.join(o, "b")); fs.writeFileSync(path.join(o, "b", "file"), "victim"); }, victims: ["b/file"],
  });
});

/** t/sub/x and t/f. Windows order: sub/x (step 1), the folder sub (step 2), then the queued files of t: f (step 3). */
const queuedFiles = { build: (d: string) => { fs.mkdirSync(path.join(d, "t", "sub"), { recursive: true }); fs.writeFileSync(path.join(d, "t", "sub", "x"), ""); fs.writeFileSync(path.join(d, "t", "f"), ""); } };

test("rmtree on Windows: the files of a folder wait for its subfolders; a swap after the subtree stops them and the file behind the link stays", { skip: !WIN }, async () => {
  await swapDuringRmtree({ ...queuedFiles, top: "t", swap: "t", at: 3, outside: (o) => fs.writeFileSync(path.join(o, "f"), "victim"), victims: ["f"] });
});

test("like Windows: the queued files of a folder after its subtree; a swap after the subtree stops them and the file behind the link stays", { skip: WIN }, async () => {
  await swapDuringRmtree({ ...queuedFiles, top: "t", swap: "t", at: 3, outside: (o) => fs.writeFileSync(path.join(o, "f"), "victim"), victims: ["f"], fake: () => ({}) });
});

test("like Windows: a mounted volume put in place of the parent (lstat shows a folder) stops the walk by its other identity", { skip: WIN }, async () => {
  await swapDuringRmtree({ ...queuedFiles, top: "t", swap: "t", at: 3, outside: (o) => fs.writeFileSync(path.join(o, "f"), "victim"), victims: ["f"],
    fake: (root) => ({ mounts: [path.join(root, "t")] }) });
});

test("like Windows: a parent swapped before a mount point inside the tree is removed (by rmdir) stops the walk; the empty folder behind the link stays", { skip: WIN }, async () => {
  await swapDuringRmtree({
    build: (d) => { fs.mkdirSync(path.join(d, "t")); fs.mkdirSync(path.join(d, "kept")); fs.symlinkSync(path.join(d, "kept"), path.join(d, "t", "ln"), "dir"); },
    top: "t", swap: "t", at: 1, outside: (o) => fs.mkdirSync(path.join(o, "ln")), victims: ["ln"], fake: (root) => ({ mounts: [path.join(root, "t", "ln")] }),
  });
});

test("rmtree: a folder that vanishes while its files are removed is skipped as before", async () => {
  await inTempAsync(async (dir) => {
    fs.mkdirSync(path.join(dir, "t", "sub"), { recursive: true });
    for (const n of ["sub/a", "sub/b"]) fs.writeFileSync(path.join(dir, "t", n), "");
    let calls = 0;
    await rootAt(dir).rmtree("t", () => { if (++calls === 1) fs.rmSync(path.join(dir, "t", "sub"), { recursive: true, force: true }); });
    assert.deepEqual(tree(dir), {});
  });
});

for (const which of ["same volume", "other volume"] as const) {
  test(`a mounted ${which}: a link for lstat and scandir; unlink, rmdir and rmtree take the mount point and never what the volume holds`, { skip: !WIN }, async (t) => {
    const info = await needPython(t);
    if (!info) return;
    usePython(info.executable);
    try {
      const id = volumeOf(which);
      for (const op of ["unlink", "rmdirEntry", "rmtree"] as const) {
        await withMountAsync(id, async (dir) => {
          const file = path.join(dir, "kept"); // beside the mount point, so on the mounted volume too when it is the same one
          fs.writeFileSync(file, "kept");
          const r = rootAt(path.dirname(dir));
          const at = path.join(fs.realpathSync.native(dir), "entry");
          assert.equal(r.lstat(at).kind, "link");
          assert.deepEqual(Object.fromEntries(r.scandir(path.dirname(at)).map((e) => [e.name, e.kind])), { entry: "link", kept: "file" });
          if (op === "rmtree") await assert.rejects(r.rmtree(at), { message: "Cannot call rmtree on a symbolic link" });
          else r[op](at);
          assert.equal(fs.existsSync(at), op === "rmtree");
          assert.equal(fs.readFileSync(file, "utf8"), "kept");
          fs.rmSync(file);
        });
      }
    } catch (e) {
      if (!(e instanceof NotProven)) throw e;
      t.skip(`not proven: ${e.message}`);
    }
  });
}

for (const which of ["same volume", "other volume"] as const) {
  test(`a mounted ${which} inside the root: no member leaves the root through it, not to a folder above the root and not to come back`, { skip: !WIN }, async (t) => {
    const info = await needPython(t);
    if (!info) return;
    usePython(info.executable);
    try {
      await withMountAsync(volumeOf(which), async (dir) => {
        const top = path.join(fs.realpathSync.native(dir), "above", "root");
        const at = (...n: string[]): string => path.join(top, ...n);
        const drive = fs.realpathSync.native(at("entry"));
        const own = which === "other volume" ? fs.mkdtempSync(path.join(drive, "pf-osprobe-")) : path.dirname(top);
        const kept = path.join(own, "kept");
        const inner = path.relative(drive, own);
        try {
          fs.writeFileSync(kept, "kept");
          fs.writeFileSync(at("plain"), "p");
          fs.symlinkSync(at("entry"), at("junction"), "junction");
          const r = rootAt(top);
          assert.equal(fs.readFileSync(at("entry", inner, "kept"), "utf8"), "kept", "the mounted volume is reached by this path");
          const paths = [path.join("entry", inner), path.join("entry", inner, "kept"), path.join("entry", inner, "new"), path.join("junction", inner), path.join("junction", inner, "kept"), path.join("ENTRY", inner, "kept")];
          if (which === "same volume") paths.push(path.join("entry", inner, "root"), path.join("entry", inner, "root", "plain"), path.join("junction", inner, "root", "plain"));
          // Node's own recursive delete is not tried on a folder that holds the mount point; it resolves the path as `remove` does.
          await refusedOn(r, paths, which === "other volume" ? undefined : Object.keys(membersOn(r, ".")).filter((n) => n !== "remove recursive"));
          await refusedOn(r, ["entry\\..\\plain"], NO_TARGET);
          if (which === "same volume") {
            for (let up = path.dirname(dir); up !== path.dirname(up); up = path.dirname(up)) await refusedOn(r, [path.join("entry", path.relative(drive, fs.realpathSync.native(up)))], LOOKS);
          }
          await refusedOn(r, ["entry"], ["readdir", "scandir", "exists", "isDir", "realpath", "writeFile"]);
          assert.equal(r.lstat("entry").kind, "link");
          assert.equal(r.entryExists("entry"), true);
          assert.deepEqual(Object.fromEntries(r.scandir(".").map((e) => [e.name, e.kind])), { entry: "link", junction: "link", plain: "file" });
          await assert.rejects(r.rmtree("entry"), { message: "Cannot call rmtree on a symbolic link" });
          r.unlink("entry");
          assert.deepEqual([r.entryExists("entry"), fs.readFileSync(kept, "utf8"), r.readFile("plain").toString()], [false, "kept", "p"]);
        } finally {
          fs.rmSync(kept, { force: true });
          if (which === "other volume") fs.rmdirSync(own);
          fs.rmSync(at("plain"), { force: true });
          if (fs.lstatSync(at("junction"), { throwIfNoEntry: false })) fs.rmdirSync(at("junction"));
        }
      }, path.join("above", "root"));
    } catch (e) {
      notProven(t, e);
    }
  });
}

test("a disk of the test's own, with and without a drive letter: no member reaches it through a mount point, a recursive delete takes the mount point only", { skip: !WIN }, async (t) => {
  const info = await needPython(t);
  if (!info) return;
  usePython(info.executable);
  const realOf = (p: string): string | null => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return null;
    }
  };
  try {
    await withOwnDisk(async ({ volume, drive, hide }) => {
      fs.mkdirSync(path.join(drive, "folder"));
      fs.writeFileSync(path.join(drive, "folder", "kept"), "kept");
      for (const letter of [true, false]) {
        if (!letter) hide();
        for (const op of ["remove", "rmtree"] as const) {
          await withMountAsync(volume, async (dir) => {
            const above = path.join(fs.realpathSync.native(dir), "above");
            const at = (...n: string[]): string => path.join(above, "root", ...n);
            fs.writeFileSync(at("plain"), "p");
            fs.symlinkSync(`${volume}folder`, at("by-volume-name"), "dir");
            for (const n of ["entry/folder", "by-volume-name"]) assert.equal(fs.readFileSync(at(n, "kept"), "utf8"), "kept", n);
            const r = rootAt(at());
            assert.equal(r.lstat("entry").kind, "link");
            const real = realOf(at("entry"));
            t.diagnostic(`real path of a mounted volume ${letter ? "with" : "without"} a drive letter: ${real === null ? "none" : path.relative(at(), real) === "entry" ? "the mount point itself" : "elsewhere"}`);
            // Windows may name the mount point itself as the place of a volume without a letter: then the volume lies inside the root, as a mount does on POSIX.
            if (real !== null && path.relative(at(), real) === "entry") assert.equal(r.readFile("entry/folder/kept").toString(), "kept");
            else await refusedOn(r, ["entry\\folder", "entry\\folder\\kept", "entry\\folder\\new"]);
            // The root is the whole drive here: only the volume tells inside from outside.
            const linked = realOf(at("by-volume-name"));
            const wide = rootAt(path.parse(above).root);
            if (linked === null || path.parse(linked).root.toLowerCase() !== path.parse(above).root.toLowerCase()) await refusedOn(wide, [at("by-volume-name", "kept"), at("entry", "folder", "kept")], [...LOOKS, "readFile"]);
            if (op === "remove") rootAt(above).remove("root", { recursive: true });
            else await rootAt(above).rmtree("root");
            assert.equal(fs.existsSync(at()), false);
          }, path.join("above", "root"));
          await withMountAsync(volume, async (dir) => assert.equal(fs.readFileSync(path.join(dir, "entry", "folder", "kept"), "utf8"), "kept", `${op}: the file on the volume stays`));
        }
      }
    });
  } catch (e) {
    notProven(t, e);
  }
});

test("like Windows: a mount of the root's own volume leads neither above the root nor back into it", { skip: WIN }, async () => {
  await mountedFake(() => "/", async (dir, at) => {
    fs.symlinkSync("mnt", at("junction"), "dir");
    const before = tree(dir);
    await likeWindows({ mounts: [at("mnt")] }, async () => {
      const r = rootAt(at());
      const inner = path.relative("/", dir);
      for (const m of ["mnt", "junction"]) await refusedOn(r, ["above", "above/new", "above/root", "above/root/plain", "above/root/new", "volume/kept"].map((n) => path.join(m, inner, n)));
      await refusedOn(r, ["mnt/../plain"], NO_TARGET);
      for (let up = path.dirname(dir); up !== "/"; up = path.dirname(up)) await refusedOn(r, [path.join("mnt", path.relative("/", up))], LOOKS);
      assert.equal(r.lstat("mnt").kind, "link");
      assert.equal(r.entryExists("mnt"), true);
      assert.equal(r.scandir(".").find((e) => e.name === "mnt")!.kind, "link");
      await assert.rejects(r.rmtree("mnt"), { message: "Cannot call rmtree on a symbolic link" });
      assert.equal(r.readFile("plain").toString(), "p");
    });
    assert.deepEqual(tree(dir), before);
  });
});

test("like Windows: a mount whose place the system does not tell is refused, also by another spelling and where its folder cannot be listed", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    fs.symlinkSync("mnt", at("junction"), "dir");
    const before = tree(dir);
    const other = [at("MNT~1"), at("Mnt")]; // the short name is known by the file id only
    const made = other.filter((n) => !fs.existsSync(n)); // a file system that ignores case has the second one already
    for (const n of made) fs.symlinkSync(path.join(dir, "volume"), n, "dir");
    const names = ["mnt", "junction", "MNT~1", "Mnt"];
    const { readdirSync } = nodeFs;
    for (const closed of [[], [at()]]) {
      await likeWindows({ mounts: [at("mnt"), ...other], lost: [at("mnt"), ...other], closed }, async () => {
        const fakeList = nodeFs.readdirSync;
        // The listing has the one real name.
        Object.assign(nodeFs, { readdirSync: (...a: Parameters<typeof readdirSync>) => (fakeList(...a) as unknown as fs.Dirent[]).filter((e) => !["MNT~1", "Mnt"].includes(e.name)) });
        syncBuiltinESMExports();
        const r = rootAt(at());
        await refusedOn(r, names.flatMap((n) => [`${n}/kept`, `${n}/new`]));
        assert.equal(r.entryExists("mnt"), true);
        if (closed.length === 0) assert.equal(r.lstat("mnt").kind, "link");
      });
    }
    for (const n of made) fs.unlinkSync(n);
    assert.deepEqual(tree(dir), before);
  });
});

test("like Windows: a link by volume name is followed by the system's answer, also when the root is the whole drive", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (_dir, at) => {
    fs.symlinkSync("\\??\\Volume{1}\\folder", at("by-volume-name"), "dir");
    await likeWindows({}, async () => {
      for (const r of [rootAt(at()), rootAt("/")]) {
        await refusedOn(r, [at("by-volume-name", "kept")], [...LOOKS, "readFile"]);
        assert.equal(r.lstat(at("by-volume-name")).kind, "link");
      }
    });
  });
});

test("like Windows: a link that may not be looked at is refused as a way and taken as an entry; a new file is never made behind it", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    fs.symlinkSync(path.join(dir, "volume", "new"), at("dangling"), "file");
    for (const code of ["EPERM", "EACCES"]) {
      await likeWindows({ denied: { [at("mnt")]: code, [at("dangling")]: code }, lost: [at("mnt"), at("dangling")] }, async () => {
        const r = rootAt(at());
        await refusedOn(r, ["mnt/kept", "mnt/new"]);
        assert.equal(r.lstat("mnt").kind, "link");
        assert.deepEqual([r.entryExists("mnt"), r.entryExists("dangling"), r.entryExists("missing")], [true, true, false]);
        assert.throws(() => r.copyExclusive("plain", "dangling"), { code: "EEXIST" });
        assert.throws(() => r.renameEntry("plain", "dangling"), { code: "EEXIST" });
      });
    }
    assert.deepEqual(fs.readdirSync(path.join(dir, "volume")), ["kept"]);
  });
});

test("like Windows: a marked folder that stays inside the root and a plain folder without a real path work; the parent is listed only without a real path", { skip: WIN }, async () => {
  await mountedFake(() => "cloud", async (_dir, at) => {
    fs.mkdirSync(at("cloud"));
    fs.mkdirSync(at("folder"));
    for (const n of ["cloud", "folder"]) fs.writeFileSync(at(n, "file"), n);
    await likeWindows({ mounts: [at("mnt")], lost: [at("folder")] }, (listed) => {
      const r = rootAt(at());
      assert.equal(r.readFile("mnt/file").toString(), "cloud");
      r.writeFile("mnt/new", "n");
      assert.equal(r.realpath("mnt/new"), at("cloud", "new"));
      assert.equal(r.exists("missing/new"), false);
      assert.deepEqual(listed, []);
      assert.equal(r.readFile("folder/file").toString(), "folder");
      assert.equal(r.realpath("folder/file"), at("folder", "file"));
      r.unlink("folder/file");
    });
    // A folder that is not open to us, in one that is not either: a missing answer, no refusal.
    await likeWindows({ denied: { [at("folder")]: "EPERM" }, lost: [at("folder")], closed: [at()] }, () => assert.equal(rootAt(at()).exists("folder/file"), false));
  });
});

test("the root itself is looked at without a listing of the folder it lies in", async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    fs.mkdirSync(path.join(dir, "root"));
    await likeWindows({ closed: [dir] }, async (listed) => {
      const r = rootAt(path.join(dir, "root"));
      for (const p of [".", r.root, ...(WIN ? [r.root.toUpperCase()] : [])]) {
        assert.equal(r.lstat(p).kind, "dir", p);
        assert.equal(r.entryExists(p), true, p);
      }
      await r.rmtree(r.root);
      assert.ok(!listed.includes(dir), "the folder above was not listed");
    });
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

for (const [op, code] of [["unlink", "os.unlink"], ["rmdirEntry", "os.rmdir"], ["rmtree", "shutil.rmtree"]] as const) {
  if (!WIN) same(`${op} of "."`, (d) => make(d, "file", "file"), (r) => r[op]("."), `${code}(".")`);
  for (const full of [true, false]) {
    test(`as Python: ${op} of the root by its full path, ${full ? "with a file inside" : "empty"}`, async (t) => {
      const info = await needPython(t);
      if (!info) return;
      usePython(info.executable);
      const side = (act: (dir: string) => unknown): Promise<Json> => inTempAsync(async (dir) => {
        fs.mkdirSync(path.join(dir, "root"));
        if (full) fs.writeFileSync(path.join(dir, "root", "file"), "file");
        return { code: await act(dir), after: tree(dir) };
      });
      const theirs = await side((dir) => py(dir, `import shutil\nout(attempt(lambda: ${code}(os.path.abspath("root"))))`).code);
      assert.deepEqual(await side((dir) => codeAfter(() => { const r = rootAt(path.join(dir, "root")); return r[op](r.root); })), theirs);
      // On Windows "." is the same path; Python's own "." is its current folder there, which no process can delete.
      if (WIN) assert.deepEqual(await side((dir) => codeAfter(() => rootAt(path.join(dir, "root"))[op]("."))), theirs);
    });
  }
}

test("scandir and rmtree: an entry without a mark that cannot be looked at is EACCES, never a TypeError", async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    fs.mkdirSync(path.join(dir, "sub"));
    const blocked = path.join(dir, "sub", "blocked");
    fs.writeFileSync(blocked, "b");
    for (const code of ["EACCES", "EPERM"]) {
      await likeWindows({ denied: { [blocked]: code } }, async () => {
        const r = rootAt(dir);
        assert.throws(() => r.scandir("sub"), { code: "EACCES" });
        await assert.rejects(r.rmtree("sub"), { code: "EACCES" });
      });
    }
    assert.deepEqual(tree(dir), { sub: "folder", "sub/blocked": "file with b" });
  });
});

test("entries whose access list is empty: no crash, no way through a junction, no file behind a dangling link", { skip: !WIN }, async (t) => {
  const info = await needPython(t);
  if (!info) return;
  usePython(info.executable);
  const icacls = (p: string, ...args: string[]): void => {
    const r = spawnSync("icacls", [p, ...args, "/L"], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new NotProven(`icacls exit ${r.status}: ${r.error?.message ?? r.stderr}`);
  };
  const blocked = (dir: string): string => path.join(dir, "sub", "blocked");
  const side = (act: (dir: string) => unknown): Promise<unknown> => inTempAsync(async (dir) => {
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(blocked(dir), "b");
    icacls(blocked(dir), "/inheritance:r");
    try {
      return await act(dir);
    } finally {
      if (fs.existsSync(path.join(dir, "sub")) && fs.readdirSync(path.join(dir, "sub")).length > 0) icacls(blocked(dir), "/reset");
    }
  });
  try {
    for (const [name, mine, code] of [
      ["scandir", (r: Root) => r.scandir("sub"), `[e.stat(follow_symlinks=False) for e in os.scandir("sub")]`],
      ["rmtree", (r: Root) => r.rmtree("sub"), `shutil.rmtree("sub")`],
    ] as const) {
      const ours = await side((dir) => codeAfter(() => mine(rootAt(dir))));
      const theirs = await side((dir) => py(dir, `import shutil\nout(attempt(lambda: ${code}))`).code);
      t.diagnostic(`${name} with an entry that has an empty access list: file root ${String(ours)}, Python ${String(theirs)}`);
      assert.ok(ours === null || ours === "EACCES", `${name}: ${String(ours)}`); // to refuse where Python goes on is accepted
    }
    await inTempAsync(async (dir) => {
      const made = escape(t, dir);
      if (!made) throw new NotProven("no right to create a link");
      const { r, outside } = made;
      fs.writeFileSync(path.join(r.root, "plain"), "p");
      const links = ["src", "newdst"].map((n) => path.join(r.root, n));
      for (const l of links) icacls(l, "/inheritance:r");
      try {
        await refusedOn(r, ["src\\secret", "src\\new"]);
        assert.throws(() => r.copyExclusive("plain", "newdst"), { code: "EEXIST" });
      } finally {
        for (const l of links) icacls(l, "/reset");
      }
      assert.deepEqual(tree(outside), { secret: "file with s" });
    });
  } catch (e) {
    notProven(t, e);
  }
});

test("Windows lstat does not match an unlisted name to the same inode on another volume", async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const unlisted = path.join(dir, "unlisted");
    const other = path.join(dir, "other-volume");
    fs.mkdirSync(unlisted);
    fs.mkdirSync(other);
    const { ino, dev } = fs.lstatSync(unlisted, { bigint: true });
    await likeWindows({ unlisted: [unlisted] }, () => {
      const { lstatSync } = nodeFs;
      Object.assign(nodeFs, { lstatSync: (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
        // A mounted volume can supply the same inode number but from a different device.
        if (String(p) === other && opts?.bigint) return Object.assign(lstatSync(p, { bigint: true }), { ino, dev: dev + 1n });
        return lstatSync(p, opts);
      } });
      syncBuiltinESMExports();
      assert.throws(() => rootAt(dir).lstat("unlisted"), { code: "ENOENT" });
    });
  });
});

test("lstat and scandir: kind, size and the link mark as Python's lstat and safe_ops.is_link", async (t) => {
  const info = await needPython(t);
  if (!info) return;
  usePython(info.executable);
  for (const kind of [...KINDS, "fifo", "socket"] as const) {
    if (WIN ? kind === "fifo" || kind === "socket" : kind === "junction" || kind.startsWith("marked")) continue;
    inTemp((dir) => {
      make(dir, "entry", kind);
      const r = rootAt(dir);
      const st = r.lstat("entry");
      const theirs = py(dir, `${PY_KIND}
import safe_ops
st = os.lstat("entry")
out({"kind": "link" if safe_ops.is_link("entry") else kind(st.st_mode), "size": st.st_size, "mode": stat.S_IMODE(st.st_mode), "mtime": str(st.st_mtime_ns)})`);
      assert.equal(st.kind === "dir" ? "folder" : st.kind, theirs.kind, kind);
      assert.equal(r.entryExists("entry"), true, kind);
      assert.deepEqual(r.scandir(".").find((e) => e.name === "entry"), { name: "entry", ...st }, kind);
      if (st.kind === "file") assert.deepEqual([st.size, String(st.mtimeNs)], [theirs.size, theirs.mtime]);
      if (!WIN) assert.equal(st.mode, theirs.mode, kind);
    });
  }
  inTemp((dir) => {
    const r = rootAt(dir);
    r.mkdirExclusive("private", 0o700);
    if (!WIN) assert.equal(r.lstat("private").mode, 0o700);
    assert.throws(() => r.lstat("missing"), { code: "ENOENT" });
    assert.throws(() => r.scandir("missing"), { code: "ENOENT" });
    assert.equal(r.entryExists("missing"), false);
    assert.equal(r.entryExists("nul\0byte"), false);
  });
});

test("copyExclusive: bytes, mode and times; over the budget the copy is removed and the source stays", () => {
  inTemp((dir) => {
    const effects: Effect[] = [];
    const r = rootAt(dir, (e) => effects.push(e));
    const data = Buffer.alloc(2.5 * 1024 * 1024, "xy\xff");
    fs.writeFileSync(path.join(dir, "src"), data);
    fs.utimesSync(path.join(dir, "src"), 1500000000, 1400000000);
    if (!WIN) fs.chmodSync(path.join(dir, "src"), 0o640);
    assert.equal(r.copyExclusive("src", "dst", data.length), data.length);
    assert.ok(fs.readFileSync(path.join(dir, "dst")).equals(data));
    assert.equal(r.lstat("dst").mode, r.lstat("src").mode);
    assert.equal(r.lstat("dst").mtimeNs, 1400000000n * 1_000_000_000n);
    assert.throws(() => r.copyExclusive("src", "over", data.length - 1), { name: "SizeCapError" });
    assert.deepEqual(fs.readdirSync(dir).sort(), ["dst", "src"]);
    const base = r.root;
    assert.deepEqual(effects.map((e) => ("path" in e ? `${e.op} ${path.relative(base, e.path)}` : e.op)), ["write dst", "write over", "remove over"]);
    assert.ok(effects[0]!.op === "write" && blobBytes(effects[0]!.blob).equals(data));
  });
});

test("copyExclusive: a failure after the create removes the copy and reports the first error", () => {
  inTemp((dir) => {
    fs.writeFileSync(path.join(dir, "src"), "x");
    const r = rootAt(dir);
    r.copyStat = () => { throw new Error("no times"); };
    assert.throws(() => r.copyExclusive("src", "dst"), { message: "no times" });
    assert.deepEqual(fs.readdirSync(dir), ["src"]);
    r.copyStat = () => { fs.unlinkSync(path.join(dir, "dst")); throw new Error("no times"); };
    assert.throws(() => r.copyExclusive("src", "dst"), { message: "no times" }, "the failing removal does not hide it");
  });
});

test("writeTempExclusive: a new file with mode 0600 beside the target; a failed write leaves nothing", () => {
  inTemp((dir) => {
    const effects: Effect[] = [];
    const r = rootAt(dir, (e) => effects.push(e));
    const a = r.writeTempExclusive(r.root, ".t-", ".json", "é\n");
    const b = r.writeTempExclusive(r.root, ".t-", ".json", Buffer.from([0xff]));
    assert.notEqual(a, b);
    assert.match(path.basename(a), /^\.t-[a-z0-9_]{8}\.json$/);
    assert.equal(fs.readFileSync(a, "utf8"), "é\n");
    if (!WIN) assert.equal(r.lstat(a).mode, 0o600);
    assert.deepEqual(effects, [{ op: "write", path: a, blob: "é\n" }, { op: "write", path: b, blob: { b64: "/w==" } }]);
    assert.throws(() => r.writeTempExclusive("missing", ".t-", ".json", ""), { code: "ENOENT" });
    assert.throws(() => r.writeTempExclusive(r.root, ".t-", ".json", { length: 3 } as never), { code: "ERR_INVALID_ARG_TYPE" });
    assert.equal(fs.readdirSync(dir).length, 2);
  });
});

/** root/ with links (and on Windows junctions) to outside/, which holds one file. */
function escape(t: TestContext, dir: string): { r: Root; outside: string } | null {
  fs.mkdirSync(path.join(dir, "root", "wt"), { recursive: true });
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret"), "s");
  const at = (n: string): string => path.join(dir, "root", n);
  try {
    for (const n of ["src", "dst", "wt/.git", "wt/cache"]) fs.symlinkSync(outside, at(n), WIN ? "junction" : "dir");
    for (const n of ["filesrc", "filedst"]) fs.symlinkSync(path.join(outside, "secret"), at(n), "file");
    fs.symlinkSync(path.join(outside, "new"), at("newdst"), "file");
  } catch (e) {
    if (codeOf(e) !== "EPERM") throw e;
    t.skip("not proven: no right to create a link");
    return null;
  }
  return { r: rootAt(at("")), outside };
}

test("a link or junction out of the root, as src, dst, .git and disposable path: the entry is handled, its target never", async (t) => {
  await inTempAsync(async (dir) => {
    const made = escape(t, dir);
    if (!made) return;
    const { r, outside } = made;
    const intact = (): void => assert.deepEqual(tree(outside), { secret: "file with s" });
    for (const n of ["src", "dst", "wt/.git", "wt/cache", "filesrc"]) {
      assert.equal(r.lstat(n).kind, "link", n);
      assert.equal(r.entryExists(n), true, n);
      // what stays unchanged for the other ports
      assert.throws(() => r.lexists!(n), /outside the sandbox/);
    }
    fs.writeFileSync(path.join(r.root, "plain"), "p");
    for (const dst of ["filedst", "newdst", "dst"]) {
      assert.throws(() => r.link("plain", dst), { code: "EEXIST" }, dst);
      assert.throws(() => r.copyExclusive("plain", dst), { code: "EEXIST" }, dst);
      assert.throws(() => r.mkdirExclusive(dst), { code: "EEXIST" }, dst);
    }
    assert.throws(() => r.copyExclusive("filesrc", "copy"), WIN ? /outside the sandbox/ : { code: "ELOOP" });
    assert.throws(() => r.copyStat("plain", "filedst"), /outside the sandbox/);
    for (const inner of ["src/secret", "wt/cache/secret"]) {
      for (const f of [() => r.lstat(inner), () => r.unlink(inner), () => r.renameEntry(inner, "x"), () => r.renameEntry("plain", inner), () => r.link("plain", inner), () => r.copyExclusive(inner, "x"),
        () => r.mkdirExclusive(inner), () => r.rmdirEntry(inner), () => r.scandir(path.dirname(inner)), () => r.entryExists(inner), () => r.writeTempExclusive(path.dirname(inner), "a", "b", "")]) {
        assert.throws(f, /outside the sandbox/);
      }
      await assert.rejects(r.rmtree(inner), /outside the sandbox/);
    }
    r.renameEntry("src", "moved");
    assert.equal(r.lstat("moved").kind, "link");
    await assert.rejects(r.rmtree("wt/cache"), { message: "Cannot call rmtree on a symbolic link" });
    r.unlink("wt/cache");
    r.unlink("filesrc");
    intact();
    await r.rmtree("wt"); // holds .git, a link out of the root
    assert.equal(r.entryExists("wt"), false);
    intact();
  });
});

test("no member reaches the target of a link out of the root, whether its system call follows the last link or not", async (t) => {
  await inTempAsync(async (dir) => {
    const made = escape(t, dir);
    if (!made) return;
    const { r, outside } = made;
    const secret = path.join(outside, "secret");
    fs.utimesSync(secret, 1500000000, 1400000000);
    const facts = (): Json => {
      const { mode, nlink, mtimeMs } = fs.statSync(secret);
      return { entries: tree(outside), mode, nlink, mtimeMs };
    };
    const before = facts();
    const refused = (what: string, f: () => unknown): void => {
      assert.throws(f, /outside the sandbox/, what);
      assert.deepEqual(facts(), before, what);
    };
    fs.writeFileSync(path.join(r.root, "plain"), "p");
    if (!WIN) fs.chmodSync(path.join(r.root, "plain"), 0o600);
    fs.symlinkSync("filesrc", path.join(r.root, "chain"), "file");
    for (const from of ["filesrc", "chain", "newdst"]) {
      refused(`link ${from}`, () => r.link(from, "hard"));
      assert.equal(r.entryExists("hard"), false, from);
      refused(`copyStat from ${from}`, () => r.copyStat(from, "plain"));
      refused(`copyStat to ${from}`, () => r.copyStat("plain", from));
      refused(`copyTimes from ${from}`, () => r.copyTimes!(from, "plain"));
      refused(`copyTimes to ${from}`, () => r.copyTimes!("plain", from));
    }
    r.copyTimes!("plain", "filesrc", { followSymlinks: false }); // the times of the link itself
    assert.deepEqual(facts(), before);
    refused("scandir", () => r.scandir("src"));
    // A trailing separator makes the system follow the last link in every call.
    for (const p of ["src/", "newdst/"]) {
      for (const [name, f] of Object.entries({
        lstat: () => r.lstat(p), entryExists: () => r.entryExists(p), link: () => r.link(p, "x"), linkTo: () => r.link("plain", p), renameEntry: () => r.renameEntry(p, "x"), renameTo: () => r.renameEntry("plain", p),
        unlink: () => r.unlink(p), rmdirEntry: () => r.rmdirEntry(p), mkdirExclusive: () => r.mkdirExclusive(p), copyExclusive: () => r.copyExclusive(p, "x"), copyTo: () => r.copyExclusive("plain", p),
        writeTempExclusive: () => r.writeTempExclusive(p, "a", "b", ""),
      })) refused(`${name} ${p}`, f);
      await assert.rejects(r.rmtree(p), /outside the sandbox/);
      assert.deepEqual(facts(), before, `rmtree ${p}`);
    }
    // The fallbacks of fsroot-compat.ts use the older members, which check the target as well.
    const old = { ...r, entryExists: undefined, renameEntry: undefined, unlink: undefined, rmdirEntry: undefined, mkdirExclusive: undefined } as unknown as compat.CompatRoot;
    for (const n of ["filesrc", "src"]) {
      for (const [name, f] of Object.entries({
        entryExists: () => compat.entryExists(old, n), renameEntry: () => compat.renameEntry(old, n, "x"), renameTo: () => compat.renameEntry(old, "plain", n), unlink: () => compat.unlink(old, n), rmdirEntry: () => compat.rmdirEntry(old, n),
      })) refused(`fallback ${name} ${n}`, f);
    }
    assert.throws(() => compat.mkdirExclusive(old, "newdst"), { code: "EEXIST" });
    // renaming onto a link and removing one take the entry
    if (!WIN) r.renameEntry("plain", "filedst");
    r.unlink("filesrc");
    assert.deepEqual(facts(), before);
  });
});

test("writeTempExclusive: a dangling link out of the root at the random name is passed over, its target never made", (t) => {
  inTemp((dir) => {
    const made = escape(t, dir);
    if (!made) return;
    const { r, outside } = made;
    fs.symlinkSync(path.join(outside, "new"), path.join(r.root, ".t-aaaaaaaa.json"), "file");
    const { randomInt } = nodeCrypto;
    let calls = 0;
    Object.assign(nodeCrypto, { randomInt: () => (calls++ < 8 ? 0 : 1) });
    syncBuiltinESMExports();
    try {
      assert.equal(path.basename(r.writeTempExclusive(".", ".t-", ".json", "text")), ".t-bbbbbbbb.json");
    } finally {
      Object.assign(nodeCrypto, { randomInt });
      syncBuiltinESMExports();
    }
    assert.deepEqual(tree(outside), { secret: "file with s" });
  });
});

test("a name that is not UTF-8 is listed, moved and deleted by its bytes", { skip: process.platform !== "linux" }, async () => {
  await inTempAsync(async (dir) => {
    const raw = Buffer.concat([Buffer.from(`${dir}/t/`), Buffer.from([0x61, 0xff])]);
    fs.mkdirSync(path.join(dir, "t"));
    fs.writeFileSync(raw, "x");
    const r = rootAt(dir);
    assert.deepEqual(r.scandir("t").map((e) => [e.name, e.kind]), [["a\udcff", "file"]]);
    r.renameEntry("t/a\udcff", "t/b\udcff");
    assert.equal(r.entryExists("t/b\udcff"), true);
    await r.rmtree("t");
    assert.equal(r.entryExists("t"), false);
  });
});

test("compat: with the members they are used; without them the older member with the same meaning, else a refusal that names the operation", async () => {
  await inTempAsync(async (dir) => {
    const full = rootAt(dir);
    const names = ["lstat", "readChecked", "scandir", "scanNames", "entryExists", "link", "renameEntry", "unlink", "rmdirEntry", "mkdirExclusive", "copyExclusive", "copyStat", "writeTempExclusive", "rmtree"] as const satisfies readonly (keyof EntryOps)[];
    const bare: Record<string, unknown> = { ...full };
    for (const n of names) {
      assert.equal(typeof full[n], "function", n);
      delete bare[n];
    }
    for (const r of [full, bare as unknown as compat.CompatRoot]) {
      compat.mkdirExclusive(r, "d");
      assert.throws(() => compat.mkdirExclusive(r, "d"), { code: "EEXIST" });
      compat.renameEntry(r, "d", "e");
      assert.deepEqual([compat.entryExists(r, "d"), compat.entryExists(r, "e")], [false, true]);
      compat.rmdirEntry(r, "e");
      full.writeFile("f", "");
      compat.unlink(r, "f");
      assert.equal(compat.entryExists(r, "f"), false);
    }
    full.writeFile("a", "1");
    compat.link(full, "a", "b");
    compat.copyExclusive(full, "a", "c");
    compat.copyStat(full, "a", "c");
    assert.equal(compat.lstat(full, "c").size, 1);
    assert.equal(compat.scandir(full, ".").length, 3);
    assert.deepEqual(compat.scanNames(full, ".").sort((x, y) => (x.name < y.name ? -1 : 1)), ["a", "b", "c"].map((name) => ({ name, dir: false, file: true })));
    compat.writeTempExclusive(full, full.root, "t", "u", "");
    full.mkdir("tree");
    await compat.rmtree(full, "tree");
    const b = bare as unknown as compat.CompatRoot;
    for (const f of [() => compat.lstat(b, "a"), () => compat.scandir(b, "."), () => compat.scanNames(b, "."), () => compat.link(b, "a", "z"), () => compat.copyExclusive(b, "a", "z"), () => compat.copyStat(b, "a", "c"),
      () => compat.writeTempExclusive(b, ".", "t", "u", "")]) assert.throws(f, /^Error: file root cannot /);
    await assert.rejects(compat.rmtree(b, "a"), /file root cannot /);
    assert.throws(() => compat.link(b, "a", "../z"), /outside the sandbox/);
  });
});
