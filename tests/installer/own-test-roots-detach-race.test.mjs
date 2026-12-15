import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../../scripts/foreman_test_run.mjs", import.meta.url));
test("detached launcher does not resurrect a completed worker record", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), process.platform === "win32" ? "detach-race-" : 'detach-race-\\"-'));
  try {
    const hook = path.join(base, "pause.cjs"), lock = path.join(base, "lock");
    fs.writeFileSync(hook, `const fs = require('node:fs'); const old = fs.existsSync; fs.existsSync = function(p) { const result = old.call(this, p); if (!process.env.FOREMAN_TEST_DETACHED && String(p).endsWith('.done.json') && !result) { const end = Date.now() + 20000; while (Date.now() < end && !old.call(fs, p)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); if (!old.call(fs, p)) throw new Error('worker did not finish'); const active = String(p).replace('test-history', 'test-runs').replace('.done.json', '.json'); while (Date.now() < end && old.call(fs, active)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } return result; }; require('node:module').syncBuiltinESMExports();`);
    const env = { ...process.env, HOME: base, USERPROFILE: base, TMPDIR: base, TMP: base, TEMP: base, FOREMAN_TEST_LOCK_DIR: lock, FOREMAN_TEST_REUSE: "0", NODE_OPTIONS: `--require=${JSON.stringify(hook)}` };
    for (const key of ["FOREMAN_TEST_TMP_ROOT", "PI_FOREMAN_TEST_TMP", "FOREMAN_TEST_OUTER_RUN", "CI"]) delete env[key];
    const start = spawnSync(process.execPath, [runner, "--detach", "--exec", "--", process.execPath, "-e", ""], { cwd: base, env, encoding: "utf8", timeout: 30000 });
    assert.equal(start.status, 0, start.stderr);
    const id = /run ([a-z0-9-]+) detached/.exec(start.stdout)?.[1];
    assert.ok(id, start.stdout);
    assert.ok(fs.existsSync(path.join(lock, "test-history", `${id}.done.json`)));
    assert.ok(fs.readFileSync(path.join(lock, "test-history", "history.jsonl"), "utf8").includes(id));
    assert.ok(!fs.existsSync(path.join(lock, "test-runs", `${id}.json`)));
    assert.ok(!fs.existsSync(path.join(lock, "test-lock")));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
