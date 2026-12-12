// A real Windows host (CPython 3.13.5, cwd C:\): every row of test/ntpath-probe4-rows.jsonl (inner components that end in a period) for abspath, normpath and realpath(abspath),
// and what it means for a `.git` check on the normalised path.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { realpathP } from "../configvalue.ts";
import type { CompatRoot } from "../fsroot-compat.ts";
import { ntAbspath, ntpath } from "../pynorm.ts";

const CWD = "C:\\Users\\Administrator";
const host = { win32: true, env: {} };
const abs = (p: string): string => ntAbspath(p, CWD, host);
const nodeRoot = { root: "C:\\", realpath: (p: string) => p, lexists: () => false, lstat: () => null } as unknown as CompatRoot;
const ROWS: { in: string; abspath: string; normpath: string; real_of_abs: string }[] = readFileSync(
  new URL("./ntpath-probe4-rows.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));

for (const r of ROWS) {
  test(`ntpath on a Windows host, probe4: ${JSON.stringify(r.in)}`, () => {
    assert.equal(abs(r.in), r.abspath, "abspath");
    assert.equal(ntpath.normpath(r.in), r.normpath, "normpath");
    assert.equal(realpathP(nodeRoot, abs(r.in), abs, "win32"), r.real_of_abs, "realpath(abspath)");
  });
}

test("a path through `.git.` normalises to the `.git` form, so a `.git` check sees it (norm = lower-cased abspath, the host model passed in)", () => {
  const n = abs("C:\\ws\\.git.\\config").toLowerCase();
  assert.equal(n, abs("C:\\ws\\.git\\config").toLowerCase());
  assert.ok(n.split("\\").includes(".git"));
});
