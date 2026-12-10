// Tests of FileRoot.isDir / FileRoot.lexists (paritykit.ts) and of fsroot-compat.ts (realpath, isFile, isDir, lexists with and without root members).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { isDir, isFile, lexists, realpath, type CompatRoot } from "../fsroot-compat.ts";
import { createFileRoot } from "../paritykit.ts";
import { needPython } from "./_parity.ts";
import { pyBatch } from "./_parity-fuzz.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

/** A sandbox with a file, a directory, a symlink to each, a broken symlink, a relative link chain and a link out of the root. */
function fixture() {
  const outer = fs.realpathSync.native(mkTestTmp("fsroot-compat-"));
  const base = path.join(outer, "root");
  fs.mkdirSync(path.join(base, "d", "sub"), { recursive: true });
  fs.writeFileSync(path.join(base, "f.txt"), "x");
  fs.writeFileSync(path.join(outer, "secret"), "s");
  if (process.platform !== "win32") {
    fs.symlinkSync("f.txt", path.join(base, "lf"));
    fs.symlinkSync("d", path.join(base, "ld"));
    fs.symlinkSync("nowhere", path.join(base, "broken"));
    fs.symlinkSync("../ld/sub", path.join(base, "d", "up"));
    fs.symlinkSync(path.join(outer, "secret"), path.join(base, "out"));
  }
  return { outer, base, done: () => rmTestTmp(outer) };
}

/** A root that has none of the optional members (as a root built elsewhere might). */
function bare(root: CompatRoot): CompatRoot {
  const rest: Record<string, unknown> = { ...root };
  delete rest.isDir;
  delete rest.lexists;
  return rest as unknown as CompatRoot;
}

test("FileRoot.isDir: directories and links to them are true; files, missing paths and broken links are false; a path outside the root throws", () => {
  const f = fixture();
  try {
    const root = createFileRoot(f.base, { cwd: f.base });
    assert.equal(root.isDir!("d"), true);
    assert.equal(root.isDir!("d/sub"), true);
    assert.equal(root.isDir!("f.txt"), false);
    assert.equal(root.isDir!("nope"), false);
    assert.equal(root.isDir!("f.txt/x"), false);
    if (process.platform !== "win32") {
      assert.equal(root.isDir!("ld"), true);
      assert.equal(root.isDir!("lf"), false);
      assert.equal(root.isDir!("broken"), false);
      assert.throws(() => root.isDir!("out"), /outside the sandbox/);
    }
    assert.throws(() => root.isDir!(".."), /outside the sandbox/);
  } finally {
    f.done();
  }
});

test("FileRoot.lexists: a broken link exists; a missing path does not; a path outside the root throws", () => {
  const f = fixture();
  try {
    const root = createFileRoot(f.base, { cwd: f.base });
    assert.equal(root.lexists!("f.txt"), true);
    assert.equal(root.lexists!("d"), true);
    assert.equal(root.lexists!("nope"), false);
    if (process.platform !== "win32") {
      assert.equal(root.lexists!("broken"), true);
      assert.equal(root.exists("broken"), false);
      assert.throws(() => root.lexists!("out"), /outside the sandbox/);
    }
    assert.throws(() => root.lexists!("../x"), /outside the sandbox/);
  } finally {
    f.done();
  }
});

test("compat helpers give the same answers with the root's members and with the fallbacks (lexists: documented gap on broken links)", () => {
  const f = fixture();
  try {
    const root = createFileRoot(f.base, { cwd: f.base });
    const fallback = bare(root);
    for (const p of ["f.txt", "d", "d/sub", "nope", "f.txt/x", "."]) {
      assert.equal(isDir(root, p), isDir(fallback, p), `isDir ${p}`);
      assert.equal(isFile(root, p), isFile(fallback, p), `isFile ${p}`);
      assert.equal(lexists(root, p), lexists(fallback, p), `lexists ${p}`);
    }
    assert.equal(isFile(root, "f.txt"), true);
    assert.equal(isFile(root, "d"), false);
    assert.equal(isDir(fallback, "d"), true);
    if (process.platform !== "win32") {
      assert.equal(isFile(root, "lf"), true);
      assert.equal(lexists(root, "broken"), true);
      assert.equal(lexists(fallback, "broken"), false);
      assert.throws(() => isFile(fallback, "out"), /outside the sandbox/);
    }
  } finally {
    f.done();
  }
});

test("compat helpers use a member of the root when it has one (step 05's realpath and isFile)", () => {
  const f = fixture();
  try {
    const root = createFileRoot(f.base, { cwd: f.base });
    const stub: CompatRoot = { ...root, realpath: (p) => `rp:${p}`, isFile: (p) => p === "yes" };
    assert.equal(realpath(stub, "a/b"), "rp:a/b");
    assert.equal(isFile(stub, "yes"), true);
    assert.equal(isFile(stub, "f.txt"), false);
  } finally {
    f.done();
  }
});

test("realpath fallback: resolves links of the existing prefix, keeps a missing rest, applies .. to the resolved path", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    const root = createFileRoot(f.base, { cwd: f.base });
    const r = (p: string): string => realpath(root, p);
    assert.equal(r("f.txt"), path.join(f.base, "f.txt"));
    assert.equal(r("lf"), path.join(f.base, "f.txt"));
    assert.equal(r("ld/sub"), path.join(f.base, "d", "sub"));
    assert.equal(r("d/up/.."), path.join(f.base, "d"));
    assert.equal(r("ld/missing/x/../y"), path.join(f.base, "d", "missing", "y"));
    assert.equal(r("broken"), path.join(f.base, "nowhere"));
    assert.equal(r(path.join(f.base, "ld", ".", "sub")), path.join(f.base, "d", "sub"));
    assert.throws(() => r("out"), /outside the sandbox/);
  } finally {
    f.done();
  }
});

test("realpath fallback agrees with os.path.realpath on the same tree", { skip: process.platform === "win32" }, async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const f = fixture();
  try {
    const root = createFileRoot(f.base, { cwd: f.base });
    const probe = path.join(f.outer, "probe.py");
    fs.writeFileSync(probe, "import os\ndef rp(s):\n    return os.path.realpath(s)\n");
    const inputs = ["f.txt", "lf", "ld/sub", "d/up/..", "ld/missing/x/../y", "broken", "d/./sub//", "ld/..", "d/up/../../f.txt"].map((p) => `${f.base}/${p}`);
    const cwd = process.cwd();
    process.chdir(f.base);
    try {
      const answers = pyBatch(py, { file: probe, func: "rp", inputs });
      assert.deepEqual(answers, inputs.map((p) => ({ ok: realpath(root, p) })));
    } finally {
      process.chdir(cwd);
    }
  } finally {
    f.done();
  }
});

test("realpath fallback refuses a link target that is not valid UTF-8, as it refuses a path outside the root (step 05's FileRoot.realpath)", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    const root = createFileRoot(f.base, { cwd: f.base });
    // "t" then the byte 0xff: not UTF-8. The link sits at the top of the root and under a folder.
    fs.symlinkSync(Buffer.from([0x74, 0xff]), path.join(f.base, "badt"));
    fs.symlinkSync(Buffer.from([0x74, 0xff]), path.join(f.base, "d", "badu"));
    assert.throws(() => realpath(root, "badt"), /outside the sandbox.*not valid UTF-8/);
    assert.throws(() => realpath(root, "badt/../f.txt"), /not valid UTF-8/);
    assert.throws(() => realpath(root, "d/badu"), /not valid UTF-8/);
    assert.throws(() => realpath(root, "d/badu/x"), /not valid UTF-8/);
    // a valid link next to them still resolves
    assert.equal(realpath(root, "lf"), path.join(f.base, "f.txt"));
  } finally {
    f.done();
  }
});
