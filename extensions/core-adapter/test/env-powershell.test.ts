import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { patchShellEnv, type Env } from "../env.ts";
import { trackedTmp } from "./_tmpbase.ts";

const removed = [
  String.raw`C:\Program Files\PowerShell\7\Modules`,
  "D:\\Tools\\Portable PowerShell\\mOdUlEs\\",
  String.raw`C:\Program Files\WindowsApps\Microsoft.PowerShell_7.5.0.0_x64__example\Modules`,
];
const kept = [
  String.raw`C:\Profile\Documents\PowerShell\Modules`,
  String.raw`D:\Redirected\Documents\PowerShell\Modules`,
  String.raw`C:\Program Files\PowerShell\Modules`,
  String.raw`C:\Profile\Project\PowerShell\Modules`,
  String.raw`D:\CustomModules`,
  String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\Modules`,
  String.raw`C:\Program Files\WindowsPowerShell\Modules`,
];
const fileCheck = (file: string) => removed.some((entry) => file === path.win32.join(path.win32.dirname(entry), "pwsh.exe"));
function patch(env: Env, platform = "win32", exists?: (file: string) => boolean) {
  patchShellEnv({ env, binDir: "bin", python: null, markerDir: "state", platform, exists });
}

test("win32 removes only pwsh sibling Modules directories, retaining order and key case", () => {
  const env = { psmodulepath: [removed[0], ...kept.slice(0, 3), removed[1], ...kept.slice(3), removed[2]].join(";") };
  patch(env, "win32", fileCheck);
  assert.equal(env.psmodulepath, kept.join(";"));
  patch(env, "win32", fileCheck);
  assert.equal(env.psmodulepath, kept.join(";"), "reapplying the patch is idempotent");
});

test("win32 deletes PSModulePath when no entries remain", () => {
  const env = { PSModulePath: removed.join(";") };
  patch(env, "win32", fileCheck);
  assert.equal(Object.hasOwn(env, "PSModulePath"), false);
});

test("PSModulePath is left alone off Windows", () => {
  const env = { PSModulePath: [...removed, ...kept].join(";") };
  const expected = env.PSModulePath;
  patch(env, "darwin", () => assert.fail("only Windows inspects the paths"));
  assert.equal(env.PSModulePath, expected);
});

const psLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;
const run = (exe: string, cmd: string, env: Env) => spawnSync(exe, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(cmd, "utf16le").toString("base64")], { env, encoding: "utf8", timeout: 20_000, windowsHide: true });

test("real Windows PowerShell 5.1 resolves its own command and pwsh keeps custom modules", {
  skip: process.platform !== "win32" && "uses Windows PowerShell 5.1 alongside pwsh",
}, (t) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
  const parent = run("pwsh.exe", "[Console]::WriteLine($PSHOME); [Console]::WriteLine($env:PSModulePath)", env);
  if ((parent.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" && !process.env.CI) return t.skip("pwsh.exe not installed");
  assert.equal(parent.status, 0, parent.error?.message ?? parent.stderr);
  const [pshome, inherited] = parent.stdout.trim().split(/\r?\n/);
  assert.ok(inherited.toLowerCase().split(";").includes(path.join(pshome, "Modules").toLowerCase()));
  const dir = trackedTmp("pf-psmodules-");
  const moduleDir = path.join(dir, "ProbeCustom");
  fs.mkdirSync(moduleDir);
  fs.writeFileSync(path.join(moduleDir, "ProbeCustom.psm1"), "function Get-ProbeCustom { 'probe-custom-ok' }\n");
  const file = path.join(dir, "content");
  fs.writeFileSync(file, "abc");
  env.PSModulePath = `${dir};${inherited}`;
  patchShellEnv({ env, binDir: dir, python: null, markerDir: dir, platform: "win32" });
  const legacy = run("powershell.exe", `$ErrorActionPreference = 'Stop'; [Console]::WriteLine((Get-FileHash -LiteralPath ${psLiteral(file)} -Algorithm SHA256).Hash); [Console]::WriteLine((Get-Command Get-FileHash).Source)`, env);
  assert.equal(legacy.status, 0, legacy.error?.message ?? legacy.stderr);
  assert.deepEqual(legacy.stdout.trim().split(/\r?\n/), ["BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD", "Microsoft.PowerShell.Utility"]);
  const modern = run("pwsh.exe", "$ErrorActionPreference = 'Stop'; Import-Module ProbeCustom; [Console]::WriteLine((Get-ProbeCustom))", env);
  assert.equal(modern.status, 0, modern.error?.message ?? modern.stderr);
  assert.equal(modern.stdout.trim(), "probe-custom-ok");
});
