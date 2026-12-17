// Review f1f6aab5, Part 4.4: the call's deadline also bounds the wait for the `--stop` helper after an abort (the stop goes on in the background and the text says so),
// and a detached run whose setup does not end by the deadline is never answered with "nothing was changed": `not finished` with the id when it printed one, else `action list`.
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

/** A fake wrapper: a plain run prints `startOut` and hangs; `--stop` takes `stopMs`; `--wait` hangs. Its processes end by themselves after 20 s. */
function rig(t: { after: (f: () => void) => void }, startOut: string, stopMs = 0) {
  const dir = mkTestTmp("test-run-deadline-stop");
  const script = path.join(dir, "fake.mjs");
  fs.writeFileSync(script, [
    'import fs from "node:fs";',
    'const argv = process.argv.slice(3);',
    'fs.appendFileSync(process.env.FAKE_DIR + "/calls.jsonl", JSON.stringify(argv) + "\\n");',
    `if (argv.includes("--stop")) setTimeout(() => process.exit(0), ${stopMs});`,
    'else { if (!argv.includes("--wait")) process.stdout.write(process.env.FAKE_START ?? ""); setTimeout(() => {}, 20000); }',
  ].join("\n"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const exec = (extra: object) => ({ script, cwd: dir, env: { ...process.env, FAKE_DIR: dir, FAKE_START: startOut }, child: true, ...extra });
  const calls = (): string[][] => (fs.existsSync(path.join(dir, "calls.jsonl")) ? fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { exec, calls };
}
const START = (id: string): string => `foreman_test_run: run ${id} (pid 1, cwd x)\n`;

test("an abort shortly before the deadline: the call returns by the deadline, not after the slow stop; the text says the stop goes on", async (t) => {
  const r = rig(t, START("run-9"), 3000);
  const ac = new AbortController();
  const t0 = Date.now();
  const p = execTestRun(call({ command: ["npm", "test"], detach: true }), r.exec({ signal: ac.signal, deadlineAt: t0 + 1800 }));
  setTimeout(() => ac.abort(), 1000);
  const res = await p;
  assert.ok(Date.now() - t0 < 2600, `returned at ${Date.now() - t0} ms`);
  assert.match(res.text, /the stop of run run-9 is not finished at the end of this call and goes on in the background/);
  assert.deepEqual(r.calls().find((c) => c.includes("--stop")), ["--stop", "run-9"]);
});

test("a detached run whose setup hangs past the deadline is not answered with 'nothing was changed': it names action list", async (t) => {
  const r = rig(t, "");
  const res = await execTestRun(call({ command: ["npm", "test"], detach: true }), r.exec({ deadlineAt: Date.now() + 700 }));
  assert.equal(res.exit, 3);
  assert.doesNotMatch(res.text, /nothing was changed/);
  assert.match(res.text, /the run may still start: list with action list/);
});

test("a detached run that printed its id and then hangs returns not finished with the id", async (t) => {
  const r = rig(t, START("run-4"));
  const res = await execTestRun(call({ command: ["npm", "test"], detach: true }), r.exec({ deadlineAt: Date.now() + 700 }));
  assert.equal(res.exit, 3);
  assert.equal(res.id, "run-4");
  assert.doesNotMatch(res.text, /nothing was changed/);
  assert.match(res.text, /not finished; call test_run with action wait and this id again/);
  assert.equal(r.calls().some((c) => c.includes("--stop")), false, "reaching the deadline stops nothing");
});
