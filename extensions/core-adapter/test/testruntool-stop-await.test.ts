// testruntool.ts `stopRun`/`runWrapper`: after an abort the call returns only once the wrapper's `--stop <id>` process has ended, so a caller that removes
// the run's temp folders afterwards does not race the stop helper (a Windows temp-folder removal failed by chance on it).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp } from "./_tmpbase.ts";
import { execTestRun, parseTestRun, type TestRunCall } from "../testruntool.ts";

const call = (input: unknown): TestRunCall => {
  const p = parseTestRun(input);
  assert.ok(p.ok, JSON.stringify(p));
  return p.ok ? p.call : (undefined as never);
};

test("an aborted run resolves only after the --stop process ended", async (t) => {
  const dir = mkTestTmp("test-run-stop-await");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  // fake wrapper: a plain run prints its id line and hangs; --stop takes 700 ms, then leaves a marker file
  const script = path.join(dir, "fake.mjs");
  fs.writeFileSync(script, [
    'import fs from "node:fs";',
    'const argv = process.argv.slice(3);',
    'if (argv.includes("--stop")) setTimeout(() => { fs.writeFileSync(process.env.FAKE_DIR + "/stopped", argv.join(" ")); process.exit(0); }, 700);',
    'else { process.stdout.write("foreman_test_run: run run-1 (pid 1, cwd x)\\n"); setTimeout(() => {}, 60000); }',
  ].join("\n"));
  const ac = new AbortController();
  const p = execTestRun(call({ command: ["npm", "test"] }), { script, cwd: dir, env: { ...process.env, FAKE_DIR: dir }, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 300)); // the wrapper has printed its id line
  ac.abort();
  await p;
  assert.equal(fs.existsSync(path.join(dir, "stopped")), true, "the stop process had ended when the call returned");
  assert.equal(fs.readFileSync(path.join(dir, "stopped"), "utf8"), "--stop run-1");
});
