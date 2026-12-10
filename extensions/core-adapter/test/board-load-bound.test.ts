import { test } from "node:test";
import assert from "node:assert/strict";
import { boardRun, injectBoard } from "../board.ts";
import { runGuard } from "../runguard.ts";

const pySpawner = () => {
  const calls: unknown[][] = [];
  return { calls, spawner: async (...a: unknown[]) => (calls.push(a), { code: 0, stdout: "", stderr: "", timedOut: false }) };
};
const within = <T>(p: Promise<T>, ms: number): Promise<T | "HUNG"> => Promise.race([p, new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), ms))]);

test("a stalled loader yields the timed-out failure of a spawn, same guard verdict as a Python timeout", async (t) => {
  t.after(injectBoard({ ledger_guard_spawn: () => new Promise(() => undefined) }));
  const p = pySpawner();
  const r = await within(boardRun("ledger_guard_spawn", { spawner: p.spawner as never, args: [], timeoutMs: 20 }), 500);
  assert.notEqual(r, "HUNG");
  assert.equal((r as { timedOut: boolean }).timedOut, true);
  const g = await within(runGuard({ guard: "ledger_guard_spawn", python: "/py", coreDir: "/core", payload: {}, spawner: p.spawner as never, timeoutMs: 20 } as never), 500);
  assert.notEqual(g, "HUNG");
  const py = await runGuard({ guard: "other_guard_unported", python: "/py", coreDir: "/core", payload: {}, spawner: (async () => ({ code: null, stdout: "", stderr: "", timedOut: true })) as never, timeoutMs: 20 } as never);
  assert.deepEqual(g, py);
});

test("an abort during a pending load ends the call and the main is never called", async (t) => {
  let release: (() => void) | undefined;
  let called = false;
  t.after(() => release?.());
  t.after(injectBoard({ slowload: () => new Promise((res) => (release = () => res(async () => ((called = true), { exit: 0, stdout: "", stderr: "" })))) }));
  const ac = new AbortController();
  const p = pySpawner();
  const call = boardRun("slowload", { spawner: p.spawner as never, args: [], timeoutMs: 60_000, signal: ac.signal });
  setTimeout(() => ac.abort(), 10);
  const r = await within(call, 500);
  assert.notEqual(r, "HUNG");
  assert.ok((r as { error?: Error }).error);
  release?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(called, false);
});

test("a loader that rejects after the timeout is not an unhandled rejection", async (t) => {
  let rej: ((e: Error) => void) | undefined;
  t.after(injectBoard({ lateload: () => new Promise((_, r) => (rej = r)) }));
  const r = await boardRun("lateload", { spawner: pySpawner().spawner as never, args: [], timeoutMs: 10 });
  assert.equal(r?.timedOut, true);
  rej?.(new Error("late"));
  await new Promise((r) => setTimeout(r, 20));
});

test("a loader that resolves after the timeout: the result is the timeout failure and the main is never called", async (t) => {
  let release: (() => void) | undefined;
  let called = false;
  t.after(injectBoard({ lateok: () => new Promise((res) => (release = () => res(async () => ((called = true), { exit: 0, stdout: "", stderr: "" })))) }));
  const r = await boardRun("lateok", { spawner: pySpawner().spawner as never, args: [], timeoutMs: 10 });
  assert.equal(r?.timedOut, true);
  release?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(called, false);
});
