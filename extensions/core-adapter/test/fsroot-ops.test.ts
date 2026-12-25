// The entry members of FileRoot (fsroot-ops.ts): each one beside the Python call it stands for, on equal folders of the running OS, then the
// sandbox rules (a link out of the root is an entry, never its target) and the fallbacks of fsroot-compat.ts.
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import * as compat from "../fsroot-compat.ts";
import type { EntryOps } from "../fsroot-ops.ts";
import { blobBytes, createFileRoot, type Effect, type FileRoot } from "../paritykit.ts";
import { needPython } from "./_parity.ts";
import { codeOf, inTemp, inTempAsync, make, NotProven, PY_KIND, py, tree, usePython, volumeOf, WIN, withMountAsync, type Json, type Kind } from "./_oskinds.ts";

type Root = FileRoot & EntryOps;
const rootAt = (dir: string, onEffect?: (e: Effect) => void): Root => createFileRoot(dir, { cwd: fs.realpathSync.native(dir), onEffect }) as Root;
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
    const names = ["lstat", "scandir", "entryExists", "link", "renameEntry", "unlink", "rmdirEntry", "mkdirExclusive", "copyExclusive", "copyStat", "writeTempExclusive", "rmtree"] as const satisfies readonly (keyof EntryOps)[];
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
    compat.writeTempExclusive(full, full.root, "t", "u", "");
    full.mkdir("tree");
    await compat.rmtree(full, "tree");
    const b = bare as unknown as compat.CompatRoot;
    for (const f of [() => compat.lstat(b, "a"), () => compat.scandir(b, "."), () => compat.link(b, "a", "z"), () => compat.copyExclusive(b, "a", "z"), () => compat.copyStat(b, "a", "c"),
      () => compat.writeTempExclusive(b, ".", "t", "u", "")]) assert.throws(f, /^Error: file root cannot /);
    await assert.rejects(compat.rmtree(b, "a"), /file root cannot /);
    assert.throws(() => compat.link(b, "a", "../z"), /outside the sandbox/);
  });
});
