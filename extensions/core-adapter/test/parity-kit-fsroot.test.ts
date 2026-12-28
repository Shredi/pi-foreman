// Kit tests of the read-only and metadata calls of FileRoot (paritykit.ts): realpath, isFile, mtime, utime. The real file root on a throw-away directory;
// FileRoot has one implementation (createFileRoot), the tests that wrap it check that the calls are part of the contract. realpath is compared with CPython's.
import assert from "node:assert/strict";
import { runChildSync } from "./_childrun.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createFileRoot, needPython, type Effect, type FileRoot } from "./_parity.ts";
import { LoneSurrogatePathError, refuseLoneSurrogate } from "../paritykit.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const POSIX = process.platform !== "win32";

interface Fx {
  dir: string;
  root: string;
  outside: string;
  fx: FileRoot;
  effects: Effect[];
  symlinks: boolean;
}

/** root/ holds a file, a dir, links; outside/ holds a file the root must never reach. */
function fixture(): Fx {
  const dir = fs.realpathSync.native(mkTestTmp("pf-fsroot-"));
  const root = path.join(dir, "root");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(path.join(root, "d", "sub"), { recursive: true });
  fs.mkdirSync(path.join(root, "LEDGER-dir.md"));
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "f.txt"), "x");
  fs.writeFileSync(path.join(root, "d", "in.txt"), "y");
  fs.writeFileSync(path.join(outside, "o.txt"), "z");
  let symlinks = true;
  try {
    fs.symlinkSync("d", path.join(root, "ldir"), "dir");
    fs.symlinkSync("f.txt", path.join(root, "lfile"));
    fs.symlinkSync("d/sub", path.join(root, "lsub"), "dir");
    fs.symlinkSync("missing.txt", path.join(root, "dangling"));
    fs.symlinkSync("loop2", path.join(root, "loop1"), "dir");
    fs.symlinkSync("loop1", path.join(root, "loop2"), "dir");
    fs.symlinkSync(outside, path.join(root, "out"), "dir");
    fs.symlinkSync(path.join(outside, "o.txt"), path.join(root, "outfile"));
    fs.symlinkSync(path.join(outside, "gone.txt"), path.join(root, "outdangling"));
    fs.symlinkSync("../../d", path.join(root, "d", "sub", "up"), "dir");
  } catch {
    symlinks = false; // no symlink right (Windows without developer mode)
  }
  const effects: Effect[] = [];
  return { dir, root, outside, fx: createFileRoot(root, { cwd: root, onEffect: (e) => effects.push(e) }), effects, symlinks };
}

const withFx = async (body: (f: Fx) => void | Promise<void>): Promise<void> => {
  const f = fixture();
  try {
    await body(f);
  } finally {
    rmTestTmp(f.dir);
  }
};
const links = (f: Fx, t: TestContext): boolean => {
  if (!f.symlinks) t.skip("no symlink right");
  return f.symlinks;
};

test("FileRoot.copyFile reports a missing source before a destination stat error", { skip: !POSIX }, () =>
  withFx(({ fx, effects, root }) => {
    fs.symlinkSync("loop", path.join(root, "loop"));
    assert.throws(() => fx.copyFile("absent", "loop"), { code: "ENOENT" });
    assert.deepEqual(effects, []);
  }));

describe("FileRoot.realpath", () => {
  test("an existing file and directory: the canonical absolute path", () =>
    withFx((f) => {
      assert.equal(f.fx.realpath("f.txt"), path.join(f.root, "f.txt"));
      assert.equal(f.fx.realpath(path.join(f.root, "d", "..", "f.txt")), path.join(f.root, "f.txt"));
      assert.equal(f.fx.realpath("d/./sub//"), path.join(f.root, "d", "sub"));
      assert.equal(f.fx.realpath("."), f.root);
    }));

  test("the part that does not exist is kept as written (non-strict)", () =>
    withFx((f) => {
      assert.equal(f.fx.realpath("nope/deeper/x.md"), path.join(f.root, "nope", "deeper", "x.md"));
      assert.equal(f.fx.realpath("f.txt/after"), path.join(f.root, "f.txt", "after"));
    }));

  test("a symlinked directory and a symlinked file resolve to their targets", { skip: !POSIX && "posix algorithm" }, (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      assert.equal(f.fx.realpath("ldir/in.txt"), path.join(f.root, "d", "in.txt"));
      assert.equal(f.fx.realpath("ldir"), path.join(f.root, "d"));
      assert.equal(f.fx.realpath("lfile"), path.join(f.root, "f.txt"));
      assert.equal(f.fx.realpath("ldir/new.md"), path.join(f.root, "d", "new.md"));
    }));

  test("a dangling link resolves to its target text; a loop stays as it is", { skip: !POSIX && "posix algorithm" }, (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      assert.equal(f.fx.realpath("dangling"), path.join(f.root, "missing.txt"));
      assert.equal(f.fx.realpath("loop1"), path.join(f.root, "loop1"));
    }));

  test("a .. after a symlink goes up from the link's target, not from the link", { skip: !POSIX && "posix algorithm" }, (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      assert.equal(f.fx.realpath("lsub/../in.txt"), path.join(f.root, "d", "in.txt"));
      assert.equal(f.fx.realpath("d/sub/up/in.txt"), path.join(f.root, "d", "in.txt"));
    }));

  test("win32 resolves a chain of 45 in-root links and still checks its target", { skip: POSIX }, (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      for (let i = 44; i >= 0; i--) fs.symlinkSync(i === 44 ? "f.txt" : `chain${i + 1}`, path.join(f.root, `chain${i}`), "file");
      assert.equal(f.fx.realpath("chain0"), path.join(f.root, "f.txt"));
      assert.equal(f.fx.readFile("chain0").toString(), "x");
      f.fx.writeFile("chain0", "updated");
      assert.equal(f.fx.readFile("f.txt").toString(), "updated");

      fs.unlinkSync(path.join(f.root, "chain44"));
      fs.symlinkSync(path.join(f.outside, "o.txt"), path.join(f.root, "chain44"), "file");
      assert.throws(() => f.fx.realpath("chain0"), /outside the sandbox/);
      assert.throws(() => f.fx.writeFile("chain0", "denied"), /outside the sandbox/);
      assert.equal(fs.readFileSync(path.join(f.outside, "o.txt"), "utf8"), "z");
    }));

  test("win32 folds a canceled loop before a subsequent link but refuses writes through an actual loop", { skip: POSIX }, (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      fs.symlinkSync("loop1", path.join(f.root, "loop-entry"), "dir");
      assert.equal(f.fx.realpath("loop-entry/child"), path.join(f.root, "loop-entry", "child"));
      assert.equal(f.fx.realpath("loop1/../lsub"), path.join(f.root, "d", "sub"));
      assert.equal(f.fx.resolve("loop1/../lsub"), path.join(f.root, "lsub"));
      assert.throws(() => f.fx.writeFile("loop1/child", "denied"), /outside the sandbox/);
      assert.deepEqual(f.effects, []);
    }));

  test("a relative path starts at the cwd of the root", () =>
    withFx((f) => {
      const sub = createFileRoot(f.root, { cwd: path.join(f.root, "d") });
      assert.equal(sub.realpath("in.txt"), path.join(f.root, "d", "in.txt"));
      assert.equal(sub.realpath("../f.txt"), path.join(f.root, "f.txt"));
    }));

  test("outside the root: a lexical path, a .. escape, a symlink pointing out (existing or dangling) all throw", (t) =>
    withFx((f) => {
      assert.throws(() => f.fx.realpath(path.join(f.outside, "o.txt")), /outside the sandbox/);
      assert.throws(() => f.fx.realpath("../outside/o.txt"), /outside the sandbox/);
      assert.throws(() => f.fx.realpath("/"), /outside the sandbox/);
      if (!links(f, t)) return;
      assert.throws(() => f.fx.realpath("out"), /outside the sandbox/);
      assert.throws(() => f.fx.realpath("out/o.txt"), /outside the sandbox/);
      assert.throws(() => f.fx.realpath("outfile"), /outside the sandbox/);
      assert.throws(() => f.fx.realpath("outdangling"), /outside the sandbox/);
    }));

  test("a link target with a raw non-UTF-8 byte is refused like a path outside the sandbox (no silent U+FFFD)", { skip: !POSIX && "posix algorithm" }, (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      const bad = Buffer.concat([Buffer.from("d/in"), Buffer.from([0xff]), Buffer.from(".txt")]);
      try {
        fs.symlinkSync(bad, path.join(f.root, "badlink"));
      } catch {
        t.skip("this file system refuses non-UTF-8 names");
        return;
      }
      assert.throws(() => f.fx.realpath("badlink"), /outside the sandbox/);
      assert.throws(() => f.fx.realpath("badlink/x"), /outside the sandbox/);
      // a file whose name holds the replacement character itself is a different name and still resolves
      assert.equal(f.fx.realpath("lfile"), path.join(f.root, "f.txt"));
    }));

  test("a NUL in the name is no OSError: it throws (Python: ValueError)", { skip: !POSIX && "posix algorithm" }, () =>
    withFx((f) => {
      assert.throws(() => f.fx.realpath("a\0b"));
    }));

  test("the same answers as CPython's os.path.realpath, on a table of inputs", { skip: !POSIX && "posix algorithm" }, async (t) =>
    withFx(async (f) => {
      const py = await needPython(t);
      if (!py || !links(f, t)) return;
      const inputs = ["f.txt", "d/./sub//", "ldir/in.txt", "ldir/new.md", "lfile", "dangling", "loop1", "lsub/../in.txt", "d/sub/up/in.txt", "nope/deeper/x.md", "f.txt/after", "LEDGER-dir.md", "ldir/../f.txt", "./d/../d/in.txt", "", "."];
      const r = runChildSync(py.executable, ["-I", "-c", "import os,sys,json\nprint(json.dumps([os.path.realpath(x) for x in json.loads(sys.stdin.read())]))"], { input: JSON.stringify(inputs), cwd: f.root, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      const want = JSON.parse(r.stdout) as string[];
      assert.deepEqual(inputs.map((x) => f.fx.realpath(x)), want);
    }));

  test("no effect is noted", () =>
    withFx((f) => {
      f.fx.realpath("f.txt");
      assert.deepEqual(f.effects, []);
    }));
});

describe("FileRoot.isFile", () => {
  test("true for a regular file, false for a directory, a missing path, a path below a file", () =>
    withFx((f) => {
      assert.equal(f.fx.isFile("f.txt"), true);
      assert.equal(f.fx.isFile("d"), false);
      assert.equal(f.fx.isFile("."), false);
      assert.equal(f.fx.isFile("nope.md"), false);
      assert.equal(f.fx.isFile("f.txt/x"), false);
    }));

  test("a directory named like a ledger is no file", () =>
    withFx((f) => {
      assert.equal(f.fx.isFile("LEDGER-dir.md"), false);
    }));

  test("a symlink is followed: to a file true, to a directory false, dangling false, a loop false", (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      assert.equal(f.fx.isFile("lfile"), true);
      assert.equal(f.fx.isFile("ldir"), false);
      assert.equal(f.fx.isFile("ldir/in.txt"), true);
      assert.equal(f.fx.isFile("dangling"), false);
      assert.equal(f.fx.isFile("loop1"), false);
    }));

  test("outside the root, and a symlink out of it, throw (a sandbox refusal, not an I/O error)", (t) =>
    withFx((f) => {
      assert.throws(() => f.fx.isFile(path.join(f.outside, "o.txt")), /outside the sandbox/);
      if (!links(f, t)) return;
      assert.throws(() => f.fx.isFile("outfile"), /outside the sandbox/);
      assert.throws(() => f.fx.isFile("out/o.txt"), /outside the sandbox/);
    }));

  test("a path with a NUL is no file (Python 3.8+: False)", () =>
    withFx((f) => {
      assert.equal(f.fx.isFile("a\0b"), false);
    }));

  test("a Windows-style drive path stays under the root rules (only testable on Windows)", { skip: process.platform === "win32" ? false : "Windows paths" }, () =>
    withFx((f) => {
      assert.equal(f.fx.isFile(path.join(f.root, "f.txt").toUpperCase()), true);
      assert.throws(() => f.fx.isFile("C:\\Windows\\win.ini"), /outside the sandbox/);
    }));
});

describe("FileRoot.mtime", () => {
  test("float seconds like os.path.getmtime; null for a missing path", () =>
    withFx((f) => {
      const t = f.fx.mtime("f.txt");
      assert.equal(typeof t, "number");
      assert.ok(Math.abs((t as number) - fs.statSync(path.join(f.root, "f.txt")).mtimeMs / 1000) < 0.001);
      assert.equal(f.fx.mtime("nope.md"), null);
      assert.equal(f.fx.mtime("f.txt/x"), null);
      assert.equal(typeof f.fx.mtime("d"), "number");
    }));

  test("the same float as CPython (sec + nsec * 1e-9)", async (t) =>
    withFx(async (f) => {
      const py = await needPython(t);
      if (!py) return;
      fs.utimesSync(path.join(f.root, "f.txt"), 1700000000.123456, 1700000000.123456);
      const r = runChildSync(py.executable, ["-I", "-c", "import os,sys;print(repr(os.path.getmtime(sys.argv[1])))", path.join(f.root, "f.txt")], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(String(f.fx.mtime("f.txt")), r.stdout.trim());
    }));

  test("outside the root throws", (t) =>
    withFx((f) => {
      assert.throws(() => f.fx.mtime(path.join(f.outside, "o.txt")), /outside the sandbox/);
      if (!links(f, t)) return;
      assert.throws(() => f.fx.mtime("outfile"), /outside the sandbox/);
    }));
});

describe("FileRoot.utime", () => {
  test("sets the modification time to now (a file and a directory); a missing path throws; no effect is noted", () =>
    withFx((f) => {
      const old = new Date("2001-01-01T00:00:00Z");
      fs.utimesSync(path.join(f.root, "f.txt"), old, old);
      const before = Date.now() / 1000;
      f.fx.utime("f.txt");
      const m = f.fx.mtime("f.txt") as number;
      assert.ok(m >= before - 2 && m <= Date.now() / 1000 + 2, `mtime ${m}`);
      f.fx.utime("d");
      assert.throws(() => f.fx.utime("nope.md"), /ENOENT/);
      assert.deepEqual(f.effects, []);
    }));

  test("a symlink inside the root is followed", (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      const old = new Date("2001-01-01T00:00:00Z");
      fs.utimesSync(path.join(f.root, "f.txt"), old, old);
      f.fx.utime("lfile");
      assert.ok((f.fx.mtime("f.txt") as number) > 1e9 + 5e8);
    }));

  test("outside the root throws and changes nothing, a symlink out of it included", (t) =>
    withFx((f) => {
      const o = path.join(f.outside, "o.txt");
      const old = new Date("2001-01-01T00:00:00Z");
      fs.utimesSync(o, old, old);
      assert.throws(() => f.fx.utime(o), /outside the sandbox/);
      if (links(f, t)) {
        assert.throws(() => f.fx.utime("outfile"), /outside the sandbox/);
        assert.throws(() => f.fx.utime("out/o.txt"), /outside the sandbox/);
      }
      assert.equal(fs.statSync(o).mtimeMs, old.getTime());
    }));
});

describe("FileRoot refuses a path with a lone surrogate: Node would resolve it through an entry named with U+FFFD", () => {
  const FFFD = "\uFFFD";
  const calls: [string, (fx: FileRoot, p: string) => unknown][] = [
    ["resolve", (fx, p) => fx.resolve(p)],
    ["readFile", (fx, p) => fx.readFile(p)],
    ["exists", (fx, p) => fx.exists(p)],
    ["readdir", (fx, p) => fx.readdir(p)],
    ["writeFile", (fx, p) => fx.writeFile(p, "x")],
    ["remove", (fx, p) => fx.remove(p)],
    ["rename (from)", (fx, p) => fx.rename(p, "to.txt")],
    ["rename (to)", (fx, p) => fx.rename("f.txt", p)],
    ["mkdir", (fx, p) => fx.mkdir(p)],
    ["rmdir", (fx, p) => fx.rmdir(p)],
    ["copyFile (from)", (fx, p) => fx.copyFile(p, "c.txt")],
    ["copyFile (to)", (fx, p) => fx.copyFile("f.txt", p)],
    ["move (from)", (fx, p) => fx.move(p, "m.txt")],
    ["realpath", (fx, p) => fx.realpath(p)],
    ["isFile", (fx, p) => fx.isFile(p)],
    ["mtime", (fx, p) => fx.mtime(p)],
    ["utime", (fx, p) => fx.utime(p)],
  ];
  const kindOf = (e: unknown): string | undefined => (e instanceof LoneSurrogatePathError ? e.kind : undefined);
  test("the alias entry named with U+FFFD is a normal file (control: every call sees it by its real name)", () =>
    withFx((f) => {
      fs.writeFileSync(path.join(f.root, `l${FFFD}`), "alias");
      assert.equal(f.fx.exists(`l${FFFD}`), true);
      assert.equal(f.fx.isFile(`l${FFFD}`), true);
      assert.equal(f.fx.readFile(`l${FFFD}`).toString(), "alias");
      assert.equal(f.fx.realpath(`l${FFFD}`), path.join(f.root, `l${FFFD}`));
      assert.ok(f.fx.mtime(`l${FFFD}`) !== null);
      f.fx.utime(`l${FFFD}`);
      assert.equal(f.fx.exists("😀"), false, "a valid surrogate pair is no lone surrogate");
    }));
  // POSIX: U+DC80..U+DCFF is a raw byte (os.fsencode semantics), handed to Node as a Buffer; the other lone surrogates are refused. Windows: every lone surrogate is refused.
  const refused: (readonly [string, "rawbyte" | "unencodable"])[] = [["l\ud800", "unencodable"], ["l\udc7f", "unencodable"], ["l\udfff", "unencodable"], ["a\ud83dx", "unencodable"]];
  const rawBytes: (readonly [string, "rawbyte" | "unencodable"])[] = [["l\udc80", "rawbyte"], ["l\udcff", "rawbyte"], ["d\udc80/in.txt", "rawbyte"]];
  for (const [name, call] of calls)
    test(`${name}: a lone surrogate Node cannot be given is refused, never resolved through l<U+FFFD>; a raw byte never reaches the alias`, () =>
      withFx((f) => {
        fs.writeFileSync(path.join(f.root, `l${FFFD}`), "alias");
        fs.mkdirSync(path.join(f.root, `d${FFFD}`));
        const before = fs.readdirSync(f.root).sort();
        for (const [p, kind] of POSIX ? refused : [...refused, ...rawBytes]) {
          let thrown: unknown;
          try {
            call(f.fx, p);
          } catch (e) {
            thrown = e;
          }
          assert.equal(kindOf(thrown), kind, `${JSON.stringify(p)}: ${String(thrown)}`);
          assert.match((thrown as Error).message, /lone surrogate/);
        }
        assert.deepEqual(fs.readdirSync(f.root).sort(), before, "nothing was created, moved or removed");
        assert.equal(fs.readFileSync(path.join(f.root, `l${FFFD}`), "utf8"), "alias");
        if (POSIX) {
          for (const [p] of rawBytes) {
            try {
              call(f.fx, p); // the raw name may not exist (ENOENT) or the file system refuses it (EILSEQ): any answer but the alias
            } catch {
              // fine
            }
          }
          assert.ok(fs.existsSync(path.join(f.root, `l${FFFD}`)) && fs.existsSync(path.join(f.root, `d${FFFD}`)), "the alias entries are untouched");
          assert.equal(fs.readFileSync(path.join(f.root, `l${FFFD}`), "utf8"), "alias");
        }
      }));
  test("the refusal is no sandbox refusal and carries the kind", () =>
    withFx((f) => {
      assert.throws(() => f.fx.realpath("l\ud800"), (e: Error) => e instanceof LoneSurrogatePathError && e.kind === "unencodable" && !/outside the sandbox/.test(e.message));
      if (!POSIX) assert.throws(() => f.fx.realpath("l\udc80"), (e: Error) => e instanceof LoneSurrogatePathError && e.kind === "rawbyte" && !/outside the sandbox/.test(e.message));
    }));
  test("refuseLoneSurrogate by platform: win32 refuses U+DC80..U+DCFF, POSIX lets it pass", () => {
    assert.throws(() => refuseLoneSurrogate("a\udc80", "win32"), (e: Error) => e instanceof LoneSurrogatePathError && e.kind === "rawbyte");
    assert.doesNotThrow(() => refuseLoneSurrogate("a\udc80", "linux"));
    assert.throws(() => refuseLoneSurrogate("a\ud800", "linux"), (e: Error) => e instanceof LoneSurrogatePathError && e.kind === "unencodable");
    assert.doesNotThrow(() => refuseLoneSurrogate("a\ud83d\ude00", "win32")); // a pair is no lone surrogate
  });
});

describe("FileRoot: a dangling symlink that points out of the root is refused by every call (a write through it would create the target)", () => {
  test("realpath, writeFile, mkdir, utime, rename, copyFile, exists throw and nothing is created outside", (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      const gone = path.join(f.outside, "gone.txt");
      for (const call of [
        () => f.fx.realpath("outdangling"),
        () => f.fx.writeFile("outdangling", "x"),
        () => f.fx.mkdir("outdangling"),
        () => f.fx.utime("outdangling"),
        () => f.fx.isFile("outdangling"),
        () => f.fx.exists("outdangling"),
        () => f.fx.copyFile("f.txt", "outdangling"),
        () => f.fx.rename("f.txt", "outdangling"),
        () => f.fx.writeFile("outdangling/sub.txt", "x"),
      ])
        assert.throws(call, /outside the sandbox/);
      assert.equal(fs.existsSync(gone), false);
      assert.equal(fs.existsSync(path.join(f.root, "f.txt")), true);
    }));
});

describe("FileRoot: a dangling link is followed like the OS does (real directory of the link, .. from the real path so far)", () => {
  /** top/g/root with p/q/r and b inside; `top` is outside the root. */
  const world = async (t: TestContext, body: (w: { top: string; root: string; mk: () => FileRoot }) => void | Promise<void>): Promise<void> => {
    const top = fs.realpathSync.native(mkTestTmp("pf-dangle-"));
    try {
      const root = path.join(top, "g", "root");
      fs.mkdirSync(path.join(root, "p", "q", "r"), { recursive: true });
      fs.mkdirSync(path.join(root, "b"));
      try {
        fs.symlinkSync(root, path.join(top, "probe-link"), "dir");
      } catch {
        t.skip("no symlink right");
        return;
      }
      await body({ top, root, mk: () => createFileRoot(root, { cwd: root }) });
    } finally {
      rmTestTmp(top);
    }
  };
  const refused = (fx: FileRoot, p: string): void => {
    assert.throws(() => fx.writeFile(p, "pwned"), /outside the sandbox/);
    assert.throws(() => fx.mkdir(p), /outside the sandbox/);
    assert.throws(() => fx.utime(p), /outside the sandbox/);
  };

  // POSIX walks `s` (a link to root) then goes up from root: top/x.txt, outside. Windows folds `p\\s\\..\\..\\x.txt` as text to root\\x.txt, inside.
  test("root/p/s -> root, root/p/dl -> s/../../x.txt: POSIX refused and nothing created outside; win32 folds it lexically to root/x.txt (allowed, nothing outside)", (t) =>
    world(t, ({ top, root, mk }) => {
      fs.symlinkSync(root, path.join(root, "p", "s"), "dir");
      fs.symlinkSync("s/../../x.txt", path.join(root, "p", "dl"));
      if (POSIX) refused(mk(), "p/dl");
      else {
        mk().writeFile("p/dl", "ok");
        assert.equal(fs.readFileSync(path.join(root, "x.txt"), "utf8"), "ok");
      }
      assert.equal(fs.existsSync(path.join(top, "x.txt")), false);
    }));

  test("root/p/q/r/a -> root/b, root/b/dl -> ../../../escaped.txt: refused through a/dl and b/dl", (t) =>
    world(t, ({ top, root, mk }) => {
      fs.symlinkSync(path.join(root, "b"), path.join(root, "p", "q", "r", "a"), "dir");
      fs.symlinkSync("../../../escaped.txt", path.join(root, "b", "dl"));
      refused(mk(), "p/q/r/a/dl");
      refused(mk(), "b/dl");
      assert.equal(fs.existsSync(path.join(top, "escaped.txt")), false);
    }));

  test("a chain of two dangling links ending outside is refused", (t) =>
    world(t, ({ top, root, mk }) => {
      fs.symlinkSync("l2", path.join(root, "l1"));
      fs.symlinkSync("../../out.txt", path.join(root, "l2"));
      refused(mk(), "l1");
      assert.equal(fs.existsSync(path.join(top, "out.txt")), false);
    }));

  test("a chain of two dangling links staying inside is allowed and lands on the real target", (t) =>
    world(t, ({ root, mk }) => {
      fs.symlinkSync("l2", path.join(root, "l1"));
      fs.symlinkSync("b/new.txt", path.join(root, "l2"));
      mk().writeFile("l1", "ok");
      assert.equal(fs.readFileSync(path.join(root, "b", "new.txt"), "utf8"), "ok");
    }));

  test("a dangling link with an absolute target inside the root is allowed, outside refused", (t) =>
    world(t, ({ top, root, mk }) => {
      fs.symlinkSync(path.join(root, "b", "abs.txt"), path.join(root, "in"));
      fs.symlinkSync(path.join(top, "abs-out.txt"), path.join(root, "outabs"));
      mk().writeFile("in", "ok");
      assert.equal(fs.readFileSync(path.join(root, "b", "abs.txt"), "utf8"), "ok");
      refused(mk(), "outabs");
      assert.equal(fs.existsSync(path.join(top, "abs-out.txt")), false);
    }));

  test("a loop: reads give Python's answer (realpath leaves it, isFile and exists false), writes fail", (t) =>
    world(t, ({ root, mk }) => {
      fs.symlinkSync("l2", path.join(root, "l1"), "file");
      fs.symlinkSync("l1", path.join(root, "l2"), "file");
      const fx = mk();
      assert.equal(fx.isFile("l1"), false);
      assert.equal(fx.exists("l1"), false);
      assert.ok(fx.realpath("l1").startsWith(root));
      for (const call of [() => fx.writeFile("l1", "x"), () => fx.mkdir("l1"), () => fx.utime("l1")]) assert.throws(call);
    }));

  test("a loop creates nothing: the call fails", (t) =>
    world(t, ({ top, root, mk }) => {
      fs.symlinkSync("l2", path.join(root, "l1"), "file");
      fs.symlinkSync("l1", path.join(root, "l2"), "file");
      assert.throws(() => mk().writeFile("l1", "x"));
      fs.symlinkSync("loop/../../z.txt", path.join(root, "loop"));
      assert.throws(() => mk().writeFile("loop", "x"));
      assert.equal(fs.existsSync(path.join(top, "g", "z.txt")), false);
      assert.equal(fs.existsSync(path.join(top, "z.txt")), false);
      assert.equal(fs.existsSync(path.join(root, "z.txt")), false);
    }));

  test("win32: a loop through a backslash target (loop -> loop\\..\\..\\z.txt) is refused, nothing is created outside", { skip: POSIX && "Windows link resolution" }, (t) =>
    world(t, ({ top, root, mk }) => {
      fs.symlinkSync("loop\\..\\..\\z.txt", path.join(root, "loop"));
      refused(mk(), "loop");
      assert.equal(fs.existsSync(path.join(top, "g", "z.txt")), false);
    }));

  test("win32: root/p/s -> root/p/q/r, root/p/dl -> s\\..\\..\\..\\x.txt folds as text to top/g/x.txt: refused, nothing created outside", { skip: POSIX && "Windows link resolution" }, (t) =>
    world(t, ({ top, root, mk }) => {
      fs.symlinkSync(path.join(root, "p", "q", "r"), path.join(root, "p", "s"), "dir");
      fs.symlinkSync("s\\..\\..\\..\\x.txt", path.join(root, "p", "dl"));
      refused(mk(), "p/dl");
      for (const d of [top, path.join(top, "g"), root]) assert.equal(fs.existsSync(path.join(d, "x.txt")), false);
    }));

  test("win32: root/p/dl -> s\\..\\in.txt lands at root/p/in.txt", { skip: POSIX && "Windows link resolution" }, (t) =>
    world(t, ({ root, mk }) => {
      fs.symlinkSync(path.join(root, "p", "q", "r"), path.join(root, "p", "s"), "dir");
      fs.symlinkSync("s\\..\\in.txt", path.join(root, "p", "dl"));
      mk().writeFile("p/dl", "ok");
      assert.equal(fs.readFileSync(path.join(root, "p", "in.txt"), "utf8"), "ok");
    }));

  test("the same answers as CPython's os.path.realpath on dangling-link tables", { skip: !POSIX && "posix algorithm" }, async (t) =>
    world(t, async ({ root, mk }) => {
      const py = await needPython(t);
      if (!py) return;
      fs.symlinkSync(root, path.join(root, "p", "s"), "dir");
      fs.symlinkSync("s/b/../b/x.txt", path.join(root, "p", "dl"));
      fs.symlinkSync(path.join(root, "b"), path.join(root, "p", "q", "r", "a"), "dir");
      fs.symlinkSync("../p/q/new.txt", path.join(root, "b", "dl2"));
      fs.symlinkSync("l2", path.join(root, "l1"));
      fs.symlinkSync("b/y.txt", path.join(root, "l2"));
      const inputs = ["p/dl", "p/q/r/a/dl2", "b/dl2", "l1", "p/s/b/dl2"];
      const r = runChildSync(py.executable, ["-I", "-c", "import os,sys,json\nprint(json.dumps([os.path.realpath(x) for x in json.loads(sys.stdin.read())]))"], { input: JSON.stringify(inputs), cwd: root, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(inputs.map((x) => mk().realpath(x)), JSON.parse(r.stdout));
    }));
});

describe("step 12 FileRoot members", () => {
  test("symlink saves relative target text from the destination directory without replacing an entry", (t) =>
    withFx((f) => {
      if (!links(f, t)) return;
      f.fx.symlink!("../f.txt", "d/new-link");
      assert.equal(path.normalize(f.fx.readlink!("d/new-link")!), path.normalize("../f.txt"));
      assert.equal(f.fx.readFile("d/new-link").toString(), "x");
      assert.throws(() => f.fx.symlink!("../f.txt", "d/new-link"), { code: "EEXIST" });
      f.fx.symlink!("d", "new-dir-link");
      assert.equal(f.fx.isDir!("new-dir-link"), true);
    }));

  test("Windows junctions are visible as links without following their target", { skip: POSIX }, () =>
    withFx((f) => {
      fs.symlinkSync(f.outside, path.join(f.root, "junction"), "junction");
      assert.notEqual(f.fx.readlink!("junction"), null);
      assert.throws(() => f.fx.readlink!("junction/o.txt"), /outside the sandbox/);
      fs.symlinkSync(path.join(f.outside, "missing"), path.join(f.root, "jonction-café"), "junction");
      assert.notEqual(f.fx.readlink!("jonction-café"), null);
    }));

  test("statfs returns block statistics and null for a missing path", () =>
    withFx((f) => {
      const st = f.fx.statfs!(".");
      assert.ok(st && Number.isInteger(st.bavail) && st.bavail >= 0);
      assert.equal(st.bsize, Number(fs.statfsSync(f.root).bsize));
      assert.equal(f.fx.statfs!("missing"), null);
    }));

  test("isExecutable requires a regular file and POSIX execute permission", () =>
    withFx((f) => {
      const p = path.join(f.root, "f.txt");
      fs.chmodSync(p, 0o644);
      assert.equal(f.fx.isExecutable!("f.txt"), !POSIX);
      fs.chmodSync(p, 0o755);
      assert.equal(f.fx.isExecutable!("f.txt"), true);
      assert.equal(f.fx.isExecutable!("d"), false);
      assert.equal(f.fx.isExecutable!("missing"), false);
      if (f.symlinks) assert.equal(f.fx.isExecutable!("lfile"), true);
    }));

  const checks: [string, (fx: FileRoot, p: string) => unknown][] = [
    ["symlink destination", (fx, p) => fx.symlink!("f.txt", p)],
    ["statfs", (fx, p) => fx.statfs!(p)],
    ["isExecutable", (fx, p) => fx.isExecutable!(p)],
  ];
  for (const [name, call] of checks) {
    test(`${name} refuses lexical and symlink-parent escapes and lone surrogates`, (t) =>
      withFx((f) => {
        assert.throws(() => call(f.fx, "../outside/created"), /outside the sandbox/);
        assert.throws(() => call(f.fx, "bad\ud800"), LoneSurrogatePathError);
        if (!links(f, t)) return;
        assert.throws(() => call(f.fx, "out/created"), /outside the sandbox/);
        assert.equal(fs.existsSync(path.join(f.outside, "created")), false);
      }));
  }
  test("following probes refuse escaping final symlinks, and symlink refuses lone surrogates in the target", (t) =>
    withFx((f) => {
      assert.throws(() => f.fx.symlink!("bad\ud800", "new-link"), LoneSurrogatePathError);
      if (!links(f, t)) return;
      assert.throws(() => f.fx.statfs!("outfile"), /outside the sandbox/);
      assert.throws(() => f.fx.isExecutable!("outdangling"), /outside the sandbox/);
    }));
});

test("exclusive mkdir refuses existing entries, including a link pointing outside", (t) =>
  withFx((f) => {
    f.fx.mkdir("exclusive", { recursive: false });
    for (const p of ["exclusive", "d", "f.txt"]) assert.throws(() => f.fx.mkdir(p, { recursive: false }), { code: "EEXIST" });
    if (!links(f, t)) return;
    for (const p of ["ldir", "dangling", "out"]) assert.throws(() => f.fx.mkdir(p, { recursive: false }), { code: "EEXIST" });
    assert.throws(() => f.fx.mkdir("out/new", { recursive: false }), /outside the sandbox/);
  }));

test("mode and chmod follow sandboxed paths, return only mode bits and record no effects", () =>
  withFx((f) => {
    assert.equal(f.fx.mode!("absent"), null);
    assert.equal(f.fx.mode!("f.txt/child"), null);
    assert.throws(() => f.fx.chmod!("absent", 0o600), { code: "ENOENT" });
    const mode = POSIX ? 0o4700 : 0o666;
    f.fx.chmod!("f.txt", mode);
    assert.equal(f.fx.mode!("f.txt"), mode);
    assert.deepEqual(f.effects, []);
  }));

test("mode and chmod refuse direct and symlink sandbox escapes", (t) =>
  withFx((f) => {
    const outside = path.join(f.outside, "o.txt");
    const mode = fs.statSync(outside).mode;
    for (const p of [outside, ...(links(f, t) ? ["outfile", "out/o.txt", "outdangling"] : [])]) {
      assert.throws(() => f.fx.mode!(p), /outside the sandbox/);
      assert.throws(() => f.fx.chmod!(p, 0o700), /outside the sandbox/);
    }
    assert.equal(fs.statSync(outside).mode, mode);
  }));

test("POSIX I/O preserves trailing and canceled components without touching the normalized entry", { skip: !POSIX }, () =>
  withFx(({ fx, effects }) => {
    for (const [p, code] of [["f.txt/", "ENOTDIR"], ["f.txt/.", "ENOTDIR"], ["missing/../f.txt", "ENOENT"]]) {
      assert.equal(fx.exists(p!), false, p);
      assert.equal(fx.isFile(p!), false, p);
      assert.equal(fx.isDir!(p!), false, p);
      assert.equal(fx.mtime(p!), null, p);
      const writeCode = p === "f.txt/" && process.platform === "linux" ? "EISDIR" : code;
      assert.throws(() => fx.writeFile(p!, "new"), { code: writeCode }, p);
      assert.throws(() => fx.copyFile("d/in.txt", p!), { code: writeCode }, p);
      for (const op of [() => fx.readFile(p!), () => fx.remove(p!), () => fx.remove(p!, { recursive: true }), () => fx.rename("d/in.txt", p!)]) {
        assert.throws(op, { code }, p);
      }
    }
    assert.throws(() => fx.rename("d/in.txt", "d/.."), { code: /^(EINVAL|ENOTEMPTY|EISDIR|EBUSY)$/ });
    assert.equal(fx.readFile("f.txt").toString(), "x");
    assert.equal(fx.readFile("d/in.txt").toString(), "y");
    assert.deepEqual(effects, []);
  }));

test("POSIX mkdir and rename source keep required path components", { skip: !POSIX }, () =>
  withFx(({ fx, effects }) => {
    for (const p of ["f.txt/", "f.txt/."]) {
      assert.throws(() => fx.mkdir(p), { code: "ENOTDIR" }, p);
      assert.throws(() => fx.rename(p, "renamed"), { code: "ENOTDIR" }, p);
    }
    assert.throws(() => fx.rename("missing/../f.txt", "renamed"), { code: "ENOENT" });
    assert.throws(() => fx.mkdir("missing/../f.txt"), { code: "EEXIST" });
    assert.equal(fx.isDir!("missing"), true, "makedirs creates the required prefix before failing");
    assert.equal(fx.readFile("f.txt").toString(), "x");
    assert.equal(fx.exists("renamed"), false);
    assert.deepEqual(effects, []);
  }));

test("returning to the root after a lexical or symlink escape still refuses the path", (t) =>
  withFx(({ fx, outside, symlinks, root }) => {
    const paths = ["../outside/../root/f.txt", `${root}/../root/f.txt`];
    if (symlinks) {
      fs.symlinkSync(root, path.join(outside, "return"), "dir");
      fs.symlinkSync(path.join(outside, "return"), path.join(root, "roundtrip"), "dir");
      paths.push("out/../root/f.txt", "out/return/f.txt", "roundtrip/f.txt");
    } else t.diagnostic("no symlink right");
    for (const p of paths) {
      assert.throws(() => fx.resolve(p), /outside the sandbox/);
      assert.throws(() => fx.readFile(p), /outside the sandbox/);
      assert.throws(() => fx.rename("d/in.txt", p), /outside the sandbox/);
    }
  }));

test("POSIX follows an in-root symlink before '..' and keeps effect paths normalized", { skip: !POSIX }, (t) =>
  withFx((f) => {
    if (!links(f, t)) return;
    assert.equal(f.fx.readFile("lsub/../in.txt").toString(), "y");
    f.fx.writeFile("d/sub/.././new.txt", "new");
    assert.deepEqual(f.effects, [{ op: "write", path: path.join(f.root, "d", "new.txt"), blob: "new" }]);
  }));

test("writeFile can create a private POSIX file", { skip: !POSIX }, () =>
  withFx((f) => {
    f.fx.writeFile("private", "secret", { mode: 0o600 });
    assert.equal(fs.statSync(path.join(f.root, "private")).mode & 0o777, 0o600);
  }));
