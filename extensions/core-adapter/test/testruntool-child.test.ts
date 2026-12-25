// The test_run tool in a child session (testruntool.ts, ledger r1-small-fixes item 3): a `run` starts detached and waits at most 150 s in the same call,
// a not-done result keeps the id, a done result returns the log path and the last 200 lines of the log, `wait` is capped at 150, an abort stops the run the call started.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { endFakeAndRemove, FAKE_HEAD } from "./_fakewrapper.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { execTestRun, parseTestRun, type TestRunCall, type TestRunExec } from "../testruntool.ts";

const call = (input: unknown): TestRunCall => {
  const p = parseTestRun(input);
  assert.ok(p.ok, JSON.stringify(p));
  return p.ok ? p.call : (undefined as never);
};

type Plan = Partial<Record<"run" | "wait" | "stop", { out: string; exit?: number; hang?: boolean }>>;

/** A fake wrapper: it records each argv in calls.jsonl and answers by the plan (run = no --wait/--stop). */
function rig(t: { after: (f: () => void) => void }, plan: Plan) {
  const dir = mkTestTmp("test-run-child");
  t.after(() => endFakeAndRemove(dir));
  const script = path.join(dir, "fake.mjs");
  fs.writeFileSync(script, [
    ...FAKE_HEAD,
    'const dir = process.env.FAKE_DIR;',
    'const argv = process.argv.slice(3);',
    'fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify(argv) + "\\n");',
    'const plan = JSON.parse(fs.readFileSync(dir + "/plan.json", "utf8"));',
    'const p = plan[argv.includes("--wait") ? "wait" : argv.includes("--stop") ? "stop" : "run"] ?? { out: "" };',
    'process.stdout.write(p.out);',
    'if (p.hang) hang(); else process.exit(p.exit ?? 0);',
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
  const exec = (extra: Partial<TestRunExec> = {}): TestRunExec => ({ script, cwd: dir, env: { ...process.env, FAKE_DIR: dir }, child: true, ...extra });
  const calls = (): string[][] => (fs.existsSync(path.join(dir, "calls.jsonl")) ? fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, exec, calls };
}

const START = (id: string, log: string): string => `foreman_test_run: run ${id} detached; log ${log}; collect with: foreman test-run --wait ${id}\n`;
const lines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

test("a child run starts detached and waits 150 s in the same call; a not-done result carries the id, the state, the log path and the call-again line", async (t) => {
  const r = rig(t, {});
  const log = path.join(r.dir, "x.log");
  fs.writeFileSync(path.join(r.dir, "plan.json"), JSON.stringify({ run: { out: START("run-1", log) }, wait: { out: "foreman_test_run: run run-1 queued, position 1 of 2\n", exit: 3 } }));
  const res = await execTestRun(call({ command: ["npm", "test"], lane: "targeted" }), r.exec());
  assert.deepEqual(r.calls(), [["--detach", "--targeted", "--session-paths", "--", "npm", "test"], ["--wait", "run-1", "--max", "150"]]);
  assert.equal(res.exit, 3);
  assert.equal(res.id, "run-1");
  const l = res.text.split("\n");
  assert.equal(l[0], "exit 3");
  assert.ok(l.includes("foreman_test_run: run run-1 queued, position 1 of 2"));
  assert.ok(l.includes(`foreman_test_run: log ${log}`), "the log path of the start line");
  assert.equal(l.at(-1), "not finished; call test_run with action wait and this id again");
});

test("a child run with detach true returns at once with the start output and starts no wait", async (t) => {
  const r = rig(t, { run: { out: START("run-2", "/x.log") } });
  const res = await execTestRun(call({ command: ["npm", "test"], detach: true }), r.exec());
  assert.equal(r.calls().length, 1);
  assert.deepEqual(r.calls()[0], ["--detach", "--", "npm", "test"]);
  assert.equal(res.id, "run-2");
  assert.match(res.text, /run run-2 detached/);
});

test("the dedupe line gives the id that is waited on", async (t) => {
  const r = rig(t, { run: { out: "foreman_test_run: same command already queued as run q-7; collect it with --wait q-7\n" }, wait: { out: "foreman_test_run: run q-7 running for 1 min\n", exit: 3 } });
  const res = await execTestRun(call({ command: ["npm", "test"] }), r.exec());
  assert.deepEqual(r.calls()[1], ["--wait", "q-7", "--max", "150"]);
  assert.equal(res.id, "q-7");
  assert.match(res.text, /not finished; call test_run with action wait and this id again/);
});

test("a reuse line returns at once with the line kept and no wait", async (t) => {
  const line = "foreman_test_run: reused run old-3 (passed, same code, ended 2026-12-10T05:00:00Z)\n";
  const r = rig(t, { run: { out: line } });
  const res = await execTestRun(call({ command: ["npm", "test"] }), r.exec());
  assert.equal(r.calls().length, 1);
  assert.equal(res.exit, 0);
  assert.ok(res.text.split("\n").includes(line.trim()));
});

test("no id line (a wrapper error) returns the wrapper's output and exit as before", async (t) => {
  const r = rig(t, { run: { out: "foreman_test_run: bad arguments\n", exit: 2 } });
  const res = await execTestRun(call({ command: ["npm", "test"] }), r.exec());
  assert.equal(r.calls().length, 1);
  assert.equal(res.text, "exit 2\nforeman_test_run: bad arguments");
});

test("a done child run returns the log path and the last 200 lines of the log, in the first call and in a later wait", async (t) => {
  const r = rig(t, {});
  const log = path.join(r.dir, "big.log");
  fs.writeFileSync(log, lines(500));
  const done = `foreman_test_run: log ${log}\nforeman_test_run: run run-4 done, exit 0, waited 0 min, ran 3 s\n`;
  fs.writeFileSync(path.join(r.dir, "plan.json"), JSON.stringify({ run: { out: START("run-4", log) }, wait: { out: `line 461\n${done}`, exit: 0 } }));
  for (const res of [await execTestRun(call({ command: ["npm", "test"] }), r.exec()), await execTestRun(call({ action: "wait", id: "run-4" }), r.exec())]) {
    const l = res.text.split("\n");
    assert.equal(l[0], "exit 0");
    assert.ok(l.includes(`foreman_test_run: log ${log}`));
    assert.ok(l.includes("line 500") && l.includes("line 301"));
    assert.ok(!l.includes("line 300") && !l.includes("line 461 "), "only the last 200 lines");
    assert.equal(l.at(-1), "foreman_test_run: run run-4 done, exit 0, waited 0 min, ran 3 s");
  }
});

test("a done result whose log cannot be read returns the wait output with a note", async (t) => {
  const r = rig(t, { wait: { out: "foreman_test_run: log /no/such.log\nforeman_test_run: run run-5 done, exit 1, waited 0 min, ran 1 s\n", exit: 1 } });
  const res = await execTestRun(call({ action: "wait", id: "run-5" }), r.exec());
  assert.equal(res.exit, 1);
  assert.match(res.text, /the log could not be read/);
  assert.match(res.text, /run run-5 done, exit 1/);
});

test("a done child wait with no log returns the wrapper's no-log line without a read error", async (t) => {
  const out = "foreman_test_run: no log file for this run\nforeman_test_run: run run-no-log done, exit 4, waited 0 min, ran 1 s\n";
  const r = rig(t, { wait: { out, exit: 4 } });
  const res = await execTestRun(call({ action: "wait", id: "run-no-log" }), r.exec());
  assert.equal(res.exit, 4);
  assert.equal(res.text, `exit 4\n${out.trimEnd()}`);
});

test("a child run with a no-log wait result does not fall back to its start log hint", async (t) => {
  const r = rig(t, {});
  const log = path.join(r.dir, "stale.log");
  fs.writeFileSync(log, "stale output\n");
  const out = "foreman_test_run: no log file for this run\nforeman_test_run: run run-no-log done, exit 0, waited 0 min, ran 1 s\n";
  fs.writeFileSync(path.join(r.dir, "plan.json"), JSON.stringify({ run: { out: START("run-no-log", log) }, wait: { out } }));
  const res = await execTestRun(call({ command: ["node", "-e", "0"] }), r.exec());
  assert.equal(res.exit, 0);
  assert.equal(res.text, `exit 0\n${out.trimEnd()}`);
});

test("wait max 540 in a child is lowered to 150 and the result says so; a main session keeps 540", async (t) => {
  const r = rig(t, { wait: { out: "foreman_test_run: run w-1 running for 2 min\n", exit: 3 } });
  const res = await execTestRun(call({ action: "wait", id: "w-1", max: 540 }), r.exec());
  assert.deepEqual(r.calls()[0], ["--wait", "w-1", "--max", "150"]);
  assert.match(res.text, /max lowered from 540 to 150/);
  const m = await execTestRun(call({ action: "wait", id: "w-1", max: 540 }), r.exec({ child: false }));
  assert.deepEqual(r.calls()[1], ["--wait", "w-1", "--max", "540"]);
  assert.doesNotMatch(m.text, /lowered/);
});

test("timeout on a child run is ignored with a note", async (t) => {
  const r = rig(t, { run: { out: START("run-6", "/x.log") }, wait: { out: "foreman_test_run: run run-6 running for 1 min\n", exit: 3 } });
  const res = await execTestRun(call({ command: ["npm", "test"], timeout: 30 }), r.exec());
  assert.ok(!r.calls()[0]!.includes("--timeout"));
  assert.match(res.text, /timeout ignored/);
});

test("an abort during the child's wait stops the run with --stop <id>", async (t) => {
  const r = rig(t, { run: { out: START("run-7", "/x.log") }, wait: { out: "", hang: true }, stop: { out: "" } });
  const ac = new AbortController();
  const p = execTestRun(call({ command: ["npm", "test"] }), r.exec({ signal: ac.signal }));
  const end = Date.now() + 8000;
  while (r.calls().length < 2 && Date.now() < end) await new Promise((x) => setTimeout(x, 20));
  ac.abort();
  await p;
  const end2 = Date.now() + 8000;
  while (!r.calls().some((c) => c.includes("--stop")) && Date.now() < end2) await new Promise((x) => setTimeout(x, 20));
  assert.deepEqual(r.calls().find((c) => c.includes("--stop")), ["--stop", "run-7"]);
});

test("an abort during the wait of a run that joined an already queued run sends no --stop", async (t) => {
  const r = rig(t, { run: { out: "foreman_test_run: same command already queued as run run-9; collect it with --wait run-9\n" }, wait: { out: "", hang: true }, stop: { out: "" } });
  const ac = new AbortController();
  const p = execTestRun(call({ command: ["npm", "test"] }), r.exec({ signal: ac.signal }));
  const end = Date.now() + 8000;
  while (r.calls().length < 2 && Date.now() < end) await new Promise((x) => setTimeout(x, 20));
  assert.deepEqual(r.calls()[1], ["--wait", "run-9", "--max", "150"]);
  ac.abort();
  await p;
  await new Promise((x) => setTimeout(x, 500));
  assert.ok(!r.calls().some((c) => c.includes("--stop")), JSON.stringify(r.calls()));
});

test("a main session run is unchanged: no detach, no wait, the wrapper's exit and output", async (t) => {
  const r = rig(t, { run: { out: "foreman_test_run: run m-1 (pid 1, cwd x)\nok\n", exit: 0 } });
  const res = await execTestRun(call({ command: ["npm", "test"], timeout: 30 }), r.exec({ child: false }));
  assert.deepEqual(r.calls(), [["--timeout", "30", "--", "npm", "test"]]);
  assert.equal(res.text, "exit 0\nforeman_test_run: run m-1 (pid 1, cwd x)\nok");
});

for (const child of [true, false]) {
  test(`an aborted explicit wait never stops the run (${child ? "child" : "main"} session)`, async (t) => {
    const r = rig(t, { wait: { out: "", hang: true }, stop: { out: "" } });
    const ac = new AbortController();
    const p = execTestRun(call({ action: "wait", id: "run-9" }), r.exec({ signal: ac.signal, child }));
    const end = Date.now() + 8000;
    while (r.calls().length < 1 && Date.now() < end) await new Promise((x) => setTimeout(x, 20));
    ac.abort();
    await p;
    await new Promise((x) => setTimeout(x, 400));
    assert.ok(!r.calls().some((c) => c.includes("--stop")), JSON.stringify(r.calls()));
  });
}
