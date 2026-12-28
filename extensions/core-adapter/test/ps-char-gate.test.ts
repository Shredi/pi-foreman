import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { psSkipOnlyOk } from "../fastallow.ts";
import { gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { psWords, type PhysicalPsWord } from "../pswords.ts";
import { SELF_RULING_REASON, selfRulingRefusal } from "../ruling.ts";
import { parseShell } from "../shellast.ts";
import { r11Rig } from "./_r11rig.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const base = fs.realpathSync(mkTestTmp("pf-ps-chars-"));
const cwd = path.join(base, "wt");
const home = path.join(base, "home");
const agentDir = path.join(home, ".pi", "agent");
const handoff = path.join(base, "handoff");
const spaced = path.join(base, "space handoff");
for (const dir of [path.join(cwd, ".git"), agentDir, handoff, spaced]) fs.mkdirSync(dir, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));
const fwd = (p: string) => p.replaceAll("\\", "/");
const shield = (s: string) => `'${s.replaceAll("'", "''")}'`;
const bt = "`";
const rig: GateRoots = { worktree: cwd, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: false, home, agentDir };
const evaluate = (command: string, tool = "powershell", roots?: GateRoots) => gateEvaluate(tool, { command }, cwd, {
  env: () => ({ cwd, home, agentDir, platform: process.platform, writeRoots: [cwd], child: true, builder: true, resolver: () => null }),
  ...(roots ? { roots: () => roots } : {}), unclassified: "judge",
});
const verdict = (command: string, tool?: string, roots?: GateRoots) => {
  const answer = evaluate(command, tool, roots);
  return answer.result?.rule ?? answer.danger?.name ?? "run";
};

// Command lines below go only to gateEvaluate or the word readers; none is run.
for (const [label, command, expected, tool] of [
  ["typographic name", "& ‘Remove-Item’ -Recurse ~", "floor-rm-system"],
  ["typographic target", "Remove-Item -Recurse “~”", "floor-rm-system"],
  ["bare CR statement", "Get-Date\rRemove-Item -Recurse ~", "floor-rm-system"],
  ["bare CR comment", "Get-Date # comment\rRemove-Item -Recurse ~", "floor-rm-system"],
  ["NEL target", "Remove-Item\u0085-Recurse\u0085~", "floor-rm-system"],
  ["lone dot", ". Remove-Item -Recurse ~", "floor-rm-system"],
  ["unknown delete target", `.'Remove-Item' -Recurse $fixture`, "danger-delete-unknown-target"],
  ["built-in deny", ".'gh' auth token", "floor-builtin-deny"],
  ["computed string-run", ' ."iex" $fixture', "danger-delete-unknown-target"],
  ["nested substitution", "Write-Output $(Write-Output ‘c)’ ; & ‘Remove-Item’ -Recurse ~)", "floor-rm-system"],
  ["nested doubled quote before comment character", `pwsh -c 'Write-Output ''#''; Remove-Item -Recurse ~'`, "floor-rm-system"],
  ["nested PowerShell in PowerShell", "pwsh -c ‘Remove-Item -Recurse ~’", "floor-rm-system"],
  ["nested PowerShell in Bash", `pwsh -c ${shield('& “Remove-Item” -Recurse ~')}`, "floor-rm-system", "bash"],
] as const) test(`PowerShell consumer: ${label}`, () => assert.equal(verdict(command, tool), expected));

test("harmless PowerShell prose with typographic quotes is not a command", () => {
  assert.equal(verdict("Write-Output ‘an inert sample only’"), "run");
});

for (const [label, target, rule] of [
  ["Git metadata", ".git/HEAD", "child-write-outside"],
  ["secret path", `${fwd(home)}/.ssh/id_ed25519`, "floor-secret-path"],
  ["policy file", ".workflow/permissions.json", "floor-policy-file"],
]) {
  for (const [form, make, twin] of [
    ["typographic quotes", (p: string) => `Set-Content ‘${p}’ x`, (p: string) => `Set-Content '${p}' x`],
    ["NEL", (p: string) => `Set-Content\u0085${p} x`, (p: string) => `Set-Content ${p} x`],
    ["typographic dash on -Name:value", (p: string) => `Set-Content –Path:${p} x`, (p: string) => `Set-Content -Path:${p} x`],
    ["backtick before space", (p: string) => `Set-Content ${bt} ${p} x`, (p: string) => `Set-Content ${p} x`],
    ["backtick before CR", (p: string) => `Set-Content ${bt}\r${p} x`, (p: string) => `Set-Content ${bt}\n${p} x`],
    ["backtick before VT", (p: string) => `Set-Content ${bt}\v${p} x`, (p: string) => `Set-Content ${p} x`],
    ["backtick before FF", (p: string) => `Set-Content ${bt}\f${p} x`, (p: string) => `Set-Content ${p} x`],
  ] as const) test(`PowerShell path consumer: ${label} with ${form}`, () => {
    assert.equal(verdict(twin(target), "powershell", rig), rule, "plain twin");
    assert.equal(verdict(make(target), "powershell", rig), rule, "extended form");
  });
}

test("path pass adds words in order after the original pass, unwrapping backtick, prefix and dot before home", () => {
  const read = (line: string) => psWords(line, "/w", "/h", "linux", () => null);
  assert.deepEqual(read(`aa ${bt} –Path:.‘~/bb’`), ["/w/aa", "/w/ –Path:.‘~/bb’", "/w/.~/bb"]); // dot before a typographic quote is not a call
  assert.deepEqual(read(`aa ${bt} –Path:.'~/bb'`), ["/w/aa", "/w/ –Path:.~/bb", "/w", "/h/bb"]);
});

test("additional PowerShell path words also reach the physical write candidates", () => {
  const deep = path.join(handoff, "deep");
  fs.mkdirSync(deep);
  fs.symlinkSync(deep, path.join(cwd, "hand link"), process.platform === "win32" ? "junction" : "dir");
  const want = { text: path.join(cwd, "ruling.md"), path: path.join(handoff, "ruling.md") };
  for (const command of ["Set-Content -Path 'hand link/../ruling.md' x", "Set-Content -Path ‘hand link/../ruling.md’ x"]) {
    const physical: PhysicalPsWord[] = [];
    psWords(command, cwd, home, process.platform, undefined, physical);
    assert.ok(physical.some((word) => word.text === want.text && word.path === want.path));
  }
});

const refusal = (command: string) => selfRulingRefusal("powershell", { command }, cwd, [handoff, spaced]);
for (const [label, make, plain, dir] of [
  ["single quote class", (p: string) => `Set-Content ‘${p}’ x`, (p: string) => `Set-Content '${p}' x`, handoff],
  ["double quote class", (p: string) => `Set-Content “${p}” x`, (p: string) => `Set-Content "${p}" x`, handoff],
  ["mixed pair with a space in the path", (p: string) => `Set-Content “${p}„ x`, (p: string) => `Set-Content "${p}" x`, spaced],
  ["NEL", (p: string) => `Set-Content\u0085${p}\u0085x`, (p: string) => `Set-Content ${p} x`, handoff],
  ["NBSP", (p: string) => `Set-Content\u00a0${p}\u00a0x`, (p: string) => `Set-Content ${p} x`, handoff],
] as const) for (const nested of [false, true]) test(`own ruling: ${label}, ${nested ? "nested" : "direct"}, and plain twin`, () => {
  const p = `${fwd(dir)}/ruling.md`;
  const wrap = (s: string) => nested ? `pwsh -c ${shield(s)}` : s;
  assert.equal(refusal(wrap(plain(p))), SELF_RULING_REASON, "plain twin");
  assert.equal(refusal(wrap(make(p))), SELF_RULING_REASON, "extended form");
});

test("adapter tool_call blocks a nested PowerShell own-ruling target before dispatch", async (t) => {
  const adapter = await r11Rig(t);
  const p = `${fwd(adapter.handoff("ruling", "child"))}/ruling.md`;
  for (const literal of [`"${p}"`, `“${p}”`]) {
    const answer = await adapter.call("powershell", { command: `pwsh -c ${shield(`Set-Content ${literal} x`)}` });
    assert.ok(answer?.block, "tool call was not blocked");
    assert.ok(answer.reason?.includes(SELF_RULING_REASON), "the own-ruling check must decide this call");
  }
});

test("own ruling prose without a child directory stays free", () => {
  assert.equal(refusal('Write-Output “ruling.md is only a name”'), undefined);
});

const bashArg = (s: string) => `'${s.replaceAll("'", "'\"'\"'")}'`;
const shellLine = (script: string) => `pwsh -NoProfile -Command ${bashArg(script)}`;
const skip = (script: string) => psSkipOnlyOk(parseShell(shellLine(script), { cwd, platform: process.platform })[0], () => false);
for (const [label, extended, plain, plainSkip] of [
  ["single quotes", "Get-ChildItem ‘sub’", "Get-ChildItem 'sub'", false],
  ["double quotes", "Get-ChildItem “sub”", 'Get-ChildItem "sub"', false],
  ["NEL", "Get-ChildItem \u0085sub", "Get-ChildItem sub", true],
  ["NBSP", "Get-ChildItem\u00a0sub", "Get-ChildItem sub", true],
  ["typographic dash", "Get-ChildItem –File", "Get-ChildItem -File", true],
  ["recursive form", "Get-ChildItem —Recurse", "Get-ChildItem -Recurse", false],
] as const) test(`skip-only: ${label} does not skip and plain twin is unchanged`, () => {
  assert.equal(skip(plain), plainSkip);
  assert.equal(skip(extended), false);
  assert.notEqual(verdict(shellLine(extended), "bash", rig), "default-skip");
});

test("skip-only: umlaut paths still skip; a non-ASCII class uses the normal judge route", () => {
  assert.equal(skip("Get-ChildItem übung"), true);
  const ans = evaluate(shellLine("Get-ChildItem ‘sub’"), "bash", rig);
  assert.equal(ans.result, undefined);
  assert.ok(ans.danger, "a foreign script not on the skip list reaches the judge");
});

test("known skip-only gap: the Bash secret-path floor misses a typographic path but PowerShell does not", () => {
  const secretDir = `${fwd(home)}/.ssh`;
  const typographic = `‘${secretDir}’`;
  const bashCall = (p: string) => `pwsh -NoProfile -Command Get-ChildItem ${bashArg(p)}`;
  assert.equal(verdict(bashCall(secretDir), "bash", rig), "floor-secret-path");
  const ans = evaluate(bashCall(typographic), "bash", rig);
  assert.equal(ans.result, undefined);
  assert.ok(ans.danger, "the incomplete Bash floor must not skip the judge");
  assert.equal(verdict(`Get-ChildItem ${typographic}`, "powershell", rig), "floor-secret-path");
});
