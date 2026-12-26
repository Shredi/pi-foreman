// Kit sandbox: dangling-link walk on POSIX (a backslash is part of a name, a raw link target byte is refused) and raw-byte paths (U+DC80..U+DCFF = os.fsencode semantics, a
// Buffer to Node, still checked against the root; no path aliases through U+FFFD). Invariant: no FileRoot call creates or changes anything outside the root.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createFileRoot } from "../paritykit.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const POSIX = process.platform !== "win32";

/** top/g/root is the root; top is outside. */
function world(): { top: string; root: string } {
  const top = fs.realpathSync.native(mkTestTmp("pf-kit-esc-"));
  const root = path.join(top, "g", "root");
  fs.mkdirSync(path.join(root, "p"), { recursive: true });
  return { top, root };
}

function attempt(f: () => void): string {
  try {
    f();
    return "allowed";
  } catch (e) {
    return String(e).includes("outside the sandbox") ? "refused" : `failed: ${String(e)}`;
  }
}

const rawName = (dir: string, bytes: number[], tail = ""): Buffer => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(bytes), Buffer.from(tail)]);

describe("dangling links on POSIX: a backslash is part of a name", { skip: !POSIX && "a backslash separates names on Windows" }, () => {
  test("a target with `y\\..\\g` is one name: the write through it is refused, nothing is created outside", () => {
    const { top, root } = world();
    try {
      const odd = "y\\..\\g";
      fs.mkdirSync(path.join(top, odd, "root"), { recursive: true });
      fs.symlinkSync(`../../../${odd}/root/z.txt`, path.join(root, "p", "dl"));
      const fx = createFileRoot(root, { cwd: root });
      const r = attempt(() => fx.writeFile("p/dl", "pwned"));
      assert.equal(fs.existsSync(path.join(top, odd, "root", "z.txt")), false, `a file was created OUTSIDE the root (call ${r})`);
      assert.equal(r, "refused");
    } finally {
      rmTestTmp(top);
    }
  });
  test("the same through mkdir", () => {
    const { top, root } = world();
    try {
      const odd = "y\\..\\g";
      fs.mkdirSync(path.join(top, odd, "root"), { recursive: true });
      fs.symlinkSync(`../../../${odd}/root/newdir`, path.join(root, "p", "dl"));
      const fx = createFileRoot(root, { cwd: root });
      const r = attempt(() => fx.mkdir("p/dl"));
      assert.equal(fs.existsSync(path.join(top, odd, "root", "newdir")), false, `a dir was created OUTSIDE the root (call ${r})`);
      assert.equal(r, "refused");
    } finally {
      rmTestTmp(top);
    }
  });
  test("a backslash name inside the root is still followed as one name", () => {
    const { top, root } = world();
    try {
      fs.mkdirSync(path.join(root, "a\\b"));
      fs.symlinkSync("a\\b/new.txt", path.join(root, "p", "dl")); // dangling, resolves to root/p/a\b/new.txt: that dir is missing -> a plain missing path
      fs.symlinkSync("../a\\b/new.txt", path.join(root, "p", "ok"));
      const fx = createFileRoot(root, { cwd: root });
      fx.writeFile("p/ok", "in");
      assert.equal(fs.readFileSync(path.join(root, "a\\b", "new.txt"), "utf8"), "in");
    } finally {
      rmTestTmp(top);
    }
  });
});

describe("raw bytes in link targets and names (needs a file system that takes non-UTF-8 names)", { skip: !POSIX && "posix" }, () => {
  const need = (t: TestContext, top: string, root: string): boolean => {
    try {
      fs.writeFileSync(rawName(root, [0x80]), "probe");
      fs.rmSync(rawName(root, [0x80]));
      return true;
    } catch {
      rmTestTmp(top);
      t.skip("this file system refuses non-UTF-8 names");
      return false;
    }
  };

  test("a dangling link whose target holds a raw byte naming a link out of the root: refused, nothing is created outside", (t) => {
    const { top, root } = world();
    if (!need(t, top, root)) return;
    try {
      fs.symlinkSync(Buffer.from(top), rawName(root, [0x80])); // root/<0x80> -> top
      fs.symlinkSync(Buffer.concat([Buffer.from([0x80]), Buffer.from("/x.txt")]), Buffer.from(path.join(root, "dl"))); // root/dl -> <0x80>/x.txt
      const fx = createFileRoot(root, { cwd: root });
      const r = attempt(() => fx.writeFile("dl", "pwned"));
      assert.equal(fs.existsSync(path.join(top, "x.txt")), false, `a file was created OUTSIDE the root (call ${r})`);
      assert.equal(r, "refused");
    } finally {
      rmTestTmp(top);
    }
  });

  test("a raw-byte path (surrogate escape) addresses the raw-named entry: read, write, readdir, realpath, never the U+FFFD alias", (t) => {
    const { top, root } = world();
    if (!need(t, top, root)) return;
    try {
      fs.writeFileSync(path.join(root, "a\ufffdb"), "alias");
      fs.writeFileSync(rawName(root, [0x80], "b").subarray(0), "raw", { flag: "w" }); // root/<0x80>b
      const fx = createFileRoot(root, { cwd: root });
      assert.equal(fx.readFile("\udc80b").toString(), "raw");
      assert.deepEqual(fx.readdir(".").filter((n) => n.includes("b")).sort(), ["a\ufffdb", "\udc80b"].sort());
      assert.equal(fx.isFile("\udc80b"), true);
      assert.equal(fx.exists("\udc81b"), false);
      fx.writeFile("\udc80b", "raw2");
      assert.equal(fs.readFileSync(rawName(root, [0x80], "b"), "utf8"), "raw2");
      assert.equal(fs.readFileSync(path.join(root, "a\ufffdb"), "utf8"), "alias");
      assert.equal(fx.realpath("\udc80b"), `${root}/\udc80b`); // not path.join: Bun's writes U+FFFD
      fx.remove("\udc80b");
      assert.equal(fs.existsSync(rawName(root, [0x80], "b")), false);
      assert.equal(fs.readFileSync(path.join(root, "a\ufffdb"), "utf8"), "alias");
    } finally {
      rmTestTmp(top);
    }
  });

  test("a raw-named link out of the root is still refused through its surrogate-escape name", (t) => {
    const { top, root } = world();
    if (!need(t, top, root)) return;
    try {
      fs.symlinkSync(Buffer.from(top), rawName(root, [0x80])); // root/<0x80> -> top
      const fx = createFileRoot(root, { cwd: root });
      assert.equal(attempt(() => fx.writeFile("\udc80/x.txt", "pwned")), "refused");
      assert.equal(attempt(() => fx.realpath("\udc80")), "refused");
      assert.equal(fs.existsSync(path.join(top, "x.txt")), false);
    } finally {
      rmTestTmp(top);
    }
  });
});
