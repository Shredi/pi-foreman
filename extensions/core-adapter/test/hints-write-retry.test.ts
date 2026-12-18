// Ledger hint writes (hints.ts writeHint) append to the sibling .log file using appendRetry on sharing
// errors (Windows: EPERM, EACCES, EBUSY). `append` is injected: a retry that succeeds lands the log line;
// an append that keeps failing leaves the live ledger untouched and reports code and attempts through onFail;
// any other error or a symlink .log is not retried.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { HintLog, writeHint } from "../hints.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const LEDGER = "# L\n\n- [ ] 1. a\n- [ ] V. verify\n";
const NOW = new Date("2026-10-24T12:00:00Z");

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: refused`), { code });

/** A temp dir holding one ledger; the caller removes the dir. */
function ledgerDir(): { dir: string; ledger: string; logFile: string } {
  const dir = mkTestTmp("hint-write-");
  const ledger = path.join(dir, "LEDGER-t.md");
  const logFile = path.join(dir, "LEDGER-t.log");
  fs.writeFileSync(ledger, LEDGER, "utf8");
  return { dir, ledger, logFile };
}

test("hint write: default append lands the log line in .log and leaves live .md untouched", () => {
  const { dir, ledger, logFile } = ledgerDir();
  try {
    assert.deepEqual(writeHint(ledger, ["1"], "ledger mark", undefined, { now: NOW }), ["1"]);
    assert.equal(fs.readFileSync(ledger, "utf8"), LEDGER);
    assert.equal(fs.readFileSync(logFile, "utf8"), "2026-10-24 [1] ledger mark\n");
    assert.deepEqual(fs.readdirSync(dir).sort(), ["LEDGER-t.log", "LEDGER-t.md"]);
  } finally {
    rmTestTmp(dir);
  }
});

test("hint write: append refused twice with EPERM/EBUSY lands on the third attempt", () => {
  const { dir, ledger, logFile } = ledgerDir();
  try {
    const failures: unknown[] = [];
    const log = new HintLog();
    let calls = 0;
    const append = (file: string, data: string): void => {
      calls++;
      if (calls === 1) throw errno("EPERM");
      if (calls === 2) throw errno("EACCES");
      fs.appendFileSync(file, data, "utf8");
    };
    assert.deepEqual(writeHint(ledger, ["1"], "ledger mark", log, { now: NOW, append, onFail: (f) => failures.push(f) }), ["1"]);
    assert.equal(calls, 3);
    assert.deepEqual(failures, []);
    assert.equal(fs.readFileSync(ledger, "utf8"), LEDGER);
    assert.equal(fs.readFileSync(logFile, "utf8"), "2026-10-24 [1] ledger mark\n");
    assert.deepEqual(log.last(1), ["1: 2026-10-24 ledger mark"]);
  } finally {
    rmTestTmp(dir);
  }
});

test("hint write: append that keeps failing with EBUSY gives up, keeps ledger untouched and reports code and attempts", () => {
  const { dir, ledger, logFile } = ledgerDir();
  try {
    const failures: unknown[] = [];
    const log = new HintLog();
    let calls = 0;
    const append = (): void => {
      calls++;
      throw errno("EBUSY");
    };
    assert.deepEqual(writeHint(ledger, ["1"], "ledger mark", log, { now: NOW, append, onFail: (f) => failures.push(f) }), []);
    assert.equal(calls, 8);
    assert.deepEqual(failures, [{ code: "EBUSY", attempts: 8 }]);
    assert.equal(fs.readFileSync(ledger, "utf8"), LEDGER);
    assert.equal(fs.existsSync(logFile), false);
    assert.deepEqual(log.last(5), []);
  } finally {
    rmTestTmp(dir);
  }
});

test("hint write: a non-retryable append error is not retried and is reported", () => {
  const { dir, ledger } = ledgerDir();
  try {
    const failures: unknown[] = [];
    let calls = 0;
    const append = (): void => {
      calls++;
      throw errno("ENOENT");
    };
    assert.deepEqual(writeHint(ledger, ["1"], "ledger mark", undefined, { now: NOW, append, onFail: (f) => failures.push(f) }), []);
    assert.equal(calls, 1);
    assert.deepEqual(failures, [{ code: "ENOENT", attempts: 1 }]);
    assert.equal(fs.readFileSync(ledger, "utf8"), LEDGER);
  } finally {
    rmTestTmp(dir);
  }
});

test("hint write: symlink .log is refused without calling append and leaves live .md untouched", () => {
  const { dir, ledger, logFile } = ledgerDir();
  try {
    const target = path.join(dir, "target.log");
    fs.writeFileSync(target, "orig\n", "utf8");
    fs.symlinkSync(target, logFile);
    const failures: unknown[] = [];
    let calls = 0;
    assert.deepEqual(writeHint(ledger, ["1"], "ledger mark", undefined, { now: NOW, append: () => { calls++; }, onFail: (f) => failures.push(f) }), []);
    assert.equal(calls, 0);
    assert.deepEqual(failures, [{ code: "ELOOP", attempts: 0 }]);
    assert.equal(fs.readFileSync(ledger, "utf8"), LEDGER);
    assert.equal(fs.readFileSync(target, "utf8"), "orig\n");
  } finally {
    rmTestTmp(dir);
  }
});
