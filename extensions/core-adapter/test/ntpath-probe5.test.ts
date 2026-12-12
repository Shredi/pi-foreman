// A real Windows host (CPython 3.13.5): test/ntpath-probe5-rows.jsonl (columns in, normpath, splitroot, abspath, realpath, real_of_abs; the host's version line is dropped).
// What it pins: the name the Win32 open reaches (`ntOpenName`, a rule apart from abspath: the realpath of the existing `C:\Windows \System32` is `C:\Windows\System32`),
// and that a path with nothing at the stripped name keeps its text (`C:\ws\.git.\hooks` stays as written).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { realpathP } from "../configvalue.ts";
import type { CompatRoot } from "../fsroot-compat.ts";
import { ntOpenName } from "../pynorm.ts";

const ROWS: { in: string; abspath: string; realpath: string }[] = readFileSync(new URL("./ntpath-probe5-rows.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const abs = (p: string): string => p;
const rootWith = (existing: string[]): CompatRoot =>
  ({ root: "C:\\", realpath: (p: string) => p, lexists: (p: string) => existing.includes(p), lstat: () => null }) as unknown as CompatRoot;

test("existing `C:\\Windows…` forms: the open name is the real path of the host", () => {
  for (const r of ROWS.filter((x) => x.in.startsWith("C:\\Windows"))) assert.equal(ntOpenName(r.in), r.realpath, r.in);
});

test("a device path (`\\\\?\\`, `\\\\.\\`) keeps its text: the open does not normalise it", () => {
  for (const r of ROWS.filter((x) => /^\\\\[?.]\\/.test(x.in))) assert.equal(ntOpenName(r.in), r.in, r.in);
});

test("idempotent on every row (a name already stripped stays)", () => {
  for (const r of ROWS) {
    const n = ntOpenName(r.in);
    if (n !== null) assert.equal(ntOpenName(n), n, r.in);
  }
});

test("realpath asks the root for the stripped name when it exists, and keeps the text when nothing is there", () => {
  for (const r of ROWS.filter((x) => x.in.startsWith("C:\\Windows"))) {
    assert.equal(realpathP(rootWith([r.realpath, "C:\\Windows"]), r.in, abs, "win32"), r.realpath, r.in);
  }
  for (const r of ROWS.filter((x) => /^C:\\(ws|a)\\/.test(x.in) && /[. ]\\/.test(x.in) && !x.in.includes("..\\"))) {
    assert.equal(realpathP(rootWith([]), r.in, abs, "win32"), r.in, r.in);
  }
});

test("a component of nothing but periods is refused", () => {
  assert.equal(ntOpenName("C:\\a\\...\\b"), null);
});
