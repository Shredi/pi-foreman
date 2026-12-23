// scripts/foreman_test_run.mjs: the default run cap (60 min for a full `npm run test:ci`, 30 otherwise, env override wins).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { runCapMinutes } = await import(pathToFileURL(path.join(ROOT, "scripts", "foreman_test_run.mjs")).href);

test("the run cap defaults to 60 min for npm run test:ci and 30 for any other run", () => {
  assert.equal(runCapMinutes({ env: {}, cmd: "npm", args: ["run", "test:ci"] }), 60);
  assert.equal(runCapMinutes({ env: {}, cmd: "npm", args: ["run", "test:ci"], targeted: true }), 30);
  assert.equal(runCapMinutes({ env: {}, cmd: "npm", args: ["run", "test:node"] }), 30);
  assert.equal(runCapMinutes({ env: {}, cmd: "npm", args: ["run", "test:ci", "--", "x"] }), 30);
  assert.equal(runCapMinutes({ env: {}, cmd: "node", args: ["--test", "a.test.mjs"] }), 30);
});

test("the direct Node test:ci command has the full-suite cap only without step arguments or an override", () => {
  const args = [path.join("scripts", "foreman_ci.mjs")];
  for (const cmd of ["node", process.execPath]) {
    assert.equal(runCapMinutes({ env: {}, cmd, args }), 60);
    assert.equal(runCapMinutes({ env: {}, cmd, args: [path.join(ROOT, args[0])] }), 60);
    assert.equal(runCapMinutes({ env: {}, cmd, args: [...args, "--only", "unit"] }), 30);
    assert.equal(runCapMinutes({ env: {}, cmd, args, targeted: true }), 30);
    assert.equal(runCapMinutes({ env: { FOREMAN_TEST_LOCK_MAX_MINUTES: "15" }, cmd, args }), 15);
  }
});

test("FOREMAN_TEST_LOCK_MAX_MINUTES overrides the default, an invalid value does not", () => {
  assert.equal(runCapMinutes({ env: { FOREMAN_TEST_LOCK_MAX_MINUTES: "5" }, cmd: "npm", args: ["run", "test:ci"] }), 5);
  assert.equal(runCapMinutes({ env: { FOREMAN_TEST_LOCK_MAX_MINUTES: "0.5" }, cmd: "node", args: [] }), 0.5);
  assert.equal(runCapMinutes({ env: { FOREMAN_TEST_LOCK_MAX_MINUTES: "x" }, cmd: "npm", args: ["run", "test:ci"] }), 60);
});

test("a waiter judges the holder by the cap the holder recorded, not by its own", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { acquireLock, LockWaitTimeout } = await import(pathToFileURL(path.join(ROOT, "scripts", "foreman_test_run.mjs")).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-cap-waiter-"));
  const lock = path.join(dir, "test-lock");
  const quiet = { write() {} };
  const body = (extra) => JSON.stringify({ id: "h", pid: process.pid, started: new Date(Date.now() - 35 * 60_000).toISOString(), cwd: "/x", command: "npm run test:ci", host: os.hostname(), ...extra });
  try {
    // Holder 35 min old with a recorded 60 min cap: a waiter with a 30 min cap keeps waiting.
    fs.writeFileSync(lock, body({ capMs: 60 * 60_000 }));
    const p = acquireLock(lock, { pollMs: 10, stderr: quiet, maxWaitMs: 200, legacyMaxMs: 30 * 60_000 }).then(() => "acquired", (e) => e);
    assert.equal(await Promise.race([p, new Promise((r) => setTimeout(() => r("waiting"), 1000))]), "waiting");
    // Without a recorded cap the waiter's own cap applies: it gives up.
    fs.writeFileSync(lock, body({}));
    await p;
    await assert.rejects(acquireLock(lock, { pollMs: 10, stderr: quiet, maxWaitMs: 200, legacyMaxMs: 30 * 60_000 }), LockWaitTimeout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
