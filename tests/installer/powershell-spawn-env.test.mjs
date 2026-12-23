import "./_sandbox-home.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { queryPowerShell } from "../../setup.mjs";
import { psRun } from "../../extensions/core-adapter/paneresume-cli.ts";

const isModulePath = (key) => key.toLowerCase() === "psmodulepath";
function capture(t) {
  const saved = Object.entries(process.env).filter(([key]) => isModulePath(key));
  for (const [key] of saved) delete process.env[key];
  process.env.psmodulepath = "inherited-modules";
  const calls = [];
  const spy = t.mock.method(childProcess, "spawnSync", (exe, _args, opts) => {
    calls.push({ exe, env: { ...(opts?.env ?? process.env) } });
    return { status: 0, stdout: "test-documents\nRemoteSigned\n" };
  });
  syncBuiltinESMExports();
  t.after(() => {
    spy.mock.restore();
    syncBuiltinESMExports();
    delete process.env.psmodulepath;
    for (const [key, value] of saved) process.env[key] = value;
  });
  return calls;
}

test("installer query clears the Windows PowerShell module path but preserves it for pwsh", (t) => {
  const calls = capture(t);
  const pwsh = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`;
  queryPowerShell(pwsh);
  queryPowerShell("powershell");
  assert.deepEqual(calls.map(({ exe }) => exe), [pwsh, "powershell"]);
  assert.deepEqual(Object.entries(calls[0].env).filter(([key]) => isModulePath(key)), [["psmodulepath", "inherited-modules"]]);
  assert.deepEqual(Object.keys(calls[1].env).filter(isModulePath), []);
  assert.equal(process.env.psmodulepath, "inherited-modules");
});

test("pane resume starts its Windows PowerShell with no PSModulePath", (t) => {
  const calls = capture(t);
  psRun("Get-Process");
  assert.deepEqual(calls.map(({ exe }) => exe), ["powershell"]);
  assert.deepEqual(Object.keys(calls[0].env).filter(isModulePath), []);
  assert.equal(process.env.psmodulepath, "inherited-modules");
});
