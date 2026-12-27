// r79 item 16: pathnorm.ts is the one normaliser (slash and case rules); rules, floors (insideRoot) and effects (contained) call it.
import { test } from "node:test";
import assert from "node:assert/strict";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { comparable, firstMissing, foldCase, lexUnder, longForm, nativeResolver, normPath, sameOrUnder, slashForm } from "../pathnorm.ts";
import type { Resolver } from "../pathnorm.ts";
import { insideRoot } from "../floors.ts";
import { contained, handoffTarget } from "../effects.ts";
import { realDefault, realPlace, realSpelling } from "../pathrules.ts";
import { pathGlobMatch } from "../rulecall.ts";
import { mulberry32 } from "./_prng.ts";
import { trackedTmp } from "./_tmpbase.ts";

test("slashForm: win32 spellings (drive letters, backslashes, mixed, UNC, trailing separators)", () => {
  assert.equal(slashForm("win32", "C:\\Users\\Me\\"), "C:/Users/Me");
  assert.equal(slashForm("win32", "C:/a\\b//c"), "C:/a/b/c");
  assert.equal(slashForm("win32", "C:\\"), "C:/");
  assert.equal(slashForm("win32", "C:/"), "C:/");
  assert.equal(slashForm("win32", "\\\\host\\share\\x"), "//host/share/x");
  assert.equal(slashForm("win32", "\\"), "/");
  assert.equal(slashForm("win32", "/"), "/");
});

test("slashForm: POSIX keeps a backslash as a name character and collapses runs of /", () => {
  assert.equal(slashForm("linux", "/a\\b//c/"), "/a\\b/c");
  assert.equal(slashForm("darwin", "//a///b"), "/a/b");
  assert.equal(slashForm("linux", "/"), "/");
});

test("foldCase: lower case on win32 only (darwin is no longer folded)", () => {
  assert.equal(foldCase("win32", "C:/Users/ME"), "c:/users/me");
  assert.equal(foldCase("darwin", "/Users/ME"), "/Users/ME");
  assert.equal(foldCase("linux", "/Users/ME"), "/Users/ME");
  assert.equal(comparable("win32", "C:\\Users\\ME\\"), "c:/users/me");
  assert.equal(comparable("darwin", "/Users/ME/"), "/Users/ME");
});

test("lexUnder: win32 drive, case and separator spellings meet; sibling prefixes do not", () => {
  assert.ok(lexUnder("win32", "C:\\Repo", "c:/repo/src/a.ts"));
  assert.ok(lexUnder("win32", "c:/REPO/", "C:\\Repo"));
  assert.ok(lexUnder("win32", "C:\\", "C:\\anything\\here"));
  assert.ok(!lexUnder("win32", "C:\\Repo", "C:\\Repo2\\a.ts"));
  assert.ok(!lexUnder("win32", "C:\\Repo", "D:\\Repo\\a.ts"));
  assert.ok(!lexUnder("win32", "C:\\Repo\\src", "C:\\Repo"));
  assert.ok(lexUnder("linux", "/repo", "/repo/a"));
  assert.ok(lexUnder("linux", "/", "/etc"));
  assert.ok(!lexUnder("linux", "/Repo", "/repo/a"), "POSIX is case-sensitive");
  assert.ok(!lexUnder("darwin", "/Repo", "/repo/a"), "darwin is compared as spelled");
  assert.ok(!lexUnder("linux", "/repo", "/repo2/a"));
});

test("normPath and sameOrUnder with a stub resolver: 8.3 names, drive-less roots, case", () => {
  const real: Resolver = (p) => (p.toLowerCase().startsWith("c:\\users\\runner~1") ? p.replace(/runner~1/i, "runneradmin") : /^c:\\(?:work|tmp)?$/i.test(p) || p.toLowerCase().startsWith("c:\\work") ? p : null);
  assert.equal(normPath("win32", "C:\\Users\\RUNNER~1\\x", "C:\\work", real), "c:\\users\\runneradmin\\x");
  assert.equal(normPath("win32", "/tmp", "C:\\work", real), "c:\\tmp");
  assert.ok(sameOrUnder("win32", "C:\\Users\\runneradmin", "c:/users/RUNNER~1/app", "C:\\work", real));
  assert.ok(!sameOrUnder("win32", "C:\\Users\\runneradmin", "c:/users/runneradmin2", "C:\\work", real));
  assert.equal(normPath("linux", "/a/../b", "/x", () => null), "/b");
});

test("floors insideRoot goes through the normaliser", () => {
  assert.ok(insideRoot("C:\\Repo\\src", "c:/repo", "win32"));
  assert.ok(insideRoot("c:/REPO/SRC/a", "C:\\Repo\\", "win32"));
  assert.ok(!insideRoot("C:\\Repo2", "C:\\Repo", "win32"));
  assert.ok(insideRoot("/repo/a", "/repo", "linux"));
  assert.ok(!insideRoot("/Repo/a", "/repo", "darwin"));
});

test("protected path globs use the same spellings: win32 case and slashes meet, drive letters via //c:/", () => {
  const env = { cwd: "C:\\Repo", home: "C:\\Users\\Me", platform: "win32", checkout: "C:\\Repo" };
  assert.equal(pathGlobMatch("src/**", "c:\\REPO\\Src\\a.ts", env), true);
  assert.equal(pathGlobMatch("~/notes/*", "C:\\users\\me\\NOTES\\a.md", env), true);
  assert.equal(pathGlobMatch("//c:/data/**", "C:\\Data\\x\\y", env), true);
  assert.equal(pathGlobMatch("src/**", "C:\\Repo2\\src\\a.ts", env), false);
  const posix = { cwd: "/Repo", home: "/Users/me", platform: "darwin", checkout: "/Repo" };
  assert.equal(pathGlobMatch("src/**", "/repo/src/a.ts", posix), true, "darwin folds case like the floors (r79 revision, finding I)");
  assert.equal(pathGlobMatch("src/**", "/repo/src/a.ts", { ...posix, platform: "linux" }), false, "linux is not folded");
});

function oldLongForm(abs: string, real: Resolver): string {
  const tail: string[] = [];
  for (let e = abs; ; e = path.dirname(e)) {
    const r = real(e);
    if (r !== null) return path.join(r, ...tail);
    if (path.dirname(e) === e) return abs;
    tail.unshift(path.basename(e));
  }
}

const parts = (p: string): number => p.slice(path.parse(p).root.length).split(/[\\/]+/).filter(Boolean).length;

// Pin both the shallow side (zero lstat calls) and a deep missing-prefix cut.
test("firstMissing counts path parts before touching the disk", () => {
  const root = trackedTmp("pf-prefix-count-");
  const head = path.join(root, "missing");
  const orig = fs.lstatSync;
  const real = fs.realpathSync.native;
  const looked: string[] = [];
  const resolved: string[] = [];
  const cjs = nodeFs as { lstatSync: unknown };
  cjs.lstatSync = (...args: Parameters<typeof orig>) => { looked.push(String(args[0])); return orig(...args); };
  fs.realpathSync.native = ((...args: Parameters<typeof real>) => { resolved.push(String(args[0])); return real(...args); }) as typeof real;
  syncBuiltinESMExports();
  try {
    for (const n of [31, 32, 33, 72]) {
      const tail = Array.from({ length: n - parts(head) }, () => "x").join(path.sep);
      const p = `${head}${path.sep}${tail}${path.sep.repeat(2)}`;
      looked.length = 0;
      assert.deepEqual(firstMissing(p), n <= 32 ? null : { head, tail });
      assert.equal(looked.at(-1), n <= 32 ? undefined : head);
      assert.ok(!looked.includes(p));
      resolved.length = 0;
      const now = longForm(process.platform, p, nativeResolver);
      assert.equal(resolved[0], n <= 32 ? p : head);
      assert.equal(now, oldLongForm(p, nativeResolver));
    }
  } finally {
    cjs.lstatSync = orig;
    fs.realpathSync.native = real;
    syncBuiltinESMExports();
  }
});

test("longForm equals the original walk for seeded disk paths and injected look-ups", () => {
  const root = trackedTmp("pf-long-form-");
  const late = path.join(root, ...Array<string>(12).fill("d"));
  const win = process.platform === "win32";
  const closed: string[] = [];
  for (const at of [root, late]) {
    const live = path.join(at, "Live");
    const dir = path.join(at, "closed");
    fs.mkdirSync(live, { recursive: true });
    fs.mkdirSync(path.join(dir, "child"), { recursive: true });
    fs.writeFileSync(path.join(live, "file"), "x");
    fs.symlinkSync(live, path.join(at, "link"), win ? "junction" : "dir");
    fs.symlinkSync(path.join(at, "absent"), path.join(at, "dangling"), win ? "junction" : "dir");
    if (!win) fs.chmodSync(dir, 0);
    closed.push(dir);
  }
  try {
    const rand = mulberry32(126);
    const prefixes = ["Live", "live", "link", "dangling", "closed", "closed/child", "missing", "link/file", "missing/../link"];
    const pieces = ["new", "file", "FILE", "child", "..", ".", "", "α", "link", "dangling", "closed"];
    let cuts = 0;
    for (const at of [root, late]) for (const n of [31, 32, 33, 72]) for (let i = 0; i < 60; i++) {
      const head = `${at}${path.sep}${prefixes[i % prefixes.length]}`;
      const rest = Array.from({ length: Math.floor(rand() * 6) }, () => pieces[Math.floor(rand() * pieces.length)]);
      const fill = Array<string>(n - parts(head) - rest.filter(Boolean).length).fill("x");
      const p = head + path.sep + (i % 3 ? [...fill, ...rest] : [...rest, ...fill]).join(i % 2 ? path.sep : "/") + (i % 4 ? "" : path.sep);
      cuts += Number(firstMissing(p) !== null);
      if (n <= 32) assert.equal(firstMissing(p), null, p);
      assert.equal(longForm(process.platform, p, nativeResolver), oldLongForm(p, nativeResolver), p);
    }
    assert.ok(cuts > 0);
    const missing = path.join(root, "missing");
    const child = path.join(missing, ...Array<string>(40).fill("x"), "file");
    const stub = (p: string): string | null => p === child ? path.join(root, "Live", "file") : null;
    assert.ok(firstMissing(child));
    assert.equal(longForm(process.platform, child, stub), oldLongForm(child, stub));
  } finally {
    if (!win) for (const dir of closed) fs.chmodSync(dir, 0o700);
  }
});

test("darwin firstMissing bounds missing paths with named forks anywhere", { skip: process.platform !== "darwin" }, () => {
  const root = trackedTmp("pf-fork-count-");
  const file = path.join(root, "file");
  fs.writeFileSync(file, "data");
  const named = "..namedfork";
  const missing = path.join(root, "absent");
  const run = Array<string>(2000).fill("x");
  const cases = [
    { head: missing, tail: [named, ...run] },
    { head: missing, tail: [...run, named, ...run] },
    { head: missing, tail: [...run, named] },
    { head: `${file}/${named}/${named}`, tail: Array<string>(2000).fill(named) },
  ];
  const orig = fs.lstatSync;
  const cjs = nodeFs as { lstatSync: unknown };
  const looked: string[] = [];
  cjs.lstatSync = (...args: Parameters<typeof orig>) => { looked.push(String(args[0])); return orig(...args); };
  syncBuiltinESMExports();
  try {
    const cuts = cases.map(({ head, tail }) => {
      looked.length = 0;
      const cut = firstMissing(`${head}/${tail.join("/")}`);
      assert.ok(looked.length <= parts(head));
      return { head: cut?.head, lastLook: looked.at(-1), tailMatches: cut?.tail === tail.join("/") };
    });
    assert.deepEqual(cuts, cases.map(({ head }) => ({ head, lastLook: head, tailMatches: true })));
  } finally {
    cjs.lstatSync = orig;
    syncBuiltinESMExports();
  }
});

test("darwin named forks keep the old spelling, containment and folder walk", { skip: process.platform !== "darwin" }, (t) => {
  const root = trackedTmp("pf-fork-walk-");
  const top = path.join(root, "top");
  const alias = path.join(root, "alias");
  const deep = Array<string>(40).fill("d").join("/");
  fs.mkdirSync(`${top}/${deep}/folder`, { recursive: true });
  fs.symlinkSync(top, alias, "dir");
  for (const leaf of ["with-fork", "without-fork"]) fs.writeFileSync(`${top}/${deep}/${leaf}`, "data");
  try {
    fs.writeFileSync(`${top}/${deep}/with-fork/..namedfork/rsrc`, "fork");
  } catch (e) {
    if (!["ENOTSUP", "ENOTDIR", "ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    t.skip("the test volume does not support resource forks");
    return;
  }
  const c = { cwd: top, root: top, noTmp: true };
  const old = { ...c, realpath: nativeResolver, exists: (p: string) => {
    try { fs.lstatSync(p); return true; } catch { return false; }
  } };
  const spelling = (p: string): string => realSpelling("darwin", p, realDefault);
  const oldSpelling = (p: string): string => oldLongForm(p, nativeResolver);
  for (const leaf of ["with-fork", "without-fork", "folder", "missing"]) {
    for (const name of ["..namedfork", "..NAMEDFORK"]) {
      for (const tail of ["", "/rsrc", "/rsrc/x", "/rsrc/x/" + "x/".repeat(37) + "leaf", "/..namedfork/rsrc/x"]) {
        const p = `${alias}/${deep}/${leaf}/${name}${tail}`;
        assert.equal(longForm("darwin", p, nativeResolver), oldSpelling(p), p);
        assert.equal(realPlace("darwin", top, p, spelling, true), realPlace("darwin", top, p, oldSpelling), p);
        for (const write of [false, true]) for (const link of [false, true]) {
          assert.equal(contained(c, top, p, write, undefined, link), contained(old, top, p, write, undefined, link), p);
        }
        const spellingOf = (ctx: typeof c): string | undefined => {
          let result: string | undefined;
          handoffTarget({ ...ctx, handoffWrite: (_, real) => { result = real; return true; } }, top, p);
          return result;
        };
        assert.equal(spellingOf(c), spellingOf(old), p);
      }
    }
  }
});

test("missing-prefix cuts preserve the old dirname spelling across separator runs", () => {
  const root = trackedTmp("pf-separator-walk-");
  const plat = process.platform;
  fs.writeFileSync(path.join(root, "file"), "data");
  for (const sep of plat === "win32" ? ["/", "\\", "/\\"] : ["/"]) for (const count of [2, 3]) {
    const run = sep.repeat(count);
    for (const leaf of ["file", "absent"]) {
      const missing = `${root}${path.sep}${leaf}${leaf === "file" ? run + "child" : ""}`;
      for (const n of [31, 32, 33, 72]) {
        const tail = Array<string>(n - parts(missing)).fill("x").join(run);
        const p = `${missing}${run}${tail}`;
        assert.deepEqual(firstMissing(p), n <= 32 ? null : { head: path.dirname(`${missing}${run}x`), tail });
        assert.equal(longForm(plat, p, nativeResolver), oldLongForm(p, nativeResolver), p);
      }
    }
  }
});

test("darwin separator runs do not cut above an existing resource fork", { skip: process.platform !== "darwin" }, (t) => {
  const root = trackedTmp("pf-fork-separators-");
  const top = `${root}/top`;
  const alias = `${root}/alias`;
  const outside = `${root}/outside`;
  fs.mkdirSync(top);
  fs.mkdirSync(outside);
  fs.symlinkSync(top, alias, "dir");
  const fork = `${outside}/forked`;
  fs.writeFileSync(fork, "data");
  try {
    fs.writeFileSync(`${fork}/..namedfork/rsrc`, "fork");
  } catch (e) {
    if (!["ENOTSUP", "ENOTDIR", "ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    t.skip("the test volume does not support resource forks");
    return;
  }
  const c = { cwd: top, root: top, noTmp: true };
  const old = { ...c, realpath: nativeResolver, exists: (p: string) => {
    try { fs.lstatSync(p); return true; } catch { return false; }
  } };
  const spell = (p: string): string => realSpelling("darwin", p, realDefault);
  const oldSpell = (p: string): string => oldLongForm(p, nativeResolver);
  const spellingOf = (ctx: typeof c, p: string): string | undefined => {
    let result: string | undefined;
    handoffTarget({ ...ctx, handoffWrite: (_, real) => { result = real; return true; } }, top, p);
    return result;
  };
  for (const n of [31, 32, 33, 52]) {
    const deep = Array<string>(n - parts(alias) - 3).fill("d").join("/");
    const dir = `${top}/${deep}`;
    fs.mkdirSync(`${dir}/folder`, { recursive: true });
    for (const leaf of ["with-fork", "without-fork"]) fs.writeFileSync(`${dir}/${leaf}`, "data");
    fs.writeFileSync(`${dir}/with-fork/..namedfork/rsrc`, "fork");
    fs.symlinkSync(fork, `${dir}/file-link`);
    fs.symlinkSync(`${dir}/missing`, `${dir}/dangling`);
    fs.symlinkSync(`${dir}/folder`, `${dir}/dir-link`, "dir");
    const intoTop = `${outside}/link-${n}`;
    fs.symlinkSync(`${dir}/with-fork`, intoTop);
    for (const count of [2, 3]) {
      const run = "/".repeat(count);
      const direct = `${alias}/${deep}/with-fork`;
      assert.ok(fs.lstatSync(`${direct}${run}..namedfork/rsrc`).isFile());
      for (const file of [direct, `${alias}/${deep}/file-link`, intoTop]) {
        const resource = `${file}${run}..namedfork/rsrc`;
        const cut = firstMissing(`${resource}/x`);
        assert.ok(cut === null || cut.head.length >= resource.length, `cut above ${resource}: ${cut?.head}`);
        assert.equal(realPlace("darwin", top, `${resource}/x`, spell, true), realPlace("darwin", top, `${resource}/x`, oldSpell));
      }
    }
    for (const a of [1, 2, 3]) for (const b of [1, 2, 3]) {
      if (a === 1 && b === 1) continue;
      for (const name of ["with-fork", "without-fork", "file-link", "dangling", "dir-link", "missing"]) for (const tail of ["", "/x"]) {
        const p = `${alias}/${deep}/${name}${"/".repeat(a)}..namedfork${"/".repeat(b)}rsrc${tail}`;
        assert.equal(longForm("darwin", p, nativeResolver), oldSpell(p), p);
        assert.equal(spell(p), oldSpell(p), p);
        assert.equal(realPlace("darwin", top, p, spell, true), realPlace("darwin", top, p, oldSpell), p);
        for (const write of [false, true]) for (const link of [false, true]) {
          assert.equal(contained(c, top, p, write, undefined, link), contained(old, top, p, write, undefined, link), p);
        }
        assert.equal(spellingOf(c, p), spellingOf(old, p), p);
      }
    }
  }
});

test("win32 missing-prefix shortcuts use both separators and leave dot components to the original walk", { skip: process.platform !== "win32" }, () => {
  const root = trackedTmp("pf-win-missing-");
  fs.writeFileSync(path.join(root, "file"), "x");
  for (const sep of ["/", "\\"]) {
    const missing = `${root}${sep}missing`;
    for (const n of [31, 32, 33, 72]) {
      const tail = Array<string>(n - parts(missing)).fill("x").join(sep);
      const child = `${missing}${sep}${tail}`;
      assert.throws(() => fs.lstatSync(child), { code: "ENOENT" });
      assert.deepEqual(firstMissing(child), n <= 32 ? null : { head: missing, tail });
      for (const dot of [".", ".."]) for (const p of [`${missing}${sep}${dot}${sep}${tail}`, `${child}${sep}${dot}${sep}file`]) {
        assert.equal(firstMissing(p), null);
        assert.equal(longForm("win32", p, nativeResolver), oldLongForm(p, nativeResolver));
      }
    }
    assert.throws(() => fs.lstatSync(`${root}${sep}file${sep}child`), (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR");
    const withParent = `${missing}${sep}..${sep}file`;
    assert.ok(fs.lstatSync(withParent).isFile());
    const overlong = `${root}${sep}${"x".repeat(32_768)}`;
    const tail = Array<string>(40).fill("x").join(sep);
    assert.throws(() => fs.lstatSync(overlong), (error: NodeJS.ErrnoException) => ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code ?? ""));
    assert.deepEqual(firstMissing(`${overlong}${sep}${tail}`), { head: overlong, tail });
  }
});
