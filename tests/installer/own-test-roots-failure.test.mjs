import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../../scripts/foreman_test_run.mjs", import.meta.url));
for (const kind of ["pf-run-", "pf-spawn-count-"]) for (const detached of [false, true]) {
  test(`${kind} setup failure ${detached ? "detached" : "foreground"} ends without a command or lock`, () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "own failure-"));
    try {
      const temp = path.join(base, "temp"), home = path.join(base, "home"), lock = path.join(base, "lock");
      fs.mkdirSync(temp); fs.mkdirSync(home);
      const hook = path.join(base, "failure.cjs"), marker = path.join(base, "command-ran"), file = path.join(base, "probe.test.mjs");
      const workerPid = path.join(base, "worker.pid");
      fs.writeFileSync(hook, `const fs = require('node:fs'); if (process.env.FOREMAN_TEST_DETACHED === '1') fs.writeFileSync(${JSON.stringify(workerPid)}, String(process.pid)); const old = fs.mkdtempSync; fs.mkdtempSync = function(p, ...args) { if (process.env.INJECT_FAILURE && p.includes(${JSON.stringify(kind)})) throw new Error('injected setup failure'); return old.call(this, p, ...args); }; require('node:module').syncBuiltinESMExports();`);
      fs.writeFileSync(file, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`);
      const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, HOME: home, USERPROFILE: home, FOREMAN_TEST_LOCK_DIR: lock, FOREMAN_TEST_REUSE: "0", NODE_OPTIONS: `--require=${JSON.stringify(hook)}` };
      for (const key of ["FOREMAN_TEST_TMP_ROOT", "PI_FOREMAN_TEST_TMP", "FOREMAN_TEST_OUTER_RUN", "NODE_TEST_CONTEXT", "CI"]) delete env[key];
      const run = (args, runEnv = env) => spawnSync(process.execPath, [runner, ...args], { cwd: base, env: runEnv, encoding: "utf8", timeout: 30000 });
      const control = run(["probe.test.mjs"], { ...env, FOREMAN_TEST_LOCK_DIR: path.join(base, "control-lock") });
      assert.equal(control.status, 0, control.stdout + control.stderr);
      assert.equal(fs.readFileSync(marker, "utf8"), "ran");
      fs.unlinkSync(marker);
      const failureEnv = { ...env, INJECT_FAILURE: "1" };
      const start = run([...(detached ? ["--detach"] : []), "probe.test.mjs"], failureEnv);
      let result = start;
      if (detached) {
        assert.equal(start.status, 0, start.stderr);
        const id = /run ([a-z0-9-]+) detached/.exec(start.stdout)?.[1];
        assert.ok(id, start.stdout + start.stderr);
        result = run(["--wait", id, "--max", "20"]);
        assert.match(result.stdout + result.stderr, / done, exit [1-9]/);
        assert.doesNotMatch(result.stdout + result.stderr, / died/);
        const pid = Number(fs.readFileSync(workerPid, "utf8"));
        assert.ok(Number.isInteger(pid) && pid > 0);
        const deadline = Date.now() + 10000;
        let alive = true;
        while (Date.now() < deadline) {
          try { process.kill(pid, 0); } catch (e) {
            if (e.code !== "ESRCH") throw e;
            alive = false;
            break;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        assert.equal(alive, false, `detached worker ${pid} did not exit`);
      }
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, kind === "pf-run-" ? /no run temp root \(injected setup failure\)/ : /no spawn count dir \(injected setup failure\)/);
      assert.ok(!fs.existsSync(marker));
      assert.ok(!fs.existsSync(path.join(lock, "test-lock")));
      const active = path.join(lock, "test-runs");
      assert.deepEqual(fs.existsSync(active) ? fs.readdirSync(active) : [], []);
      const history = path.join(lock, "test-history", "history.jsonl");
      assert.ok(fs.existsSync(history));
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
}
