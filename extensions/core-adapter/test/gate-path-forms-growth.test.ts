import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateEvaluate, type GateDeps } from "../gate.ts";
import { normPath, type Resolver } from "../pathnorm.ts";
import { foldFor, formsOf, realDeep, slash } from "../pathrules.ts";
import { trackedTmp } from "./_tmpbase.ts";

for (const platform of ["linux", "darwin", "win32"]) test(`formsOf keeps the old lexical and resolved spellings on ${platform}`, () => {
  const win = platform === "win32";
  const x = win ? path.win32 : path.posix;
  const cwd = win ? "C:\\Work\\Sub" : "/Work/Sub";
  const resolver: Resolver = (p) => p === cwd ? x.resolve(cwd, "../Real") : null;
  const words = [
    "relative", "./a/../MiXeD", "a///b//", "a\\\\b\\", "//MiXeD///Absolute/", "", ".", "..",
    "C:/Work/Sub/MiXeD/", "c:\\Work\\Sub\\.\\a\\..\\MiXeD", "C:x", "D:x", "\\root\\leaf",
    "\\\\Host\\Share\\Folder\\", "\\\\?\\C:\\Work\\Mixed\\", "\\\\?\\UNC\\Host\\Share\\Folder",
  ];
  for (const abs of words) {
    const real = realDeep(abs);
    const old = [abs, ...(real ? [real] : []), normPath(platform, abs, cwd, () => null), normPath(platform, abs, cwd, resolver)];
    const expected = [...new Set(old.map((p) => {
      const s = slash(p).replace(/(.)\/$/, "$1");
      return foldFor({ platform }) ? s.toLowerCase() : s;
    }))];
    assert.deepEqual(formsOf(abs, { cwd, platform, resolver }), expected, JSON.stringify(abs));
  }
});

test("whole gate path forms: 4x the length takes at most 5x the time above 50 ms", {
  // Up to three sets of samples per pair; a single pass took about 20 s under CI load.
  timeout: 180_000,
}, (t) => {
  const base = fs.realpathSync.native(trackedTmp("pf-path-growth-"));
  const wt = path.join(base, "work");
  const outside = path.join(base, "outside");
  fs.mkdirSync(wt);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(wt, "link"), process.platform === "win32" ? "junction" : "dir");
  const home = path.join(base, "home");
  const deps: GateDeps = {
    env: (cwd) => ({ cwd, home, platform: process.platform, writeRoots: [wt], scratch: [], child: true, builder: true }),
    roots: () => ({ worktree: wt, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child: true, builder: true, role: "builder", tmpAccess: true }),
    unclassified: "judge",
  };
  const sizes = [12_000, 24_000, 48_000];
  const word = (head: string, n: number): string => `'${`${slash(path.join(wt, head))}${"/x".repeat(n / 2)}`.replaceAll("'", "'\\''")}'`;
  const median = (ns: number[]): number => ns.sort((a, b) => a - b)[Math.floor(ns.length / 2)];
  const tooSlow: string[] = [];
  for (const [shape, line] of [
    ["missing-read", (n: number) => `cat ${word("missing", n)}`],
    ["link-folder-change", (n: number) => `cd ${word("link", n)} && cat f`],
  ] as const) {
    const run = (n: number): number => {
      const command = line(n);
      const start = performance.now();
      const answer = gateEvaluate("bash", { command }, wt, deps);
      const ms = performance.now() - start;
      assert.notEqual(answer.result?.rule, "gate-error");
      return ms;
    };
    run(sizes[0]); // warm the parser before taking samples
    // Time each 4x pair together, alternating order, so changes in load between the start and end of the run do not set the ratio.
    for (const n of sizes) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const pairs = Array.from({ length: 5 }, (_, i) => i % 2 ? [run(4 * n), run(n)].reverse() : [run(n), run(4 * n)]);
        const small = median(pairs.map(([a]) => a));
        const large = median(pairs.map(([, b]) => b));
        const ratio = median(pairs.map(([a, b]) => b / a));
        t.diagnostic(`gate-path-forms-growth ${shape}: attempt=${attempt} ${n}=${small.toFixed(2)}ms ${4 * n}=${large.toFixed(2)}ms ratio=${ratio.toFixed(2)}x`);
        if (large <= 50 || ratio <= 5) break;
        if (attempt === 3) tooSlow.push(`${shape} ${n}->${4 * n}: ${ratio.toFixed(2)}x`);
      }
    }
  }
  assert.deepEqual(tooSlow, []);
});
