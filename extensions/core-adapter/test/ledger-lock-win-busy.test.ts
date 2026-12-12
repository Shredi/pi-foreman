// A Windows create error on a lock file that is being deleted (EPERM/EACCES/EBUSY) is "busy", not a hard failure.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { mkTestTmp } from "./_tmpbase.ts";
import { createFileRoot } from "../paritykit.ts";
import { runSpawnGuard } from "../ledger-guard-spawn.ts";
import { LedgerLockedError, setLockFsForTest, takeLedgerLock, takeLedgerLockAsync } from "../ledgerlockfs.ts";

afterEach(() => setLockFsForTest(null));
const mk = () => fs.realpathSync.native(mkTestTmp("llwb-"));
const eperm = (code = "EPERM") => Object.assign(new Error(`${code}: simulated`), { code });

/** openSync that fails `n` times with `code` while the placeholder stays at the path (the delete is pending), then the delete finishes and it really creates. */
function flaky(n: number, code: string, calls: { n: number }): typeof fs.openSync {
  return ((p: fs.PathLike, flags: fs.OpenMode) => {
    calls.n++;
    if (calls.n <= n) throw eperm(code);
    fs.rmSync(p as string, { force: true });
    return fs.openSync(p, flags);
  }) as typeof fs.openSync;
}

test("win32: EPERM with a file at the lock path, then success: the lock is taken (sync and async)", async () => {
  const dir = mk();
  try {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      for (const mode of ["sync", "async"]) {
        const file = path.join(dir, `L-${code}-${mode}.md`);
        fs.writeFileSync(`${file}.lock`, "placeholder");
        const calls = { n: 0 };
        setLockFsForTest({ platform: "win32", openSync: flaky(1, code, calls) });
        const t0 = Date.now();
        const release = mode === "sync" ? takeLedgerLock(file, 2000) : await takeLedgerLockAsync(file, 2000);
        assert.ok(Date.now() - t0 >= 8, "the busy branch slept before the retry");
        assert.equal(calls.n, 2);
        assert.match(fs.readFileSync(`${file}.lock`, "utf8"), new RegExp(`^${process.pid} `));
        release();
        assert.equal(fs.existsSync(`${file}.lock`), false);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("win32: EPERM with nothing at the lock path rethrows quickly", async () => {
  const dir = mk();
  try {
    const file = path.join(dir, "L.md");
    const calls = { n: 0 };
    setLockFsForTest({ platform: "win32", openSync: (() => { calls.n++; throw eperm(); }) as typeof fs.openSync });
    assert.throws(() => takeLedgerLock(file, 2000), { code: "EPERM" });
    await assert.rejects(takeLedgerLockAsync(file, 2000), { code: "EPERM" });
    // No wall-clock bound (flakes under load): without the cap the deadline would end the wait with the same EPERM, after
    // many more creates, so the exact create count below is what proves the rethrow came from the cap.
    assert.equal(calls.n, 120, "20 attempts of one create and two immediate retries, per call");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("win32: EPERM with a file at the path until the deadline rethrows the create error, not LedgerLockedError", async () => {
  const dir = mk();
  try {
    const file = path.join(dir, "L.md");
    fs.writeFileSync(`${file}.lock`, "placeholder");
    setLockFsForTest({ platform: "win32", openSync: (() => { throw eperm(); }) as typeof fs.openSync });
    for (const take of [() => takeLedgerLock(file, 100), () => takeLedgerLockAsync(file, 100)]) {
      await assert.rejects(async () => take(), (e: Error) => (e as NodeJS.ErrnoException).code === "EPERM" && !(e instanceof LedgerLockedError));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("linux: EPERM rethrows at once, even with a file at the path", () => {
  const dir = mk();
  try {
    const file = path.join(dir, "L.md");
    fs.writeFileSync(`${file}.lock`, "placeholder");
    const calls = { n: 0 };
    setLockFsForTest({ platform: "linux", openSync: (() => { calls.n++; throw eperm(); }) as typeof fs.openSync });
    assert.throws(() => takeLedgerLock(file, 2000), { code: "EPERM" });
    assert.equal(calls.n, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("win32: the task-count bump holds the lock across a transient EPERM (not unlocked)", () => {
  const dir = mk();
  try {
    const lock = path.join(dir, "fable-orch-tasks-wbusy.json.lock");
    fs.writeFileSync(lock, "placeholder");
    const calls = { n: 0 };
    setLockFsForTest({ platform: "win32", openSync: flaky(1, "EPERM", calls) });
    const r = runSpawnGuard(
      { fs: createFileRoot(dir, { cwd: dir }), env: { TMPDIR: dir, LEDGER_GUARD_TASKS: "3", FABLE_ORCH_METRICS: "0" }, cwd: dir, now: () => Date.now() },
      JSON.stringify({ tool_name: "TaskCreate", session_id: "wbusy" }),
    );
    assert.equal(r.exit, 0);
    assert.equal(calls.n, 2, "the second create took the lock");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "fable-orch-tasks-wbusy.json"), "utf8")), { count: 1, denied: false });
    assert.equal(fs.existsSync(lock), false, "the lock is released");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("win32: a file stays at the path for several busy creates, then the delete finishes: the lock is taken after a sleep (sync and async)", async () => {
  const dir = mk();
  try {
    for (const mode of ["sync", "async"]) {
      const file = path.join(dir, `L-wait-${mode}.md`);
      fs.writeFileSync(`${file}.lock`, "placeholder");
      const calls = { n: 0 };
      setLockFsForTest({ platform: "win32", openSync: flaky(3, "EPERM", calls) });
      const t0 = Date.now();
      const release = mode === "sync" ? takeLedgerLock(file, 2000) : await takeLedgerLockAsync(file, 2000);
      assert.ok(Date.now() - t0 >= 20, `slept: ${Date.now() - t0} ms`);
      assert.equal(calls.n, 4);
      release();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("win32: lstat of a delete-pending lock gives EPERM (not ENOENT): busy, waits, then takes the lock", async () => {
  const dir = mk();
  try {
    for (const mode of ["sync", "async"]) {
      const file = path.join(dir, `L-lstat-${mode}.md`);
      const calls = { n: 0 };
      const pending = (p: fs.PathLike) => {
        if (String(p) === `${file}.lock`) throw eperm();
      };
      setLockFsForTest({
        platform: "win32",
        openSync: ((p: fs.PathLike, f: fs.OpenMode) => {
          if (++calls.n <= 3) throw eperm();
          return fs.openSync(p, f);
        }) as typeof fs.openSync,
        lstatSync: ((p: fs.PathLike) => (calls.n <= 3 ? pending(p) : fs.lstatSync(p))) as typeof fs.lstatSync,
      });
      const t0 = Date.now();
      const release = mode === "sync" ? takeLedgerLock(file, 2000) : await takeLedgerLockAsync(file, 2000);
      assert.ok(Date.now() - t0 >= 20, `slept: ${Date.now() - t0} ms`);
      assert.equal(calls.n, 4, "no immediate-retry exhaustion into a rethrow");
      release();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Windows delete race: create EPERM, and lstat ENOENT right after (the delete finished in between). `ghost(n)` says whether call n (1-based) is such a fail. */
function ghostFs(ghost: (n: number) => boolean, calls: { n: number }) {
  let last = 0;
  return {
    platform: "win32" as const,
    openSync: ((p: fs.PathLike, f: fs.OpenMode) => {
      last = ++calls.n;
      if (ghost(last)) throw eperm();
      return fs.openSync(p, f);
    }) as typeof fs.openSync,
    lstatSync: ((p: fs.PathLike) => {
      if (String(p).endsWith(".lock") && ghost(last)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return fs.lstatSync(p);
    }) as typeof fs.lstatSync,
  };
}

test("win32: EPERM + lstat ENOENT for many attempts in a row, then success: the lock is taken (sync and async)", async () => {
  const dir = mk();
  try {
    for (const mode of ["sync", "async"]) {
      const file = path.join(dir, `L-ghost-${mode}.md`);
      const calls = { n: 0 };
      setLockFsForTest(ghostFs((n) => n <= 15, calls)); // 5 attempts of 3 creates, then free
      const release = mode === "sync" ? takeLedgerLock(file, 2000) : await takeLedgerLockAsync(file, 2000);
      assert.equal(calls.n, 16);
      release();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("win32: EPERM + lstat ENOENT forever rethrows EPERM after the cap, well under the wait (sync and async)", async () => {
  const dir = mk();
  try {
    for (const mode of ["sync", "async"]) {
      const file = path.join(dir, `L-forever-${mode}.md`);
      const calls = { n: 0 };
      setLockFsForTest(ghostFs(() => true, calls));
      if (mode === "sync") assert.throws(() => takeLedgerLock(file, 5000), { code: "EPERM" });
      else await assert.rejects(takeLedgerLockAsync(file, 5000), { code: "EPERM" });
      // No wall-clock bound (flakes under load): a deadline rethrow is also EPERM but follows far more than 60 creates.
      assert.equal(calls.n, 60, "20 attempts of 3 creates");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("win32: a present-path attempt between ghost attempts resets the count: ends in success (sync and async)", async () => {
  const dir = mk();
  try {
    for (const mode of ["sync", "async"]) {
      const file = path.join(dir, `L-mix-${mode}.md`);
      const calls = { n: 0 };
      // Cycle of 4 creates: 3 fail with lstat ENOENT (one ghost attempt), the 4th fails with lstat ok (a busy attempt).
      // 30 cycles: without a reset the 30 ghost attempts pass the cap of 20; with it the count never passes 1.
      setLockFsForTest({
        platform: "win32",
        openSync: ((p: fs.PathLike, f: fs.OpenMode) => {
          if (++calls.n <= 120) throw eperm();
          return fs.openSync(p, f);
        }) as typeof fs.openSync,
        lstatSync: ((_p: fs.PathLike) => {
          if (calls.n % 4 !== 0) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return fs.lstatSync(dir);
        }) as typeof fs.lstatSync,
      });
      const release = mode === "sync" ? takeLedgerLock(file, 5000) : await takeLedgerLockAsync(file, 5000);
      assert.equal(calls.n, 121);
      release();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
