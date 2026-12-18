import { describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { retryLedgerRun } from "../ledgercall.ts";
import { renameWithRetry, RENAME_DELAYS_MS } from "../ledgercore.ts";
import { runLedger } from "../ledger-cli.ts";
import { createFileRoot, type FileRoot } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

type R = { code: number; stdout: string; stderr: string };
const denied: R = { code: 1, stdout: "", stderr: "PermissionError: [WinError 5] Access is denied" };
const ok: R = { code: 0, stdout: "ok", stderr: "" };

function fake(results: R[]) {
  let runs = 0;
  const sleeps: number[] = [];
  return {
    run: async () => results[Math.min(runs++, results.length - 1)]!,
    sleep: async (ms: number) => void sleeps.push(ms),
    get runs() { return runs; },
    sleeps,
  };
}

test("two access-denied failures then success -> success after 3 runs", async () => {
  const f = fake([denied, denied, ok]);
  assert.equal(await retryLedgerRun(f.run, f.sleep), ok);
  assert.equal(f.runs, 3);
});

test("persistent access-denied failure -> last failure after the bound", async () => {
  const f = fake([denied]);
  assert.equal(await retryLedgerRun(f.run, f.sleep), denied);
  assert.equal(f.runs, 10);
  assert.ok(f.sleeps.every((ms) => ms <= 200));
});

test("ordinary refusal -> exactly one run", async () => {
  const refusal: R = { code: 1, stdout: "", stderr: "ledger: refused" };
  const f = fake([refusal]);
  assert.equal(await retryLedgerRun(f.run, f.sleep), refusal);
  assert.equal(f.runs, 1);
});

// ---- the TypeScript ledger's own rename retry (ledgercore.ts renameWithRetry / Ledger.save): the port-side twin of the shim loop above ----

const errCode = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: injected`), { code });

/** A rename that fails `fails` times with `code` (Infinity: always), then succeeds; counts the calls. */
function flaky(code: string, fails: number) {
  const st = { calls: 0, sleeps: [] as number[] };
  return {
    st,
    rename: () => {
      if (st.calls++ < fails) throw errCode(code);
    },
    sleep: (ms: number) => void st.sleeps.push(ms),
  };
}

test("RENAME_DELAYS_MS is the delay list of bin/ledger-run.mjs: nine delays, ten tries", () => {
  assert.deepEqual([...RENAME_DELAYS_MS], [10, 20, 40, 80, 160, 200, 200, 200, 200]);
});

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  test(`win32 ${code}: the final failure after 10 tries with exactly the delays`, () => {
    const f = flaky(code, Infinity);
    assert.throws(() => renameWithRetry(f.rename, { platform: "win32", sleep: f.sleep }), (e: NodeJS.ErrnoException) => e.code === code);
    assert.equal(f.st.calls, 10);
    assert.deepEqual(f.st.sleeps, [...RENAME_DELAYS_MS]);
  });
  for (const k of [1, 4, 9]) {
    test(`win32 ${code}: success after ${k} failures (${k + 1} tries, first ${k} delays)`, () => {
      const f = flaky(code, k);
      renameWithRetry(f.rename, { platform: "win32", sleep: f.sleep });
      assert.equal(f.st.calls, k + 1);
      assert.deepEqual(f.st.sleeps, RENAME_DELAYS_MS.slice(0, k));
    });
  }
  test(`non-win32 ${code}: no retry`, () => {
    for (const platform of ["linux", "darwin"]) {
      const f = flaky(code, Infinity);
      assert.throws(() => renameWithRetry(f.rename, { platform, sleep: f.sleep }), (e: NodeJS.ErrnoException) => e.code === code);
      assert.equal(f.st.calls, 1);
      assert.deepEqual(f.st.sleeps, []);
    }
  });
}

test("win32, other codes and errors without a code: no retry", () => {
  for (const code of ["ENOENT", "EEXIST", "EIO", "ENOSPC"]) {
    const f = flaky(code, Infinity);
    assert.throws(() => renameWithRetry(f.rename, { platform: "win32", sleep: f.sleep }));
    assert.equal(f.st.calls, 1, code);
  }
  let calls = 0;
  assert.throws(() => renameWithRetry(() => (calls++, (() => { throw new Error("plain"); })()), { platform: "win32", sleep: () => {} }), /plain/);
  assert.equal(calls, 1);
});

describe("Ledger.save through a failing rename", () => {
  const LEDGER = "- [ ] 1. a\n- [ ] V. v\n";
  /** Runs `note 1 x` with a file root whose rename fails `fails` times with `code`. */
  function run(platform: string, code: string, fails: number) {
    const dir = fs.realpathSync.native(mkTestTmp("ledger-rename-"));
    try {
      fs.writeFileSync(path.join(dir, "LEDGER-x.md"), LEDGER);
      const real = createFileRoot(dir, { cwd: dir });
      const st = { renames: 0, sleeps: [] as number[] };
      const root: FileRoot = {
        ...real,
        rename(a, b) {
          if (st.renames++ < fails) throw errCode(code);
          real.rename(a, b);
        },
      };
      const r = runLedger(["-f", "LEDGER-x.md", "note", "1", "x"], { fs: root, env: {}, cwd: dir }, { platform, sleep: (ms) => void st.sleeps.push(ms) });
      return { r, st, left: fs.readdirSync(dir).sort(), text: fs.readFileSync(path.join(dir, "LEDGER-x.md"), "utf8") };
    } finally {
      rmTestTmp(dir);
    }
  }

  test("win32: EPERM twice then success: exit 0, saved, no temp file, two delays", () => {
    const o = run("win32", "EPERM", 2);
    assert.equal(o.r.exit, 0, o.r.stderr);
    assert.deepEqual(o.left, ["LEDGER-x.md"]);
    assert.match(o.text, /^- \[ \] 1\. a — x\n/);
    assert.equal(o.st.renames, 3);
    assert.deepEqual(o.st.sleeps, [10, 20]);
  });

  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    test(`win32: ${code} on every try: exit 1 with the OSError line, ledger unchanged, temp file removed, 10 tries`, () => {
      const o = run("win32", code, Infinity);
      assert.equal(o.r.exit, 1);
      assert.equal(o.r.stdout, "");
      assert.match(o.r.stderr, /^ledger: \[(Errno|WinError) \d+\] .*: '.*\.ledger-.*\.tmp' -> 'LEDGER-x\.md'\r?\n$/);
      assert.equal(o.text, LEDGER);
      assert.deepEqual(o.left, ["LEDGER-x.md"]);
      assert.equal(o.st.renames, 10);
      assert.deepEqual(o.st.sleeps, [...RENAME_DELAYS_MS]);
    });
  }

  test("linux: EPERM once is final (no retry), temp file removed, exit 1", () => {
    const o = run("linux", "EPERM", Infinity);
    assert.equal(o.r.exit, 1);
    assert.equal(o.st.renames, 1);
    assert.deepEqual(o.st.sleeps, []);
    assert.deepEqual(o.left, ["LEDGER-x.md"]);
    assert.equal(o.text, LEDGER);
  });

  test("win32: ENOENT is final at once", () => {
    const o = run("win32", "ENOENT", Infinity);
    assert.equal(o.r.exit, 1);
    assert.equal(o.st.renames, 1);
    assert.deepEqual(o.left, ["LEDGER-x.md"]);
  });

  test("win32: mark saves .done.md first then live .md; EPERM retries on .done.md rename", () => {
    const dir = fs.realpathSync.native(mkTestTmp("ledger-rename-done-"));
    try {
      fs.writeFileSync(path.join(dir, "LEDGER-x.md"), LEDGER);
      const real = createFileRoot(dir, { cwd: dir });
      const renamedTargets: string[] = [];
      let doneAttempts = 0;
      const sleeps: number[] = [];
      const root: FileRoot = {
        ...real,
        rename(a, b) {
          renamedTargets.push(path.basename(b));
          if (path.basename(b) === "LEDGER-x.done.md" && doneAttempts++ < 2) {
            throw errCode("EPERM");
          }
          real.rename(a, b);
        },
      };
      const r = runLedger(
        ["-f", "LEDGER-x.md", "mark", "1"],
        { fs: root, env: {}, cwd: dir },
        { platform: "win32", sleep: (ms) => void sleeps.push(ms) },
      );
      assert.equal(r.exit, 0, r.stderr);
      assert.deepEqual(renamedTargets, ["LEDGER-x.done.md", "LEDGER-x.done.md", "LEDGER-x.done.md", "LEDGER-x.md"]);
      assert.deepEqual(sleeps, [10, 20]);
    } finally {
      rmTestTmp(dir);
    }
  });

  test("save order: if live .md rename fails, .done.md was already saved first", () => {
    const dir = fs.realpathSync.native(mkTestTmp("ledger-save-order-"));
    try {
      fs.writeFileSync(path.join(dir, "LEDGER-x.md"), LEDGER);
      const real = createFileRoot(dir, { cwd: dir });
      const root: FileRoot = {
        ...real,
        rename(a, b) {
          if (path.basename(b) === "LEDGER-x.md") throw errCode("EIO");
          real.rename(a, b);
        },
      };
      const r = runLedger(["-f", "LEDGER-x.md", "mark", "1"], { fs: root, env: {}, cwd: dir }, { platform: "linux" });
      assert.equal(r.exit, 1);
      assert.equal(fs.existsSync(path.join(dir, "LEDGER-x.done.md")), true);
      assert.equal(fs.readFileSync(path.join(dir, "LEDGER-x.md"), "utf8"), LEDGER);
    } finally {
      rmTestTmp(dir);
    }
  });
});
