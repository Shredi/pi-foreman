// Unit and parity tests of pynorm.ts (safe_ops.norm and the os.path flavours). The fuzz targets norm, norm_nt, path_ops_posix and path_ops_nt sweep the same code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isCaseInsensitive, norm, ntAbspath, ntNormcase, ntpath, posixpath, pyPathFor } from "../pynorm.ts";
import { needPython } from "./_parity.ts";
import { pyBatch } from "./_parity-fuzz.ts";
import * as path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");

test("posixpath: normpath keeps two leading slashes, collapses one or three, resolves dots", () => {
  const n = (p: string): string => posixpath.normpath(p);
  assert.equal(n(""), ".");
  assert.equal(n("//a"), "//a");
  assert.equal(n("///a"), "/a");
  assert.equal(n("/../a"), "/a");
  assert.equal(n("a/../.."), "..");
  assert.equal(n("a//b/./c/"), "a/b/c");
  assert.equal(n("../a/.."), "..");
});

test("posixpath: join and abspath", () => {
  assert.equal(posixpath.join("a", "b"), "a/b");
  assert.equal(posixpath.join("a/", "b"), "a/b");
  assert.equal(posixpath.join("a", "/b"), "/b");
  assert.equal(posixpath.join("", "b"), "b");
  assert.equal(posixpath.abspath("x/../y", "/cwd"), "/cwd/y");
  assert.equal(posixpath.abspath("/p//q", "/cwd"), "/p/q");
  assert.equal(posixpath.isabs("/x"), true);
  assert.equal(posixpath.isabs("x"), false);
});

test("ntpath: splitroot, isabs, join, normpath, normcase", () => {
  assert.deepEqual(ntpath.splitroot("C:\\a\\b"), ["C:", "\\", "a\\b"]);
  assert.deepEqual(ntpath.splitroot("C:a"), ["C:", "", "a"]);
  assert.deepEqual(ntpath.splitroot("//srv/share/x"), ["//srv/share", "/", "x"]);
  assert.deepEqual(ntpath.splitroot("\\\\srv"), ["\\\\srv", "", ""]);
  assert.deepEqual(ntpath.splitroot("/a"), ["", "/", "a"]);
  assert.equal(ntpath.isabs("C:/x"), true);
  assert.equal(ntpath.isabs("C:x"), false);
  assert.equal(ntpath.isabs("\\x"), false);
  assert.equal(ntpath.isabs("\\\\h\\s"), true);
  assert.equal(ntpath.join("C:\\a", "b"), "C:\\a\\b");
  assert.equal(ntpath.join("C:\\a", "D:\\b"), "D:\\b");
  assert.equal(ntpath.join("C:\\a", "\\b"), "C:\\b");
  assert.equal(ntpath.join("C:", "b"), "C:b");
  assert.equal(ntpath.normpath("C:/a/./b/../c"), "C:\\a\\c");
  assert.equal(ntpath.normpath("C:\\.."), "C:\\");
  assert.equal(ntpath.normpath(""), ".");
  assert.equal(ntpath.normcase("C:/Users/X"), "c:\\users\\x");
});

test("norm: normcase of abspath, lower-cased on win32 and darwin only", () => {
  assert.equal(norm("/A/b/../C", { cwd: "/w", platform: "linux" }), "/A/C");
  assert.equal(norm("/A/b/../C", { cwd: "/w", platform: "darwin" }), "/a/c");
  assert.equal(norm("Rel/X", { cwd: "/W", platform: "darwin" }), "/w/rel/x");
  assert.equal(norm("Rel/X", { cwd: "C:\\W", platform: "win32" }), "c:\\w\\rel\\x");
  assert.equal(isCaseInsensitive("win32") && isCaseInsensitive("darwin") && !isCaseInsensitive("linux"), true);
  assert.equal(pyPathFor("win32"), ntpath);
  assert.equal(pyPathFor("linux"), posixpath);
});

test("norm agrees with safe_ops.norm on the host platform for a fixed list", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const inputs = ["", ".", "a/b", "/A//b/../C", "//x", "///x", "..", "../..", "/..", "~/x", "ÄÖ/ß", "a\\b", "C:\\x"];
  const answers = pyBatch(py, { file: path.join(REPO, "scripts", "safe_ops.py"), func: "norm", inputs });
  assert.deepEqual(answers, inputs.map((i) => ({ ok: norm(i, { cwd: process.cwd(), platform: process.platform }) })));
});

test("ntAbspath on a win32 host: a drive-relative path on another drive resolves against the drive root (GetFullPathNameW)", () => {
  const host = { win32: true, env: {} };
  assert.equal(ntAbspath("z:rel", "C:\\work", host), "Z:\\rel");
  assert.equal(ntAbspath("z:", "C:\\work", host), "Z:\\");
  assert.equal(ntAbspath("z:a\\..\\b", "C:\\work", host), "Z:\\b");
});

test("ntAbspath on a win32 host: the cwd's own drive is cwd-relative (any case), a per-drive `=Z:` directory wins over the root", () => {
  assert.equal(ntAbspath("c:rel", "C:\\work", { win32: true, env: {} }), "C:\\work\\rel");
  assert.equal(ntAbspath("C:", "C:\\work", { win32: true, env: {} }), "C:\\work");
  assert.equal(ntAbspath("z:rel", "C:\\work", { win32: true, env: { "=Z:": "Z:\\proj" } }), "Z:\\proj\\rel");
  assert.equal(ntAbspath("z:rel", "C:\\work", { win32: true, env: { "=Z:": "C:\\other" } }), "Z:\\rel");
});

test("ntAbspath on a non-win32 host keeps the pure-Python fallback: join(cwd, p) then normpath", () => {
  assert.equal(ntAbspath("z:rel", "C:\\work", { win32: false, env: {} }), "z:rel");
  assert.equal(ntAbspath("rel", "C:\\work", { win32: true, env: {} }), "C:\\work\\rel");
});

test("ntNormcase on a win32 host keeps U+0130 (LCMapStringEx); elsewhere str.lower", () => {
  assert.equal(ntNormcase("A/İ", true), "a\\İ");
  assert.equal(ntNormcase("A/İ", false), "a\\i\u0307");
});

test("ntAbspath on a win32 host models GetFullPathNameW: the log's fuzz kinds (empty UNC share, trailing spaces and dots, drive letter case kept)", () => {
  const host = { win32: true, env: {} };
  const abs = (p: string): string => ntAbspath(p, "C:\\work", host);
  assert.equal(abs("\\\\c:/\\n"), "\\\\c:\\n"); // empty share: the doubled separator folds
  assert.equal(abs("\\\\srv\\share\\a\\..\\..\\b"), "\\\\srv\\share\\b"); // `..` stops at the share
  assert.equal(abs("\\\\"), "\\\\");
  assert.equal(abs("\\\\srv"), "\\\\srv");
  assert.equal(abs("\\\\srv\\share\\"), "\\\\srv\\share\\");
  assert.equal(abs("\\\\?\\c:\\a. "), "\\\\?\\c:\\a"); // a device path loses the trailing spaces and dots of its last component (real Windows host)
  assert.equal(abs("a\\bD:\\Users\\xtrail "), "C:\\work\\a\\bD:\\Users\\xtrail");
  assert.equal(abs("x.\\y. . "), "C:\\work\\x\\y"); // the inner `x.` loses its one trailing period (real Windows host, test/ntpath-probe4-rows.jsonl)
  assert.equal(abs("c:\\a\\..."), "c:\\a\\");
  assert.equal(abs("c:\\A\\b"), "c:\\A\\b"); // the drive letter's case is kept for an absolute path
  assert.equal(abs("\\x"), "C:\\x");
  assert.equal(abs(".."), "C:\\");
  assert.equal(abs("a\0b"), "C:\\work\\a\0b"); // a NUL, no drive or root: joined with the cwd
  assert.equal(abs("z:rel\0"), "Z:\\rel\0"); // a NUL: the fallback joins the full name of `z:` (no =Z: entry: the root) with the rest
  assert.equal(abs("\\x\0"), "C:\\x\0"); // a root without a drive: the cwd's drive
  assert.equal(ntAbspath("\\\\c:/\\n", "C:\\work", { win32: false, env: {} }), "\\\\c:\\\\n"); // other hosts keep normpath's result
});
