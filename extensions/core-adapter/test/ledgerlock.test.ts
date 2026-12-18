import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LedgerGate } from "../ledgerlock.ts";
import { writeHint } from "../hints.ts";
import { logPathOf } from "../ledgerrules.ts";

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function ledger(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledgerlock-"));
  made.push(dir);
  const f = path.join(dir, "LEDGER-x.md");
  fs.writeFileSync(f, "# Ledger\n\n- [ ] 1. one\n- [ ] 2. two\n");
  return f;
}

/** What a `ledger mark N` child does: read at start, replace at the end. */
function childMark(f: string, n: number): { finish: () => void } {
  const before = fs.readFileSync(f, "utf8");
  return { finish: () => fs.writeFileSync(f, before.replace(new RegExp(`\\[ \\] ${n}\\.`), `[x] ${n}.`)) };
}

test("a hint requested while a ledger bash holds the gate is applied after it; mark lands in .md and hint lands in .log", () => {
  const f = ledger();
  const logFile = logPathOf(f);
  const g = new LedgerGate();
  g.hold("call-1");
  const child = childMark(f, 2);
  g.defer(() => void writeHint(f, ["2"], "review PASS"));
  assert.equal(fs.existsSync(logFile), false, "deferred, not written yet");
  child.finish();
  g.release("call-1");
  const out = fs.readFileSync(f, "utf8");
  assert.match(out, /\[x\] 2\./);
  assert.doesNotMatch(out, /review PASS/);
  assert.match(fs.readFileSync(logFile, "utf8"), /\[2\] review PASS/);
});

test("without the gate a concurrent hint writes .log immediately while child mark updates .md", () => {
  const f = ledger();
  const logFile = logPathOf(f);
  const child = childMark(f, 2);
  writeHint(f, ["2"], "review PASS");
  child.finish();
  assert.match(fs.readFileSync(f, "utf8"), /\[x\] 2\./);
  assert.match(fs.readFileSync(logFile, "utf8"), /\[2\] review PASS/);
});

test("no ledger call in flight: a hint is written immediately to .log", () => {
  const f = ledger();
  const logFile = logPathOf(f);
  const g = new LedgerGate();
  g.defer(() => void writeHint(f, ["1"], "launched"));
  assert.doesNotMatch(fs.readFileSync(f, "utf8"), /launched/);
  assert.match(fs.readFileSync(logFile, "utf8"), /\[1\] launched/);
});

test("release on timeout frees the lock and applies the deferred hint to .log", async () => {
  const f = ledger();
  const logFile = logPathOf(f);
  const g = new LedgerGate(20);
  g.hold("lost");
  g.defer(() => void writeHint(f, ["1"], "late hint"));
  assert.equal(fs.existsSync(logFile), false);
  await new Promise((r) => setTimeout(r, 80));
  assert.match(fs.readFileSync(logFile, "utf8"), /\[1\] late hint/);
});

test("an exclusive queued before the hold runs first; the hold, taken after the handler's last await, then blocks later exclusives (no deadlock via reviewSync)", async () => {
  const g = new LedgerGate(60_000);
  const order: string[] = [];
  // markByReview queued on reviewSync while the tool_call handler is still awaiting it
  const review = g.exclusive(() => void order.push("review"));
  await review; // the handler's await reviewSync resolves without any hold in place
  g.hold("call"); // the handler now returns allow
  const later = g.exclusive(() => void order.push("later"));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(order, ["review"]);
  g.release("call"); // tool_execution_end
  await later;
  assert.deepEqual(order, ["review", "later"]);
});

test("exclusive waits for a hold, then runs; a deferred hint lands in .log after the exclusive run", async () => {
  const f = ledger();
  const logFile = logPathOf(f);
  const g = new LedgerGate();
  g.hold("c");
  const order: string[] = [];
  const ex = g.exclusive(async () => {
    order.push("run");
    const child = childMark(f, 1);
    await new Promise((r) => setTimeout(r, 5));
    g.defer(() => void writeHint(f, ["1"], "hint during run"));
    child.finish();
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, [], "waits for the hold");
  g.release("c");
  await ex;
  const out = fs.readFileSync(f, "utf8");
  assert.deepEqual(order, ["run"]);
  assert.match(out, /\[x\] 1\./);
  assert.match(fs.readFileSync(logFile, "utf8"), /\[1\] hint during run/);
});

test("exclusive releases when fn throws; no deadlock afterwards", async () => {
  const g = new LedgerGate();
  await assert.rejects(g.exclusive(() => Promise.reject(new Error("boom"))), /boom/);
  assert.equal(await g.exclusive(() => 7), 7);
});

test("exclusive runs never overlap", async () => {
  const g = new LedgerGate();
  let inside = 0;
  let max = 0;
  const run = () => g.exclusive(async () => {
    max = Math.max(max, ++inside);
    await new Promise((r) => setTimeout(r, 5));
    inside--;
  });
  await Promise.all([run(), run(), run()]);
  assert.equal(max, 1);
});
