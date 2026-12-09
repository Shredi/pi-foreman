// The switch board (board.ts, step 04 of the ts move): the empty map, the key list the launchers read, the legacy variable, and the one spawn
// helper: no entry -> the caller's Python spawn with unchanged argv and options; entry -> the TypeScript main; NOT_PORTED, legacy -> Python;
// a throw, a timeout and an abort -> a failed or timed-out spawn.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BOARD,
  BOARD_FALLTHROUGH_EXIT,
  BOARD_KEYS_FILE,
  NOT_PORTED,
  boardEntry,
  boardKeyModules,
  boardRun,
  injectBoard,
  keyOfScript,
  legacyForced,
  readBoardKeys,
  spawnScript,
} from "../board.ts";
import type { PortMain } from "../paritykit.ts";
import { pythonArgv } from "../python.ts";
import type { SpawnOptions, SpawnResult, Spawner } from "../spawn.ts";

const OK: SpawnResult = { code: 0, stdout: "PY", stderr: "", timedOut: false };

function recorder(): { spawner: Spawner; calls: { cmd: string; args: string[]; options: SpawnOptions }[] } {
  const calls: { cmd: string; args: string[]; options: SpawnOptions }[] = [];
  return { calls, spawner: async (cmd, args, options) => (calls.push({ cmd, args, options }), OK) };
}
const main = (out: { exit: number; stdout?: string; stderr?: string }): (() => Promise<PortMain>) => async () => async () => ({ stdout: "", stderr: "", ...out });
const SCRIPT = "/pkg/scripts/foreman_close.py";
const OPTIONS: SpawnOptions = { input: "in", env: { A: "1" }, cwd: "/w", timeoutMs: 1234 };

test("the board has no entry, and board-keys.txt is the sorted unique module part of its keys", () => {
  assert.deepEqual(Object.keys(BOARD), []);
  assert.deepEqual(readBoardKeys(BOARD_KEYS_FILE), boardKeyModules(BOARD));
  assert.deepEqual(boardKeyModules({ "safe_ops:move": 1, "safe_ops:copy": 1, ledger: 1, a_mod: 1 }), ["a_mod", "ledger", "safe_ops"]);
});

test("legacyForced: a name, a comma list (trimmed), all; safe_ops names every safe_ops:<op>", () => {
  assert.equal(legacyForced("foreman_close", {}), false);
  assert.equal(legacyForced("foreman_close", { PI_FOREMAN_LEGACY_PYTHON: "foreman_close" }), true);
  assert.equal(legacyForced("foreman_close", { PI_FOREMAN_LEGACY_PYTHON: "ledger, foreman_close ,x" }), true);
  assert.equal(legacyForced("foreman_close", { PI_FOREMAN_LEGACY_PYTHON: "ledger,x" }), false);
  assert.equal(legacyForced("foreman_close", { PI_FOREMAN_LEGACY_PYTHON: "all" }), true);
  assert.equal(legacyForced("safe_ops:move", { PI_FOREMAN_LEGACY_PYTHON: "safe_ops" }), true);
  assert.equal(legacyForced("safe_ops:move", { PI_FOREMAN_LEGACY_PYTHON: "safe_ops:move" }), true);
  assert.equal(legacyForced("safe_ops:move", { PI_FOREMAN_LEGACY_PYTHON: "safe_ops:copy" }), false);
  assert.equal(legacyForced("safe_ops", { PI_FOREMAN_LEGACY_PYTHON: "" }), false);
});

test("injectBoard works only under a test run and is undone by its return value", () => {
  assert.throws(() => injectBoard({ x: main({ exit: 0 }) }, {}), /test run/);
  const undo = injectBoard({ x: main({ exit: 0 }) });
  assert.ok(boardEntry("x", {}));
  undo();
  assert.equal(boardEntry("x", {}), undefined);
});

test("keyOfScript is the module name", () => {
  assert.equal(keyOfScript("/a/b/foreman_close.py"), "foreman_close");
});

test("no entry: spawnScript is exactly the Python spawn (argv from pythonArgv, same options object)", async () => {
  const { spawner, calls } = recorder();
  const r = await spawnScript({ spawner, python: "/py", script: SCRIPT, args: ["a", "b"], agentDir: "/agent", options: OPTIONS });
  assert.equal(r, OK);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.cmd, "/py");
  assert.deepEqual(calls[0]!.args, pythonArgv(SCRIPT, ["a", "b"], { agentDir: "/agent" }));
  assert.equal(calls[0]!.options, OPTIONS);
  assert.equal(await boardRun("foreman_close", { spawner, args: [], timeoutMs: 1 }), undefined);
});

test("entry: the main runs with argv, stdin, env, cwd; the Python spawner is not called", async (t) => {
  const seen: { argv: string[]; stdin: string; env: Record<string, string>; cwd: string }[] = [];
  const undo = injectBoard({ foreman_close: async () => async (argv, io) => (seen.push({ argv, stdin: io.stdin, env: io.env, cwd: io.cwd }), { exit: 3, stdout: "TS", stderr: "e" }) });
  t.after(undo);
  const { spawner, calls } = recorder();
  const r = await spawnScript({ spawner, python: "/py", script: SCRIPT, args: ["a", "b"], options: OPTIONS });
  assert.deepEqual(r, { code: 3, stdout: "TS", stderr: "e", timedOut: false });
  assert.equal(calls.length, 0);
  assert.deepEqual(seen, [{ argv: ["a", "b"], stdin: "in", env: { A: "1" }, cwd: "/w" }]);
});

test("entry: the key of a safe_ops call is safe_ops:<op>", async (t) => {
  t.after(injectBoard({ "safe_ops:move": main({ exit: 0, stdout: "TS" }) }));
  const { spawner, calls } = recorder();
  const moved = await spawnScript({ spawner, python: "/py", script: "/pkg/scripts/safe_ops.py", args: [], key: "safe_ops:move", options: OPTIONS });
  assert.equal(moved.stdout, "TS");
  const copied = await spawnScript({ spawner, python: "/py", script: "/pkg/scripts/safe_ops.py", args: [], key: "safe_ops:copy", options: OPTIONS });
  assert.equal(copied.stdout, "PY");
  assert.equal(calls.length, 1);
});

test("NOT_PORTED falls through to the Python spawn", async (t) => {
  t.after(injectBoard({ foreman_close: async () => async () => NOT_PORTED }));
  const { spawner, calls } = recorder();
  const r = await spawnScript({ spawner, python: "/py", script: SCRIPT, args: ["a"], agentDir: "/agent", options: OPTIONS });
  assert.equal(r, OK);
  assert.deepEqual(calls[0]!.args, pythonArgv(SCRIPT, ["a"], { agentDir: "/agent" }));
});

test("a copy of NOT_PORTED is a result, not the sentinel", async (t) => {
  t.after(injectBoard({ foreman_close: async () => async () => ({ ...NOT_PORTED }) }));
  const { spawner, calls } = recorder();
  const r = await spawnScript({ spawner, python: "/py", script: SCRIPT, args: [], options: OPTIONS });
  assert.equal(r.code, 0);
  assert.equal(calls.length, 0);
});

test("PI_FOREMAN_LEGACY_PYTHON (name, list, all) forces Python although the entry exists", async (t) => {
  t.after(injectBoard({ foreman_close: main({ exit: 0, stdout: "TS" }) }));
  const saved = process.env.PI_FOREMAN_LEGACY_PYTHON;
  t.after(() => (saved === undefined ? delete process.env.PI_FOREMAN_LEGACY_PYTHON : (process.env.PI_FOREMAN_LEGACY_PYTHON = saved)));
  for (const v of ["foreman_close", "ledger,foreman_close", "all"]) {
    process.env.PI_FOREMAN_LEGACY_PYTHON = v;
    const { spawner, calls } = recorder();
    const r = await spawnScript({ spawner, python: "/py", script: SCRIPT, args: [], options: OPTIONS });
    assert.equal(r.stdout, "PY", v);
    assert.equal(calls.length, 1, v);
  }
  process.env.PI_FOREMAN_LEGACY_PYTHON = "ledger";
  assert.equal((await spawnScript({ spawner: recorder().spawner, python: "/py", script: SCRIPT, args: [], options: OPTIONS })).stdout, "TS");
});

test("a throwing main is a failed spawn (error set, no output claimed); a malformed result too", async (t) => {
  t.after(injectBoard({ boom: async () => async () => { throw new Error("kaput"); }, bad: async () => (async () => ({ stdout: "x" })) as never, nolo: async () => { throw new Error("load failed"); } }));
  const { spawner, calls } = recorder();
  const call = { spawner, args: [], timeoutMs: 1000 };
  const a = await boardRun("boom", call);
  assert.equal(a?.error?.message, "kaput");
  assert.deepEqual([a?.code, a?.stdout, a?.stderr, a?.timedOut], [null, "", "", false]);
  assert.ok((await boardRun("bad", call))?.error);
  assert.equal((await boardRun("nolo", call))?.error?.message, "load failed");
  assert.equal(calls.length, 0);
});

test("a main past the timeout is a timed-out spawn; an abort a failed one", async (t) => {
  t.after(injectBoard({ slow: async () => () => new Promise(() => undefined) }));
  const { spawner } = recorder();
  const late = await boardRun("slow", { spawner, args: [], timeoutMs: 20 });
  assert.deepEqual([late?.timedOut, late?.code], [true, null]);
  const ac = new AbortController();
  const p = boardRun("slow", { spawner, args: [], timeoutMs: 60_000, signal: ac.signal });
  ac.abort();
  assert.equal((await p)?.error?.message, "aborted");
});

test("the reserved fall-through exit code", () => {
  assert.equal(BOARD_FALLTHROUGH_EXIT, 97);
});
