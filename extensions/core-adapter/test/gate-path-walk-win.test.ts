import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateEvaluate, type GateDeps } from "../gate.ts";
import { withLookupCache } from "../pathnorm.ts";
import { realDefault, realPlace, realSpelling } from "../pathrules.ts";
import { trackedTmp } from "./_tmpbase.ts";

test("bound the native Windows gate on drive-less folder changes with raw dot parts", {
  skip: process.platform !== "win32" && "needs native Windows filesystem look-ups",
  // 27 sizes/shapes, three whole-gate samples each and one isolated realPlace sample.
  timeout: 180_000,
}, (t) => {
  const base = fs.realpathSync.native(trackedTmp("pf-win-path-walk-"));
  const wt = path.join(base, "work");
  fs.mkdirSync(wt);
  fs.mkdirSync(path.join(base, "outside", "a"), { recursive: true });
  const raw = `/${base.slice(path.parse(base).root.length)}`;
  const deps: GateDeps = {
    env: (cwd) => ({ cwd, platform: "win32", writeRoots: [wt], child: true, builder: true }),
    roots: () => ({ worktree: wt, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child: true, builder: true, role: "builder", tmpAccess: true }),
    unclassified: "judge",
  };
  const spell = (p: string): string => realSpelling("win32", p, realDefault);
  const sizes = [1, 2, 4, 8, 12, 16, 24, 32, 48];
  const reset = process.cwd();
  const failures: string[] = [];
  try {
    process.chdir(wt); // A drive-less native lookup uses the process's current drive.
    for (const [shape, head, tail] of [
      ["missing-head", `${raw}\\missing`, ""],
      ["existing-head", `${raw}\\outside`, ""],
      ["back-in-session", `${raw}\\outside`, "\\..\\work"],
    ]) {
      const times = new Map<number, number>();
      for (const kb of sizes) {
        const part = "\\a\\.\\..";
        const room = 1000 * kb - head.length - tail.length;
        const at = head + part.repeat(Math.floor(room / part.length)) + "\\.".repeat(Math.floor((room % part.length) / 2)) + tail;
        const command = `cd '${at.replaceAll("'", "'\\''")}' && cat f`;
        let rawCwd = true;
        const samples = Array.from({ length: 3 }, () => {
          const gateAt = performance.now();
          const result = gateEvaluate("bash", { command }, wt, deps);
          const elapsed = performance.now() - gateAt;
          rawCwd = rawCwd && result.segments?.at(-1)?.cwd === at;
          return elapsed;
        }).sort((a, b) => a - b);
        const gateMs = samples[1];
        const placeAt = performance.now();
        withLookupCache(() => realPlace("win32", wt, at, spell, true));
        const placeMs = performance.now() - placeAt;
        t.diagnostic(`gate-path-walk-win shape=${shape} kb=${kb} gateMs=${gateMs.toFixed(2)} realPlaceMs=${placeMs.toFixed(2)} rawCwd=${rawCwd} samples=${samples.map((ms) => ms.toFixed(2)).join(",")}`);
        if (!rawCwd) failures.push(`${shape} ${kb} kB did not reach the gate's final segment as written`);
        if (samples[2] >= 1500) failures.push(`${shape} ${kb} kB reached ${samples[2].toFixed(2)} ms (limit 1500 ms)`);
        const smaller = times.get(kb / 4);
        if (smaller !== undefined && gateMs > 50 && gateMs > smaller * 5) failures.push(`${shape} ${kb / 4} to ${kb} kB grew ${(gateMs / smaller).toFixed(2)}x (limit 5x)`);
        times.set(kb, gateMs);
      }
    }
  } finally {
    process.chdir(reset);
  }
  assert.deepEqual(failures, []);
});
