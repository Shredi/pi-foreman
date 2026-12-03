// Pi 1.8's getShellConfig answers Git Bash with commandTransport "env"; we use only its `shell`, so both transports must work.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveBgShell } from "../bgshell.ts";
import { scriptShell } from "../scriptrun.ts";
import type { ShellConfigFn } from "../bg.ts";

const BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const envCfg: ShellConfigFn = () => ({ shell: BASH, args: ["-c", "eval \"$PI_BASH_COMMAND\""], commandTransport: "env" });
const wslCfg: ShellConfigFn = () => ({ shell: "C:\\Windows\\System32\\bash.exe", args: [], commandTransport: "stdin" });

test("env transport with Git Bash: scriptShell returns the bash path", () => {
  assert.equal(scriptShell("win32", { getShellConfig: envCfg }), BASH);
});

test("env transport with Git Bash: resolveBgShell sets PI_BG_SHELL and PI_BG_SHELL_PATH", () => {
  const env: NodeJS.ProcessEnv = {};
  assert.deepEqual(resolveBgShell({ platform: "win32", env, getShellConfig: envCfg, exists: () => true }), { set: true, noBash: false });
  assert.deepEqual(env, { PI_BG_SHELL: "bash", PI_BG_SHELL_PATH: BASH });
});

test("stdin transport (WSL launcher): no script shell, nothing set", () => {
  assert.equal(scriptShell("win32", { getShellConfig: wslCfg }), null);
  const env: NodeJS.ProcessEnv = {};
  assert.deepEqual(resolveBgShell({ platform: "win32", env, getShellConfig: wslCfg, exists: () => true }), { set: false, noBash: false });
  assert.deepEqual(env, {});
});
