// Windows only: Pi's REAL getShellConfig (no fake) through scriptShell, runScript and resolveBgShell. CI runs it in a test-windows adapter shard.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { resolveBgShell } from "../bgshell.ts";
import { runScript, scriptShell } from "../scriptrun.ts";

const skip = process.platform !== "win32" ? "Windows only (real Git Bash)" : false;

test("real getShellConfig: scriptShell gives an absolute Git Bash path", { skip }, () => {
  const sh = scriptShell("win32", { getShellConfig });
  assert.ok(sh && path.win32.isAbsolute(sh) && /bash(\.exe)?$/i.test(sh), String(sh));
});

test("real getShellConfig: runScript runs a script through Git Bash and logs its output", { skip }, async (t) => {
  const root = fs.realpathSync(mkTestTmp("pf-gitbash-"));
  t.after(() => rmTestTmp(root));
  const tmp = path.join(root, "tmp");
  const ws = path.join(root, "ws");
  fs.mkdirSync(tmp);
  fs.mkdirSync(ws);
  const logPath = path.join(root, "logs", "real.log");
  const r = await runScript({ bytes: Buffer.from("echo pi18-script-ok\n"), kind: "dry", cwd: ws, logPath, platform: "win32", getShellConfig, tmpDir: tmp });
  assert.ok(!("code" in r), JSON.stringify(r));
  assert.equal(r.error, undefined);
  assert.equal(r.exitCode, 0);
  assert.match(fs.readFileSync(logPath, "utf8"), /pi18-script-ok/);
});

test("real getShellConfig: resolveBgShell sets the bash env and that bash runs a bg-style -c command", { skip }, () => {
  const env: NodeJS.ProcessEnv = {};
  const res = resolveBgShell({ platform: "win32", env, getShellConfig });
  assert.equal(res.set, true, JSON.stringify(res));
  assert.equal(env.PI_BG_SHELL, "bash");
  assert.ok(env.PI_BG_SHELL_PATH);
  // argv as pi-background-tasks' resolveShellPolicy gives policy bash: ["-c", command]
  const p = spawnSync(env.PI_BG_SHELL_PATH, ["-c", "echo pi18-bg-ok"], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /pi18-bg-ok/);
});
