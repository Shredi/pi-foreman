import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { removeTreeWithRetry } from "../../scripts/rm_retry.mjs";

const failure = (code) => Object.assign(new Error(code), { code });

test("removal retries the whole tree twice on EBUSY and then succeeds", () => {
  const calls = [];
  let attempts = 0;
  removeTreeWithRetry("fixture", {
    rm(dir, options) {
      calls.push([dir, options]);
      if (++attempts < 3) throw failure("EBUSY");
    },
    wait(ms) { calls.push(ms); },
  });
  const remove = ["fixture", { recursive: true, force: true }];
  assert.deepEqual(calls, [remove, 500, remove, 500, remove]);
});

test("removal stops after five EBUSY attempts and throws the last error", () => {
  const errors = Array.from({ length: 5 }, () => failure("EBUSY"));
  const waits = [];
  let attempts = 0;
  assert.throws(() => removeTreeWithRetry("fixture", {
    rm() { throw errors[attempts++]; },
    wait(ms) { waits.push(ms); },
  }), (error) => error === errors[4]);
  assert.equal(attempts, 5);
  assert.deepEqual(waits, [500, 500, 500, 500]);
});

test("removal propagates EACCES without waiting", () => {
  const denied = failure("EACCES");
  let attempts = 0;
  assert.throws(() => removeTreeWithRetry("fixture", {
    rm() { attempts++; throw denied; },
    wait() { assert.fail("EACCES must not be retried"); },
  }), (error) => error === denied);
  assert.equal(attempts, 1);
});

test("removal defaults to deleting a real tree", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pf-rm-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "file"), "fixture");
  removeTreeWithRetry(dir);
  assert.equal(existsSync(dir), false);
});
