// scripts/foreman_test_run.mjs outerHolds: a lock that acquireLock may take over (heartbeat older than the stale limit, even with a live pid)
// does not count as held by the outer run, so an inner runner never skips the queue on a lock another run is about to take (review 2f8dbb06).
import { test } from "node:test";
import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireLock, lockPath, outerHolds } from "../../scripts/foreman_test_run.mjs";

function lockDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-outer-holds-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { FOREMAN_TEST_LOCK_DIR: dir };
}

test("outerHolds accepts a live holder with a fresh heartbeat", (t) => {
  const env = lockDir(t);
  fs.writeFileSync(lockPath(env), JSON.stringify({ id: "fresh-holder", pid: process.pid, started: new Date().toISOString(), command: "x" }));
  assert.equal(outerHolds("fresh-holder", env), true);
});

test("outerHolds rejects a live holder whose heartbeat is stale, the lock acquireLock takes over", async (t) => {
  const env = lockDir(t);
  const file = lockPath(env);
  const twoMinutesAgo = new Date(Date.now() - 120_000);
  // A live pid (pid reuse after a crash, or a stopped holder) with a heartbeat older than the 60 s stale limit.
  fs.writeFileSync(file, JSON.stringify({ id: "stale-holder", pid: process.pid, started: twoMinutesAgo.toISOString(), command: "old" }));
  fs.utimesSync(file, twoMinutesAgo, twoMinutesAgo);
  const held = outerHolds("stale-holder", env);
  const release = await acquireLock(file, { id: "second-runner", command: "test:ci", pollMs: 10, maxWaitMs: 2000, stderr: { write() {} } });
  release();
  assert.equal(held, false, "outerHolds trusted a lock that acquireLock took over");
});
