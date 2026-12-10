// runGuard retries once on a timeout for the check-only guards (retryOnTimeout); a second timeout, a spawn error and a verdict are not retried.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GUARD_TIMEOUT_MS, retriesOnTimeout, runGuard } from "../runguard.ts";
import { runShellWriteGuard } from "../shellwriteguard.ts";
import type { SpawnResult, Spawner } from "../spawn.ts";
import type { GuardName } from "../toolmap.ts";

const ok: SpawnResult = { code: 0, stdout: "{}", stderr: "", timedOut: false };
const late: SpawnResult = { code: null, stdout: "", stderr: "", timedOut: true };

/** A spawner that answers from `results` in order and counts its calls (and the deadline of each). */
function fake(results: SpawnResult[]): { spawner: Spawner; calls: number[] } {
  const calls: number[] = [];
  const spawner: Spawner = async (_cmd, _args, o) => {
    calls.push(o.timeoutMs);
    return results[Math.min(calls.length - 1, results.length - 1)]!;
  };
  return { spawner, calls };
}
const base = (spawner: Spawner, extra: Record<string, unknown> = {}) => ({ python: "/py", coreDir: "/core", guard: "shell_write_guard" as GuardName, payload: {}, env: {}, cwd: "/", spawner, ...extra });

test("a timeout with retryOnTimeout runs once more with the same deadline; success on the second try is the result", async () => {
  const f = fake([late, ok]);
  let retries = 0;
  const r = await runGuard(base(f.spawner, { retryOnTimeout: true, onRetry: () => retries++ }));
  assert.equal(r.status, "ran");
  assert.deepEqual(f.calls, [GUARD_TIMEOUT_MS, GUARD_TIMEOUT_MS]);
  assert.equal(retries, 1);
});

test("two timeouts fail as a timeout, after exactly two tries", async () => {
  const f = fake([late, late, ok]);
  const r = await runGuard(base(f.spawner, { retryOnTimeout: true }));
  assert.deepEqual(r, { status: "failed", failure: "timeout", detail: "no answer within 5 s" });
  assert.equal(f.calls.length, 2);
});

test("without the flag a timeout is not retried", async () => {
  const f = fake([late, ok]);
  const r = await runGuard(base(f.spawner));
  assert.equal(r.status === "failed" && r.failure, "timeout");
  assert.equal(f.calls.length, 1);
});

test("a spawn error and a verdict are not retried", async () => {
  const err = fake([{ code: null, stdout: "", stderr: "", timedOut: false, error: new Error("ENOENT") }, ok]);
  assert.equal((await runGuard(base(err.spawner, { retryOnTimeout: true }))).status, "failed");
  assert.equal(err.calls.length, 1);
  const verdict = fake([{ code: 2, stdout: "", stderr: "no", timedOut: false }, ok]);
  assert.equal((await runGuard(base(verdict.spawner, { retryOnTimeout: true }))).status, "ran");
  assert.equal(verdict.calls.length, 1);
});

test("the retry set: the shell write guard and the ledger write and spawn guards; ledger_bind and ledger_guard_stop get none", () => {
  assert.deepEqual((["shell_write_guard", "ledger_guard_write", "ledger_guard_spawn", "ledger_bind", "ledger_guard_stop"] as GuardName[]).map(retriesOnTimeout), [true, true, true, false, false]);
});

test("runShellWriteGuard retries a timeout once", async () => {
  const f = fake([late, ok]);
  const r = await runShellWriteGuard({ python: "/py", pkgRoot: "/core", payload: {}, env: {}, cwd: "/", spawner: f.spawner });
  assert.equal(r.status, "ran");
  assert.equal(f.calls.length, 2);
});
