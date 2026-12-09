// The spawn sites behind the switch board (step 04): with no entry each site hands its spawner the argv, env, cwd, stdin and timeout it always
// did; with an entry the TypeScript main answers and the Python spawner is not called; a throwing guard main gets the result class of a failed
// Python spawn (translate.ts FAIL_POLICY).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { NOT_PORTED, injectBoard } from "../board.ts";
import { asciiJson } from "../payload.ts";
import { configCliArgs, generateSubagents, loadMergedConfig } from "../config.ts";
import type { PortMain, PortIo } from "../paritykit.ts";
import { pythonArgv } from "../python.ts";
import { GUARD_TIMEOUT_MS, runGuard } from "../runguard.ts";
import { runSafeOp } from "../safeops.ts";
import { remoteReplier, remoteRunner } from "../session.ts";
import type { SpawnOptions, SpawnResult, Spawner } from "../spawn.ts";
import { runShellWriteGuard, shellWriteVerdict } from "../shellwriteguard.ts";
import { evaluateRun, translateToolCall, translateStop } from "../translate.ts";
import type { GuardName } from "../toolmap.ts";

const PKG = path.join(path.sep, "pkg");
type Call = { cmd: string; args: string[]; options: SpawnOptions };
function recorder(stdout = ""): { spawner: Spawner; calls: Call[] } {
  const calls: Call[] = [];
  return { calls, spawner: async (cmd, args, options) => (calls.push({ cmd, args, options }), { code: 0, stdout, stderr: "", timedOut: false } satisfies SpawnResult) };
}
const failing = (message: string): Spawner => async () => ({ code: null, stdout: "", stderr: "", error: new Error(message), timedOut: false });
const ENV = { A: "1" };

test("runGuard, no entry: argv, stdin, env, cwd and the 5 s timeout as before; Python missing stays no-python", async () => {
  const { spawner, calls } = recorder("{}");
  const script = path.join("/core", "scripts", "ledger_guard_write.py");
  await runGuard({ python: "/py", coreDir: "/core", guard: "ledger_guard_write", payload: { a: "é" }, args: ["x"], env: ENV, cwd: "/w", spawner, agentDir: "/agent" });
  assert.equal(calls[0]!.cmd, "/py");
  assert.deepEqual(calls[0]!.args, pythonArgv(script, ["x"], { agentDir: "/agent" }));
  assert.deepEqual(calls[0]!.options, { input: asciiJson({ a: "é" }), env: ENV, cwd: "/w", timeoutMs: GUARD_TIMEOUT_MS });
  const none = await runGuard({ python: null, coreDir: "/core", guard: "ledger_bind", payload: {}, env: ENV, cwd: "/w", spawner });
  assert.deepEqual(none, { status: "failed", failure: "no-python", detail: "no Python >= 3.13 found" });
  assert.equal(calls.length, 1);
});

test("runGuard, entry: the main answers with the payload on stdin; spawner not called", async (t) => {
  const seen: { stdin: string; argv: string[] }[] = [];
  t.after(injectBoard({ ledger_guard_spawn: async () => async (argv, io) => (seen.push({ stdin: io.stdin, argv }), { exit: 0, stdout: "OUT", stderr: "" }) }));
  const { spawner, calls } = recorder();
  const r = await runGuard({ python: "/py", coreDir: "/core", guard: "ledger_guard_spawn", payload: { k: 1 }, env: ENV, cwd: "/w", spawner });
  assert.deepEqual(r, { status: "ran", code: 0, stdout: "OUT", stderr: "" });
  assert.equal(calls.length, 0);
  assert.equal(JSON.parse(seen[0]!.stdin).k, 1);
});

const SAFE_ARGS = { op: "move" as const, args: { src: "a", dst: "b" }, cwd: "/w", config: { x: 1 }, env: ENV };

test("runSafeOp, no entry: argv, request on stdin, env, cwd and timeout as before", async () => {
  const { spawner, calls } = recorder(JSON.stringify({ ok: true }));
  const r = await runSafeOp({ ...SAFE_ARGS, python: "/py", script: "/pkg/scripts/safe_ops.py", spawner, agentDir: "/agent" });
  assert.equal(r.kind, "ran");
  assert.deepEqual(calls[0]!.args, pythonArgv("/pkg/scripts/safe_ops.py", [], { agentDir: "/agent" }));
  assert.deepEqual(JSON.parse(calls[0]!.options.input!), { op: "move", args: { src: "a", dst: "b" }, cwd: "/w", config: { x: 1 } });
  assert.deepEqual([calls[0]!.options.env, calls[0]!.options.cwd, calls[0]!.options.timeoutMs], [ENV, "/w", 120_000]);
});

test("runSafeOp: an entry for safe_ops:move answers move only; PI_FOREMAN_LEGACY_PYTHON=safe_ops forces Python for all ops", async (t) => {
  const undo = injectBoard({ "safe_ops:move": async () => async () => ({ exit: 0, stdout: JSON.stringify({ ok: true, via: "ts" }), stderr: "" }) });
  t.after(undo);
  const { spawner, calls } = recorder(JSON.stringify({ ok: true, via: "py" }));
  const move = await runSafeOp({ ...SAFE_ARGS, python: "/py", script: "/pkg/scripts/safe_ops.py", spawner });
  assert.deepEqual(move, { kind: "ran", result: { ok: true, via: "ts" } });
  const copy = await runSafeOp({ ...SAFE_ARGS, op: "copy", python: "/py", script: "/pkg/scripts/safe_ops.py", spawner });
  assert.deepEqual(copy, { kind: "ran", result: { ok: true, via: "py" } });
  assert.equal(calls.length, 1);
  const saved = process.env.PI_FOREMAN_LEGACY_PYTHON;
  t.after(() => (saved === undefined ? delete process.env.PI_FOREMAN_LEGACY_PYTHON : (process.env.PI_FOREMAN_LEGACY_PYTHON = saved)));
  process.env.PI_FOREMAN_LEGACY_PYTHON = "safe_ops";
  const forced = await runSafeOp({ ...SAFE_ARGS, python: "/py", script: "/pkg/scripts/safe_ops.py", spawner });
  assert.deepEqual(forced, { kind: "ran", result: { ok: true, via: "py" } });
  assert.equal(calls.length, 2);
});

const LOAD = { python: "/py", pkgRoot: PKG, agentDir: "/agent", projectDir: "/proj", trusted: true, env: ENV };

test("config, no entry: merged and generate-subagents keep their argv, env, cwd and timeout", async () => {
  const { spawner, calls } = recorder(JSON.stringify({ config: {}, subagents: {} }));
  await loadMergedConfig({ ...LOAD, provider: "p", spawner });
  assert.deepEqual(calls[0]!.args, configCliArgs({ ...LOAD, provider: "p", spawner }));
  assert.deepEqual(calls[0]!.args, [...pythonArgv(path.join(PKG, "scripts", "foreman_config.py"), ["merged", "--json", "--provider", "p", "--agent-dir", "/agent", "--project-dir", "/proj", "--trusted-project"], { agentDir: "/agent" })]);
  assert.deepEqual([calls[0]!.options.env, calls[0]!.options.cwd, calls[0]!.options.input], [ENV, "/proj", undefined]);
  await generateSubagents({ ...LOAD, spawner });
  assert.deepEqual(calls[1]!.args, pythonArgv(path.join(PKG, "scripts", "foreman_config.py"), ["generate-subagents", "--json", "--agent-dir", "/agent", "--project-dir", "/proj", "--trusted-project"], { agentDir: "/agent" }));
  assert.equal(calls[1]!.options.cwd, "/proj");
});

test("config, entry: the main's JSON is the merged config; a throwing main falls back like a failed CLI", async (t) => {
  const undo = injectBoard({ foreman_config: async () => async (argv) => ({ exit: 0, stdout: JSON.stringify({ config: { via: argv[0] } }), stderr: "" }) });
  t.after(undo);
  const { spawner, calls } = recorder();
  const m = await loadMergedConfig({ ...LOAD, spawner });
  assert.deepEqual([m.config.via, m.source, calls.length], ["merged", "cli", 0]);
  undo();
  t.after(injectBoard({ foreman_config: async () => async () => { throw new Error("boom"); } }));
  const bad = await loadMergedConfig({ ...LOAD, spawner });
  const failedCli = await loadMergedConfig({ ...LOAD, spawner: failing("boom") });
  assert.deepEqual(bad, failedCli);
  assert.equal(bad.safetyFallback, true);
});

test("session, no entry: remoteRunner and remoteReplier keep argv, cwd and timeout; entry answers both", async (t) => {
  const { spawner, calls } = recorder();
  const script = path.join(PKG, "scripts", "foreman_session.py");
  await remoteRunner({ python: "/py", spawner, pkgRoot: PKG, agentDir: "/agent" })(["restart", "x"]);
  assert.deepEqual(calls[0]!.args, pythonArgv(script, ["--agent-dir", "/agent", "restart", "x"], { agentDir: "/agent" }));
  assert.deepEqual(calls[0]!.options, { timeoutMs: 120_000 });
  await remoteReplier({ python: "/py", spawner, pkgRoot: PKG, agentDir: "/agent", cwd: "/w", env: {} })("closed");
  assert.equal(calls[1]!.options.cwd, "/w");
  assert.equal(calls[1]!.options.timeoutMs, 60_000);
  t.after(injectBoard({ foreman_session: async () => async (argv) => ({ exit: 0, stdout: argv.join(" "), stderr: "" }) }));
  const r = await remoteRunner({ python: "/py", spawner, pkgRoot: PKG, agentDir: "/agent" })(["restart", "x"]);
  assert.equal(r.stdout, "--agent-dir /agent restart x");
  assert.equal(calls.length, 2);
});

// ---- a throwing TS guard main = a failed Python spawn (translate.ts FAIL_POLICY) --------------------------------------------------

const GUARDS: GuardName[] = ["ledger_guard_spawn", "ledger_guard_write", "ledger_bind", "ledger_guard_stop", "shell_write_guard"];
const throws: () => Promise<PortMain> = async () => async (_argv: string[], _io: PortIo) => {
  throw new Error("main crashed");
};

for (const guard of GUARDS) {
  test(`FAIL_POLICY: a throwing ${guard} main gives the result of a failed spawn`, async (t) => {
    t.after(injectBoard({ [guard]: throws }));
    const base = { python: "/py", coreDir: "/core", guard, payload: {}, env: ENV, cwd: "/w" } as const;
    const viaMain = await runGuard({ ...base, spawner: recorder().spawner });
    const viaPython = await runGuard({ ...base, python: "/py", spawner: failing("main crashed") });
    // the main's error is the same message a failed start carries
    assert.deepEqual(viaMain, viaPython);
    assert.equal(viaMain.status, "failed");
    const a = evaluateRun(guard, viaMain, "/py");
    assert.deepEqual(a, evaluateRun(guard, viaPython, "/py"));
    assert.equal(a.kind, "failure");
    const ask = { isChild: false, mode: "print", hasUI: false };
    for (const ledgerTarget of guard === "ledger_guard_write" ? [true, false] : [undefined]) {
      const t1 = await translateToolCall({ guard, outcome: a, piTool: "bash", input: {}, ask, ledgerTarget });
      const t2 = await translateToolCall({ guard, outcome: evaluateRun(guard, viaPython, "/py"), piTool: "bash", input: {}, ask, ledgerTarget });
      assert.deepEqual(t1, t2);
      const closed = guard === "ledger_guard_spawn" || guard === "shell_write_guard" || (guard === "ledger_guard_write" && ledgerTarget === true);
      assert.equal(Boolean(t1.result?.block), closed, `${guard} ledgerTarget=${String(ledgerTarget)}`);
      assert.equal(Boolean(t1.openFailure), !closed);
    }
    if (guard === "ledger_guard_stop") {
      assert.deepEqual(translateStop(a), translateStop(evaluateRun(guard, viaPython, "/py")));
      assert.equal(translateStop(a).hold, false);
    }
    if (guard === "shell_write_guard") {
      const run = await runShellWriteGuard({ python: "/py", pkgRoot: PKG, payload: {}, env: ENV, cwd: "/w", spawner: recorder().spawner });
      assert.deepEqual(shellWriteVerdict(run, "/py"), shellWriteVerdict(viaPython, "/py"));
      assert.equal(shellWriteVerdict(run, "/py").decision, "failure");
    }
  });
}

test("a guard main that returns NOT_PORTED runs the Python guard", async (t) => {
  t.after(injectBoard({ ledger_bind: async () => async () => NOT_PORTED }));
  const { spawner, calls } = recorder("{}");
  const r = await runGuard({ python: "/py", coreDir: "/core", guard: "ledger_bind", payload: {}, env: ENV, cwd: "/w", spawner });
  assert.equal(r.status, "ran");
  assert.equal(calls.length, 1);
});
