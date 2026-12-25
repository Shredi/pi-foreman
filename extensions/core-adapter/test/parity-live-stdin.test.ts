// The stdin of the live runner's Python side (_parity.ts, runPythonRaw): ready in full before the process starts, and no file left behind.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { needPython, runLive, type PortMain } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

// A script may read stdin only when bytes are ready at its first look, so a pipe the runner fills after the start is a race.
test("the Python side starts with its whole stdin ready: a regular file with the exact bytes", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const code = "import os,stat,sys\nregular = stat.S_ISREG(os.fstat(0).st_mode)\nsys.stdout.buffer.write(b'regular=%d %s' % (regular, sys.stdin.buffer.read().hex().encode()))";
  const main: PortMain = async (_argv, io) => ({ exit: 0, stdout: `regular=1 ${Buffer.from(io.stdin, "utf8").toString("hex")}`, stderr: "" });
  for (const stdin of ["", "hi\r\né🙂\0\x1a\n", "a\ud800b\udcff", "x".repeat(200_000)]) {
    const [r] = await runLive(py, { python: { code }, main, stdin });
    assert.equal(r!.comparison.equal, true, JSON.stringify(r!.comparison.diffs).slice(0, 400));
  }
});

test("no stdin file is left behind after a run, a timeout or a failed start", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const base = mkTestTmp("pf-live-base-");
  const previous = process.env.PI_FOREMAN_TEST_TMP;
  process.env.PI_FOREMAN_TEST_TMP = base;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_FOREMAN_TEST_TMP;
    else process.env.PI_FOREMAN_TEST_TMP = previous;
    rmTestTmp(base);
  });
  const main: PortMain = async () => ({ exit: 0, stdout: "", stderr: "" });
  const [r] = await runLive(py, { python: { code: "pass" }, main, stdin: "x" });
  assert.equal(r!.comparison.equal, true, JSON.stringify(r!.comparison.diffs));
  assert.deepEqual(fs.readdirSync(base), []);
  await assert.rejects(runLive(py, { python: { code: "import time;time.sleep(60)" }, main, stdin: "x", timeoutMs: 300 }), /python did not run/);
  assert.deepEqual(fs.readdirSync(base), []);
  await assert.rejects(runLive({ ...py, executable: path.join(base, "no-python") }, { python: { code: "pass" }, main, stdin: "x" }), /python did not run/);
  assert.deepEqual(fs.readdirSync(base), []);
});
