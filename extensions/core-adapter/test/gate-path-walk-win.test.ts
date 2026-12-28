import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateEvaluate, type GateDeps } from "../gate.ts";
import { withLookupCache } from "../pathnorm.ts";
import { realDefault, realPlace, realSpelling } from "../pathrules.ts";
import { trackedTmp } from "./_tmpbase.ts";

function distinctDotSpaceParts(room: number): string {
  let body = "";
  for (let i = 0; ; i++) {
    const next = `\\p${i}${i % 2 ? " " : "."}\\.`;
    if (body.length + next.length > room) return body;
    body += next;
  }
}

test("bound the native Windows gate on drive-less folder changes with raw dot parts", {
  skip: process.platform !== "win32" && "needs native Windows filesystem look-ups",
  // 54 size/shape combinations with three whole-gate samples and one isolated realPlace sample each.
  // Growth retries add only whole-gate samples, at most two sets for a failing pair.
  timeout: 216_000,
}, (t) => {
  const base = fs.realpathSync.native(trackedTmp("pf-win-path-walk-"));
  const wt = path.join(base, "work");
  fs.mkdirSync(wt);
  fs.mkdirSync(path.join(base, "outside", "a"), { recursive: true });
  fs.mkdirSync(path.join(base, "existing"));
  fs.writeFileSync(path.join(base, "outside", "file"), "file");
  fs.symlinkSync(path.join(base, "outside", "file"), path.join(base, "file-link"), "file");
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
  type Sample = { elapsed: number; rawCwd: boolean };
  try {
    process.chdir(wt); // A drive-less native lookup uses the process's current drive.
    for (const [shape, head, tail, part] of [
      ["missing-head", `${raw}\\missing`, "", "\\a\\.\\.."],
      ["existing-head", `${raw}\\outside`, "", "\\a\\.\\.."],
      ["back-in-session", `${raw}\\outside`, "\\..\\work", "\\a\\.\\.."],
      ["trailing-dot-folder", raw, "", "\\existing.\\\\sub\\..\\.."],
      ["trailing-separator-file-link", raw, "", "\\file-link\\\\sub\\..\\.."],
      ["missing-head-distinct-dot-space", `${raw}\\missing`, "", distinctDotSpaceParts],
    ] as const) {
      const atFor = (kb: number): string => {
        const room = 1000 * kb - head.length - tail.length;
        const body = typeof part === "string" ? part.repeat(Math.floor(room / part.length)) : part(room);
        return head + body + "\\.".repeat(Math.floor((room - body.length) / 2)) + tail;
      };
      const runFor = (at: string) => {
        const command = `cd '${at.replaceAll("'", "'\\''")}' && cat f`;
        return (): Sample => {
          const gateAt = performance.now();
          const result = gateEvaluate("bash", { command }, wt, deps);
          const elapsed = performance.now() - gateAt;
          return { elapsed, rawCwd: result.segments?.at(-1)?.cwd === at };
        };
      };
      const summarize = (kb: number, runs: Sample[]) => {
        const rawCwd = runs.every((run) => run.rawCwd);
        const samples = runs.map((run) => run.elapsed).sort((a, b) => a - b);
        if (!rawCwd) failures.push(`${shape} ${kb} kB did not reach the gate's final segment as written`);
        if (samples[2] >= 1500) failures.push(`${shape} ${kb} kB reached ${samples[2].toFixed(2)} ms (limit 1500 ms)`);
        return { gateMs: samples[1], rawCwd, samples: samples.map((ms) => ms.toFixed(2)).join(",") };
      };
      const times = new Map<number, number>();
      for (const kb of sizes) {
        const at = atFor(kb);
        const runLarge = runFor(at);
        const { gateMs, rawCwd, samples } = summarize(kb, Array.from({ length: 3 }, runLarge));
        const placeAt = performance.now();
        withLookupCache(() => realPlace("win32", wt, at, spell, true));
        const placeMs = performance.now() - placeAt;
        const smaller = times.get(kb / 4);
        t.diagnostic(`gate-path-walk-win shape=${shape} kb=${kb} gateMs=${gateMs.toFixed(2)} realPlaceMs=${placeMs.toFixed(2)} rawCwd=${rawCwd} samples=${samples}${smaller === undefined ? "" : ` growth4x=${(gateMs / smaller).toFixed(2)}x`}`);
        times.set(kb, gateMs);
        if (smaller === undefined || gateMs <= 50 || gateMs <= smaller * 5) continue;
        const runSmall = runFor(atFor(kb / 4));
        for (let attempt = 2; attempt <= 3; attempt++) {
          const pairs = Array.from({ length: 3 }, (_, i) => i % 2 ? [runLarge(), runSmall()].reverse() : [runSmall(), runLarge()]);
          const small = summarize(kb / 4, pairs.map(([a]) => a));
          const large = summarize(kb, pairs.map(([, b]) => b));
          const ratio = large.gateMs / small.gateMs;
          t.diagnostic(`gate-path-walk-win shape=${shape} attempt=${attempt} ${kb / 4}kb=${small.gateMs.toFixed(2)}ms (${small.samples}) ${kb}kb=${large.gateMs.toFixed(2)}ms (${large.samples}) growth4x=${ratio.toFixed(2)}x`);
          if (large.gateMs <= 50 || large.gateMs <= small.gateMs * 5) break;
          if (attempt === 3) failures.push(`${shape} ${kb / 4} to ${kb} kB grew ${ratio.toFixed(2)}x (limit 5x)`);
        }
      }
    }
  } finally {
    process.chdir(reset);
  }
  assert.deepEqual(failures, []);
});
