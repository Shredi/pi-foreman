// The win32-host model of `os.path.realpath(os.path.abspath(p))` (a real Windows host, CPython 3.13.5, cwd C:) for paths the file root cannot place: every row of the probe table
// in test/ntpath-probe3-rows.jsonl, the guards (a kept-out path is outside the workspace; the file root is not asked) and the derive_key keys.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import type { CompatRoot } from "../fsroot-compat.ts";
import { realpathP, realpathStrictP } from "../configvalue.ts";
import { ntAbspath, ntpath, ntRealpathUnresolved } from "../pynorm.ts";
import { basename, projectApply, sanitizeKey, scratchDirEscape, workspaceRoot, type ConfigCtx, type D } from "../configcore.ts";

/** A raw path: `|` stands for one backslash, `␠` for a space. */
const R = (t: TemplateStringsArray): string => t.raw[0]!.replaceAll("|", "\\").replaceAll("␠", " ");
const CWD = "C:\\Users\\Administrator";
const abs = (p: string): string => ntAbspath(p, CWD, { win32: true, env: {} });
const asked: string[] = [];
/** The file root as Node places a path (`path.win32.resolve`): what a Windows host's FileRoot hands back for a path it can place. */
const nodeRoot = { root: "C:\\", realpath: (p: string) => path.win32.resolve(CWD, p), lexists: (p: string) => (asked.push(p), false), lstat: (p: string) => (asked.push(p), null) } as unknown as CompatRoot;
const real = (p: string): string => realpathP(nodeRoot, abs(p), abs, "win32");

// [input, realpath(abspath(input))] from probe2 (the realpath(p) column is for a raw p; derive_key always passes abspath)
const PROBE2: [string, string][] = [
  [R`|||.|pipe|n`, R`|||.|pipe|n`],
  [R`||||?|C:|x`, R`|||?|C:|x`], // 3.13.5 lost the separator (`|||?|C:x`); CPython 3.14 and the CI's 3.13.17 keep it, see ntRealpathUnresolved
  [R`|||x|y`, R`|||x|y`],
  [R`||||x`, R`|||x`],
  [R`||.|pipe|n`, R`||.|pipe|n`],
  [R`||?|C:|x`, R`||?|C:|x`],
  [R`||`, R`||`],
  [R`|||`, R`|||`],
  [R`||||`, R`|||`],
  [R`||?|C:|Windows`, R`||?|C:|Windows`],
  [R`||||?|C:|Windows`, R`|||?|C:|Windows`],
  [R`C:|x`, R`C:|x`],
  [R`C:|Windows`, R`C:|Windows`],
];
for (const [i, want] of PROBE2) test(`realpath(abspath(p)) on a Windows host, probe2: ${JSON.stringify(i)}`, () => assert.equal(real(i), want));

// probe3: [input, normpath, splitroot, abspath, realpath(abspath)]
const PROBE3: { in: string; normpath: string; splitroot: string[]; abspath: string; real_of_abs: string }[] = readFileSync(
  new URL("./ntpath-probe3-rows.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));
for (const r of PROBE3) {
  test(`ntpath on a Windows host, probe3: ${JSON.stringify(r.in)}`, () => {
    assert.equal(ntpath.normpath(r.in), r.normpath, "normpath");
    assert.deepEqual(ntpath.splitroot(r.in), r.splitroot, "splitroot");
    assert.equal(abs(r.in), r.abspath, "abspath");
    assert.equal(real(r.in), r.real_of_abs, "realpath(abspath)");
  });
}

test("the unresolved realpath puts the split-off parts back with a plain separator (CPython >= 3.14 / 3.13.17), a part with a drive included", () => {
  assert.equal(ntRealpathUnresolved(R`|||?|C:|x`), R`|||?|C:|x`);
  assert.equal(ntRealpathUnresolved(R`||||?|C:|x`), R`||||?|C:|x`);
  assert.equal(ntRealpathUnresolved(R`|||?|a|b`), R`|||?|a|b`);
  assert.equal(ntRealpathUnresolved(R`||`), R`||`);
});

test("a relative path, `.` and `..` included, is one the file root answers for: its links are followed, and no `.` or `..` is left", () => {
  const linked = { ...nodeRoot, realpath: (p: string) => path.win32.resolve(CWD, p).replace(CWD, "C:\\real") } as unknown as CompatRoot;
  for (const [p, want] of [[".", "C:\\real"], [".\\", "C:\\real"], ["./a.txt", "C:\\real\\a.txt"], ["a", "C:\\real\\a"], ["a\\..", "C:\\real"], ["..", "C:\\Users"], ["..\\wt", "C:\\Users\\wt"], ["./../wt", "C:\\Users\\wt"]] as const) {
    assert.equal(realpathP(linked, p, abs, "win32"), want, p);
    assert.equal(realpathStrictP(linked, p, abs, "win32"), want, p);
  }
});

// Python's keys (the CI failures), derive_key under the win32-host model
/** derive_key under the win32-host model: the real path of the abspath, its basename, the sha1 of its norm (abspath and lower case; the host model is passed in, a Mac does not run GetFullPathNameW). */
const deriveKey = (_c: ConfigCtx, ws: string): string => {
  const r = real(ws);
  const base = basename(r.replace(/[/\\]+$/, ""), "win32") || "root";
  return sanitizeKey(`${base}-${createHash("sha1").update(abs(r).toLowerCase()).digest("hex").slice(0, 8)}`);
};
test("derive_key inputs of the Windows CI failure give Python's keys", () => {
  assert.equal(deriveKey(ctx(), R`|||.|pipe|n`), "n-96a4f6f8");
  assert.equal(deriveKey(ctx(), R`||||?|C:|x`), "x-590303f7");
});

const ctx = (): ConfigCtx => ({ fs: nodeRoot, env: {}, cwd: CWD, platform: "win32", root: "C:\\repo" } as unknown as ConfigCtx);

test("GUARD: a path kept out of the file root stays outside the workspace (trace.dir is dropped), the file root is not asked, workspaceRoot is never wider than the dir", () => {
  asked.length = 0;
  const c = { ...ctx(), cwd: "C:\\proj" } as ConfigCtx;
  const outside = [R`|||x|y`, R`||||?|C:|x`, R`|||.|pipe|n`, R`||`, R`||srv|`];
  for (const p of outside) {
    // an absolute trace.dir wins over the project dir in the join: it names a path the file root cannot place, which is no path below the workspace `C:\proj`
    const warnings: string[] = [];
    const out = projectApply(c, new Map() as D, new Map([["trace", new Map([["dir", p]])]]) as D, warnings, "project", "C:\\proj");
    assert.equal((out.get("trace") as D).has("dir"), false, p);
    assert.deepEqual(warnings, ["project trace.dir ignored: it must resolve inside the workspace"], p);
    // as a workspace of its own the path is its own root: nothing above it on the cwd's drive is looked at
    assert.equal(workspaceRoot(c, abs(p)), real(p), p);
    assert.equal(realpathStrictP(nodeRoot, abs(p), abs, "win32"), real(p), p);
  }
  assert.equal(scratchDirEscape(c, "scratch", "C:\\proj"), null);
  assert.deepEqual(asked.filter((a) => a.includes("?") || a.includes("pipe") || a.includes("srv")), [], "the file root was not asked about a kept-out path");
});
