import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateEvaluate, type GateDeps } from "../gate.ts";
import { withLookupCache } from "../pathnorm.ts";
import { realDefault, realPlace, realSpelling } from "../pathrules.ts";
import { trackedTmp } from "./_tmpbase.ts";

test("measure the native Windows gate on drive-less folder changes with raw dot parts", {
  skip: process.platform !== "win32" && "needs native Windows filesystem look-ups",
  // Up to 27 sizes across the three shapes, with a second measurement for each.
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
  let calls = 0;
  try {
    process.chdir(wt); // A drive-less native lookup uses the process's current drive.
    for (const [shape, head, tail] of [
      ["missing-head", `${raw}\\missing`, ""],
      ["existing-head", `${raw}\\outside`, ""],
      ["back-in-session", `${raw}\\outside`, "\\..\\work"],
    ]) {
      let measurePlace = true;
      for (const kb of sizes) {
        const part = "\\a\\.\\..";
        const room = 1000 * kb - head.length - tail.length;
        const at = head + part.repeat(Math.floor(room / part.length)) + "\\.".repeat(Math.floor((room % part.length) / 2)) + tail;
        const command = `cd '${at.replaceAll("'", "'\\''")}' && cat f`;
        const gateAt = performance.now();
        const result = gateEvaluate("bash", { command }, wt, deps);
        const gateMs = performance.now() - gateAt;
        calls++;
        const placeAt = performance.now();
        if (measurePlace) withLookupCache(() => realPlace("win32", wt, at, spell, true));
        const placeMs = measurePlace ? performance.now() - placeAt : null;
        const rawCwd = result.segments?.at(-1)?.cwd === at;
        t.diagnostic(`gate-path-walk-win shape=${shape} kb=${kb} gateMs=${gateMs.toFixed(2)} realPlaceMs=${placeMs?.toFixed(2) ?? "stopped"} rawCwd=${rawCwd}`);
        // Stop the stand-alone probe at its own cutoff; it cannot cut off gate measurements.
        if (placeMs !== null && placeMs > 1500) measurePlace = false;
        if (gateMs > 1500) break;
      }
    }
  } finally {
    process.chdir(reset);
  }
  assert.ok(calls > 0);
});
