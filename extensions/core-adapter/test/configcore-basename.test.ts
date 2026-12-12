// derive_key's basename follows CPython's flavour: ntpath.basename is `split(p)[1]` over `splitroot` (a drive, a UNC share root and a lone root have no tail), posixpath after the last `/`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { basename } from "../configcore.ts";

test("basename on win32: a drive, a UNC share and a lone root have no base (derive_key falls back to `root`)", () => {
  for (const p of ["C:", "c:", "\\\\server\\share", "//server/share", "\\\\a\\b", "\\", "/", "\\\\", ""]) assert.equal(basename(p, "win32"), "", JSON.stringify(p));
  assert.equal(basename("C:\\work\\proj", "win32"), "proj");
  assert.equal(basename("C:/work/proj", "win32"), "proj");
  assert.equal(basename("\\\\server\\share\\proj", "win32"), "proj");
  assert.equal(basename("C:rel", "win32"), "rel");
  assert.equal(basename("a\\b/c", "win32"), "c");
});

test("basename on posix: after the last slash only; a backslash is a name character", () => {
  assert.equal(basename("/a/b", "linux"), "b");
  assert.equal(basename("/a\\b", "darwin"), "a\\b");
  assert.equal(basename("\\\\server\\share", "linux"), "\\\\server\\share");
  assert.equal(basename("C:", "linux"), "C:");
});
