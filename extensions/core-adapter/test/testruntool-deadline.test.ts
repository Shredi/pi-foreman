// T5 (plan test-wait, Part 4.4): a child `test_run` call has one deadline (`TestRunExec.deadlineAt`, started in the tool_call hook). `execute` waits at most the
// time left: `wait` passes max(1, remaining) as `--max`; a run whose setup hangs returns `exit 3` with the "may still start" line; a run that printed its id returns
// `not finished` and the id. Reaching the deadline never stops a run; only an abort of the call stops the run it started.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp } from "./_tmpbase.ts";
import { CHILD_WAIT_S, execTestRun, parseTestRun, type TestRunCall, type TestRunExec } from "../testruntool.ts";

const call = (input: unknown): TestRunCall => {
  const p = parseTestRun(input);
  assert.ok(p.ok, JSON.stringify(p));
  return p.ok ? p.call : (undefined as never);
};

type Plan = Partial<Record<"run" | "wait" | "stop", { out: string; exit?: number; hang?: boolean }>>;

/** A fake wrapper (as in testruntool-child.test.ts) that records each argv and its pid; a hanging fake ends by itself after 20 s and is killed at the test's end. */
function rig(t: { after: (f: () => void) => void }, plan: Plan) {
  const dir = mkTestTmp("test-run-deadline");
  const script = path.join(dir, "fake.mjs");
  fs.writeFileSync(script, [
    'import fs from "node:fs";',
    'const dir = process.env.FAKE_DIR;',
    'const argv = process.argv.slice(3);',
    'fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify(argv) + "\\n");',
    'fs.appendFileSync(dir + "/pids", process.pid + "\\n");',
    'const plan = JSON.parse(fs.readFileSync(dir + "/plan.json", "utf8"));',
    'const p = plan[argv.includes("--wait") ? "wait" : argv.includes("--stop") ? "stop" : "run"] ?? { out: "" };',
    'process.stdout.write(p.out);',
    'if (p.hang) setTimeout(() => {}, 20000); else process.exit(p.exit ?? 0);',
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
  t.after(() => {
    for (const l of fs.existsSync(path.join(dir, "pids")) ? fs.readFileSync(path.join(dir, "pids"), "utf8").split("\n").filter(Boolean) : []) {
      try {
        process.kill(Number(l), "SIGKILL");
      } catch { /* already gone */ }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  const exec = (extra: Partial<TestRunExec> = {}): TestRunExec => ({ script, cwd: dir, env: { ...process.env, FAKE_DIR: dir }, child: true, ...extra });
  const calls = (): string[][] => (fs.existsSync(path.join(dir, "calls.jsonl")) ? fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, exec, calls };
}

const START = (id: string, log: string): string => `foreman_test_run: run ${id} detached; log ${log}; collect with: foreman test-run --wait ${id}\n`;
const maxOf = (argv: string[] | undefined): number => Number(argv?.[argv.indexOf("--max") + 1]);

test("the child wait budget is 150 s", () => {
  assert.equal(CHILD_WAIT_S, 150);
});

test("a child wait passes the time left to the deadline as --max (at least 1)", async (t) => {
  const r = rig(t, { wait: { out: "foreman_test_run: run w-1 running for 2 min\n", exit: 3 } });
  await execTestRun(call({ action: "wait", id: "w-1", max: 140 }), r.exec({ deadlineAt: Date.now() + 20_500 }));
  const left = maxOf(r.calls()[0]);
  assert.ok(left >= 19 && left <= 21, `--max ${left} is the time left`);
  // review 3 finding 6: the call deadline is never extended; with less than a second left the wrapper is not asked and the answer is `not finished` at once
  const t0 = Date.now();
  const past = await execTestRun(call({ action: "wait", id: "w-1" }), r.exec({ deadlineAt: Date.now() - 5000 }));
  assert.ok(Date.now() - t0 < 500, "a passed deadline answers at once");
  assert.equal(past.exit, 3);
  assert.match(past.text, /not finished; call test_run with action wait and this id again/);
  assert.equal(r.calls().length, 1, "no wrapper call after the deadline");
  await execTestRun(call({ action: "wait", id: "w-1", max: 5 }), r.exec({ deadlineAt: Date.now() + 100_000 }));
  assert.equal(maxOf(r.calls()[1]), 5, "a smaller ask stays");
});

test("a child run waits the time left to the deadline after its start", async (t) => {
  const r = rig(t, { run: { out: START("run-1", "/x.log") }, wait: { out: "foreman_test_run: run run-1 queued, position 1 of 2\n", exit: 3 } });
  const res = await execTestRun(call({ command: ["npm", "test"] }), r.exec({ deadlineAt: Date.now() + 40_500 }));
  const left = maxOf(r.calls()[1]);
  assert.ok(left >= 39 && left <= 41, `--max ${left}`);
  assert.equal(res.exit, 3);
  assert.equal(res.id, "run-1");
  assert.equal(res.text.split("\n").at(-1), "not finished; call test_run with action wait and this id again");
});

test("a setup that hangs returns exit 3 at the deadline, names the list action and stops nothing", async (t) => {
  const r = rig(t, { run: { out: "", hang: true } });
  const t0 = Date.now();
  const res = await execTestRun(call({ command: ["npm", "test"] }), r.exec({ deadlineAt: Date.now() + 700 }));
  assert.ok(Date.now() - t0 < 5000, "the call returned at the deadline");
  assert.equal(res.exit, 3);
  assert.equal(res.id, undefined);
  assert.match(res.text, /^exit 3\n/);
  assert.match(res.text, /setup did not finish in 150 s; the run may still start: list with action list/);
  assert.equal(r.calls().length, 1, "no stop call, no wait call");
});

test("a start that printed its id but does not end returns not finished with the id and stops nothing", async (t) => {
  const r = rig(t, { run: { out: START("run-5", "/x.log"), hang: true }, wait: { out: "foreman_test_run: run run-5 starting\n", exit: 3 } });
  const res = await execTestRun(call({ command: ["npm", "test"] }), r.exec({ deadlineAt: Date.now() + 700 }));
  assert.equal(res.exit, 3);
  assert.equal(res.id, "run-5");
  assert.match(res.text, /not finished; call test_run with action wait and this id again/);
  assert.equal(r.calls().some((c) => c.includes("--stop")), false, "reaching the deadline never stops a run");
});

test("an abort of a call still stops the run that call started", async (t) => {
  const r = rig(t, { run: { out: START("run-7", "/x.log") }, wait: { out: "", hang: true }, stop: { out: "" } });
  const ac = new AbortController();
  const p = execTestRun(call({ command: ["npm", "test"] }), r.exec({ signal: ac.signal, deadlineAt: Date.now() + 60_000 }));
  const end = Date.now() + 8000;
  while (r.calls().length < 2 && Date.now() < end) await new Promise((x) => setTimeout(x, 20));
  ac.abort();
  await p;
  assert.deepEqual(r.calls().find((c) => c.includes("--stop")), ["--stop", "run-7"]);
});

test("review 3 finding 6: a wait with 100 ms left is answered within the deadline by `not finished`, not after a forced second", async (t) => {
  const r = rig(t, { wait: { out: "", hang: true } });
  const t0 = Date.now();
  const res = await execTestRun(call({ action: "wait", id: "w-9" }), r.exec({ deadlineAt: t0 + 100 }));
  assert.ok(Date.now() - t0 < 400, `answered in ${Date.now() - t0} ms`);
  assert.equal(res.exit, 3);
  assert.equal(res.id, "w-9");
  assert.equal(r.calls().length, 0, "the wrapper was not started");
});
