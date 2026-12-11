// realpathP / realpathStrictP on a Windows platform: a `\\` path that names no complete `\\server\share` is kept as written (CPython keeps it; the file root is never asked,
// Node would turn it into a path on the cwd's drive).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompatRoot } from "../fsroot-compat.ts";
import { realpathP, realpathStrictP } from "../configvalue.ts";
import { ntAbspath } from "../pynorm.ts";

const fs = new Proxy({} as CompatRoot, { get: (_t, k) => { throw new Error(`the file root was asked: ${String(k)}`); } });
const abs = (p: string): string => ntAbspath(p, "D:\\work", { win32: true, env: {} });

test("realpathP and realpathStrictP keep an incomplete UNC path without asking the file root", () => {
  for (const p of ["\\\\", "\\\\srv", "//", "\\\\srv\\"]) {
    assert.equal(realpathP(fs, p, abs, "win32"), abs(p), p);
    assert.equal(realpathStrictP(fs, p, abs, "win32"), abs(p), p);
  }
  assert.equal(realpathP(fs, "\\\\", abs, "win32"), "\\\\");
});
