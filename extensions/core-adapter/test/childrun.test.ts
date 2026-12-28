import assert from "node:assert/strict";
import { test } from "node:test";
import { runChildSync } from "./_childrun.ts";

const sleep = "setTimeout(() => {}, 60_000)";

test("a sleeping child times out promptly and names the test and command", () => {
  const start = performance.now();
  assert.throws(() => runChildSync(process.execPath, ["-e", sleep], { timeout: 1_000 }), (error: Error) => {
    assert.match(error.message, /childrun\.test\.ts:\d+/);
    assert.match(error.message, /1000 ms/);
    assert.ok(error.message.includes(`${JSON.stringify(process.execPath)} "-e" ${JSON.stringify(sleep)}`), error.message);
    return true;
  });
  assert.ok(performance.now() - start < 15_000, "the timeout must not wait for the 60 s sleep");
});

test("a timeout reports the stdout byte count and stderr tail", { timeout: 15_000 }, () => {
  const longComment = "z".repeat(1024);
  const code = `process.stdout.write('é'); process.stderr.write('x'.repeat(2048) + 'ready'); ${sleep}; /* ${longComment} */`;
  assert.throws(() => runChildSync(process.execPath, ["-e", code], { encoding: "utf8", timeout: 5_000 }), (error: Error) => {
    assert.match(error.message, /stdout: 2 bytes/);
    assert.match(error.message, /stderr tail: x+ready$/);
    assert.ok(!error.message.includes("x".repeat(2048)), "stderr must be shortened");
    assert.ok(!error.message.includes(longComment), "long command arguments must be shortened");
    return true;
  });
});

test("a normal exit preserves status, stdout and stderr, including nonzero status", () => {
  for (const status of [0, 7]) {
    const result = runChildSync(process.execPath, ["-e", `process.stdout.write('out'); process.stderr.write('err'); process.exitCode = ${status}`], { encoding: "utf8" });
    assert.equal(result.error, undefined);
    assert.equal(result.status, status);
    assert.equal(result.stdout, "out");
    assert.equal(result.stderr, "err");
  }
});

test("a missing executable is returned as a start error", () => {
  const result = runChildSync(`${import.meta.dirname}/nonexistent-childrun-program`, []);
  assert.equal((result.error as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
});
