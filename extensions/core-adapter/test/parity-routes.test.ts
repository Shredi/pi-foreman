import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runChildSync } from "./_childrun.ts";
import { HOOK_PATH, hookArgv, parityDir, pythonArgvFor, recordFlag } from "../parityflag.mjs";
import * as parityflag from "../parityflag.mjs";
import { pythonArgv, PY_FLAGS } from "../python.ts";
import { runGuard } from "../runguard.ts";
import { runSafeOp } from "../safeops.ts";
import { configCliArgs } from "../config.ts";
import { remoteRunner } from "../session.ts";
import type { Spawner } from "../spawn.ts";
import { needPython } from "./_parity.ts";

const FLAGS = ["-X", "utf8", "-E", "-s"];
const PKG = path.resolve(import.meta.dirname, "..", "..", "..");

const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix: string): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
};
function agentDir(on: string | null): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "parity-routes-"));
  made.push(d);
  if (on) {
    fs.mkdirSync(parityDir(d), { recursive: true });
    fs.writeFileSync(path.join(parityDir(d), "record.on"), `until=${on}\n`);
  }
  return d;
}
function capture(): { calls: string[][]; spawner: Spawner } {
  const calls: string[][] = [];
  return { calls, spawner: async (_c, a) => (calls.push(a), { code: 0, stdout: "{}", stderr: "", timedOut: false }) };
}
/** Env of a recorded call: the hook's test time limit (0.2 s by default, too short on a busy machine) applies only with the agent dir in `PI_FOREMAN_TEST_AGENT_DIR`, as in parity-overhead.test.ts. */
const hookEnv = (agent: string): NodeJS.ProcessEnv => ({ ...process.env, PI_FOREMAN_TEST_AGENT_DIR: agent, PI_FOREMAN_PARITY_TEST_TIME_MS: "600000" });
const snapshot = (d: string) => fs.readdirSync(d, { recursive: true }).map(String).sort();

test("HOOK_PATH is the hook of this checkout", () => {
  assert.equal(HOOK_PATH, path.join(PKG, "scripts", "parity_hook.py"));
  assert.ok(fs.existsSync(HOOK_PATH));
});

test("switch off: argv byte-identical to before, nothing written", async () => {
  const d = agentDir(null);
  const before = snapshot(d);
  const xs = path.join("/x", "s.py");
  assert.deepEqual(pythonArgv(xs, ["a", "-b"], { agentDir: d }), [...FLAGS, xs, "a", "-b"]);
  const { calls, spawner } = capture();
  await runGuard({ python: "py", coreDir: "/c", guard: "ledger_guard_write", payload: {}, env: {}, cwd: d, spawner, agentDir: d });
  assert.deepEqual(calls[0], [...FLAGS, path.join("/c", "scripts", "ledger_guard_write.py")]);
  const safeOps = path.join("/p", "safe_ops.py");
  await runSafeOp({ python: "py", script: safeOps, op: "move", args: {}, cwd: d, config: {}, spawner, env: {}, agentDir: d });
  assert.deepEqual(calls[1], [...FLAGS, safeOps]);
  assert.deepEqual(configCliArgs({ pkgRoot: "/p", agentDir: d, projectDir: "/q", trusted: false, provider: undefined, spawner, python: "py" } as never).slice(0, 5), [...FLAGS, path.join("/p", "scripts", "foreman_config.py")].slice(0, 5));
  await remoteRunner({ python: "py", spawner, pkgRoot: "/p", agentDir: d })(["list"]);
  assert.deepEqual(calls[2], [...FLAGS, path.join("/p", "scripts", "foreman_session.py"), "--agent-dir", d, "list"]);
  assert.deepEqual(snapshot(d), before);
});

test("switch on: the hook runs in front of the script, flags unchanged", async () => {
  const d = agentDir("2999-01-01");
  const { calls, spawner } = capture();
  await runGuard({ python: "py", coreDir: "/c", guard: "ledger_guard_write", payload: {}, env: {}, cwd: d, spawner, agentDir: d });
  const script = path.join("/c", "scripts", "ledger_guard_write.py");
  assert.deepEqual(calls[0], [...FLAGS, "-c", parityflag.BOOT, path.dirname(HOOK_PATH), "record", "--dir", parityDir(d), "--entry", "adapter", "--", script]);
  assert.deepEqual(pythonArgv("/x/s.py", ["a"], { agentDir: d, detached: true }), hookArgv(PY_FLAGS, "/x/s.py", ["a"], { dir: parityDir(d), entry: "adapter", detached: true }));
});

test("recording on: the hook is imported behind -c, its dir is the first argument after it, flags first and unchanged", () => {
  const d = agentDir("2999-01-01");
  const argv = pythonArgvFor(d, FLAGS, "/x/s.py", ["a"]);
  const i = FLAGS.length;
  assert.deepEqual(argv.slice(0, i), FLAGS);
  assert.equal(argv[i], "-c");
  assert.equal(argv[i + 2], path.dirname(HOOK_PATH));
  assert.equal(argv[i + 3], "record");
  assert.ok(!argv.includes(HOOK_PATH), "the hook path is not a script argument");
  assert.ok(!argv[i + 1]!.includes(path.dirname(HOOK_PATH)), "the hook dir is never interpolated into the code");
});

test("recorded call loads the hook as a module: its bytecode cache is written next to a copy of it", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const d = agentDir("2999-01-01");
  const copyDir = tmp("parity-routes-copy-");
  const scriptDir = tmp("parity-routes-script-");
  const hook = path.join(copyDir, "parity_hook.py");
  fs.copyFileSync(HOOK_PATH, hook);
  const script = path.join(scriptDir, "toy.py");
  fs.writeFileSync(script, 'print("ok")\n');
  const r = runChildSync(py.executable, pythonArgvFor(d, PY_FLAGS, script, [], { hookPath: hook }), { cwd: scriptDir, encoding: "utf8", input: "", env: hookEnv(d) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.replace(/\r\n/g, "\n"), "ok\n");
  const cache = path.join(copyDir, "__pycache__");
  assert.ok(fs.existsSync(cache) && fs.readdirSync(cache).some((f) => /^parity_hook\.cpython-\d+\.pyc$/.test(f)), "bytecode cache written next to the hook");
});

test("recorded call from a cwd with a stray json.py and parity_hook.py: same answer as the plain call, record written", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const scriptDir = tmp("parity-routes-script-");
  const cwd = tmp("parity-routes-cwd-");
  fs.writeFileSync(path.join(cwd, "json.py"), 'raise SystemExit("shadowed")\n');
  fs.writeFileSync(path.join(cwd, "parity_hook.py"), 'raise SystemExit("shadowed")\n');
  const script = path.join(scriptDir, "toy.py");
  fs.writeFileSync(script, 'import json\nprint(json.dumps({"a": 1}))\n');
  const on = agentDir("2999-01-01");
  const off = agentDir(null);
  const plain = runChildSync(py.executable, pythonArgvFor(off, PY_FLAGS, script, []), { cwd, encoding: "utf8", input: "" });
  const rec = runChildSync(py.executable, pythonArgvFor(on, PY_FLAGS, script, []), { cwd, encoding: "utf8", input: "", env: hookEnv(on) });
  assert.equal(plain.stdout.replace(/\r\n/g, "\n"), '{"a": 1}\n');
  assert.equal(rec.status, plain.status, rec.stderr);
  assert.equal(rec.stdout, plain.stdout);
  assert.ok(fs.existsSync(path.join(parityDir(on), "corpus")), "a record was written");
  const errLog = path.join(parityDir(on), "hook-errors.log");
  assert.equal(fs.existsSync(errLog), false, fs.existsSync(errLog) ? `hook-errors.log: ${fs.readFileSync(errLog, "utf8")}` : "");
});

test("expired or malformed switch is off", () => {
  assert.equal(recordFlag(agentDir("2000-01-01")).on, false);
  assert.equal(recordFlag(agentDir("not-a-date")).on, false);
  assert.equal(recordFlag(agentDir("2999-02-30")).on, false);
  assert.equal(recordFlag(agentDir("2999-01-01")).on, true);
  assert.equal(recordFlag(agentDir("2026-12-06"), new Date(2026, 11, 6, 23, 59)).on, true);
});

test("hook missing: today's argv and exactly one log line", () => {
  const d = agentDir("2999-01-01");
  const missing = path.join(d, "no-such-hook.py");
  const argv = pythonArgvFor(d, FLAGS, "/x/s.py", ["a"], { hookPath: missing });
  assert.deepEqual(argv, [...FLAGS, "/x/s.py", "a"]);
  const lines = fs.readFileSync(path.join(parityDir(d), "hook-errors.log"), "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /hook missing/);
});

test("bin/ledger-run.mjs: run argv byte-identical to before with the switch off", async () => {
  const { buildLedgerRun } = await import("../../../bin/ledger-run.mjs");
  const d = agentDir(null);
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = d;
  try {
    const script = path.join("/p", "scripts", "ledger.py");
    const plan = buildLedgerRun([script, "py", "--", "show", "x"], "snip");
    assert.ok(plan);
    assert.deepEqual(plan.run, { cmd: "py", args: [...FLAGS, script, "show", "x"] });
    assert.deepEqual(plan.resolve.args, ["-I", "-c", "snip", path.dirname(script), "show", "x"]);
    assert.deepEqual(snapshot(d), []);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});
