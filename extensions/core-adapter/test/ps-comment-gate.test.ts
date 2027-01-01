import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import { gateEvaluate, type GateDeps, type GateOutcome } from "../gate.ts";
import { iexTexts } from "../floors.ts";
import type { GateRoots } from "../pathrules.ts";
import type { ProtectedEntry } from "../permconfig.ts";
import { parseShell, psUnitTexts } from "../psunits.ts";
import { SELF_RULING_REASON, selfRulingRefusal } from "../ruling.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

// All command lines are inert test data for the gate or its readers. The targets are sandbox paths.
const base = realpathSync.native(mkTestTmp("pf-ps-comments-"));
const cwd = path.join(base, "work");
const home = path.join(base, "home");
const agentDir = path.join(home, ".pi", "agent");
const install = path.join(base, "install");
const handoff = path.join(base, "handoff");
for (const dir of [path.join(cwd, ".git"), agentDir, install, handoff]) mkdirSync(dir, { recursive: true });
after(() => rmTestTmp(base));

const fwd = (p: string) => p.replaceAll("\\", "/");
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
const file = (dir: string, name: string) => fwd(path.join(dir, name));
const readInstall = `Get-Content "${file(install, "fixture.txt")}"`;
const judge = "danger-delete-unknown-target";
const rootsOf = (child: boolean): GateRoots => ({
  worktree: cwd, home, agentDir, install: [install], scratch: [], tmp: [], owned: [], roundFlow: [], handoffs: [], child,
  builder: child, role: child ? "builder" : "foreman", tmpAccess: false,
});
const depsOf = (child = false, entries?: ProtectedEntry[]): GateDeps => ({
  env: () => ({ cwd, home, agentDir, platform: process.platform, writeRoots: [cwd], child, builder: child, resolver: () => null }),
  roots: () => rootsOf(child), protected: entries, unclassified: "judge",
});
const evaluate = (command: string, deps = depsOf()) => gateEvaluate("powershell", { command }, cwd, deps);
const tag = ({ result, danger }: GateOutcome) => !result ? danger?.name : `${"block" in result ? "block" : "ask" in result ? "ask" : "allow"}:${result.rule}`;

for (const eol of ["\n", "\r", "\r\n"]) {
  const prefix = `aa # it's${eol}`;
  test(`PowerShell line comment before a plain command (${JSON.stringify(eol)})`, () => {
    assert.ok(psUnitTexts(`${prefix}bb cc`).includes("bb cc"));
  });
  test(`PowerShell line comment before a quoted substitution (${JSON.stringify(eol)})`, () => {
    assert.ok(psUnitTexts(`${prefix}"$(bb cc)"`).includes("bb cc"));
  });
  test(`PowerShell unquoted substitution skips a line comment with a parenthesis (${JSON.stringify(eol)})`, () => {
    assert.ok(psUnitTexts(`$(aa # )'${eol}"$(bb cc)")`).includes("bb cc"));
  });
}

for (const [name, line] of [
  ["block comment", `$(aa <# )' #>; "$(bb cc)")`],
  ["preceding line comment", `aa # '\n$(bb <# ) #>; "$(bb cc)")`],
  ["preceding block comment", `aa <# ' #>\n$(bb <# ) #>; "$(bb cc)")`],
]) test(`PowerShell unquoted substitution skips a block comment with a parenthesis (${name})`, () => {
  assert.ok(psUnitTexts(line).includes("bb cc"));
});

for (const child of [false, true]) for (const key of ["command", "cmd"]) {
  test(`PowerShell unquoted substitution reaches the recursive home deletion floor (${child ? "child" : "main"}, ${key})`, () => {
    const line = `$(aa <# )' #>; "$(Remove-Item -Recurse ~)")`;
    assert.equal(tag(gateEvaluate("powershell", { [key]: line }, cwd, depsOf(child))), "block:floor-rm-system");
  });
}

for (const [label, target, ownerRule, childRule] of [
  ["Git config", ".git/config", "block:floor-secret-path", "block:floor-secret-path"],
  ["agent settings", file(agentDir, "settings.json"), "ask:selfmod-agent-settings", "block:selfmod-agent-settings"],
  ["install root", file(install, "fixture.txt"), "ask:install-root-write", "block:install-root-write"],
]) for (const child of [false, true]) for (const [kind, prefix] of [["line", "Get-Date # '\n"], ["block", "<# it's #> "]]) {
  test(`PowerShell words after a ${kind} comment reach ${label} checks (${child ? "child" : "main"})`, () => {
    const line = `Set-Content "${target}" fixture`;
    const deps = depsOf(child);
    const expected = child ? childRule : ownerRule;
    assert.equal(tag(evaluate(line, deps)), expected, "without a comment");
    assert.equal(tag(evaluate(prefix + line, deps)), expected);
  });
}

for (const [name, line] of [["command", "<# it's #> bb cc"], ["substitution", `<# it's #> "$(bb cc)"`]]) {
  test(`PowerShell block comment before a ${name}`, () => assert.ok(psUnitTexts(line).includes("bb cc")));
}

test("PowerShell comment reading stops at an unclosed block comment", () => {
  assert.deepEqual(parseShell("aa <# bb\ncc", "powershell", true, "spaced").pipelines.flat(), [["aa"]]);
});

for (const [name, line] of [
  ["opening", `if (1) {# '\n${readInstall} }`],
  ["closing", `if (1) { Get-Date }# '\n${readInstall}`],
]) test(`PowerShell comment right after the ${name} brace does not hide a sandbox path`, () => {
  assert.equal(tag(evaluate(line, depsOf(true))), "block:install-root-write");
});

for (const spelling of ["'a'", '"a"', "‘a’", "“a”"]) test(`PowerShell comment right after closing quote ${spelling}`, () => {
  assert.ok(psUnitTexts(`& ${spelling}# '\nbb cc`).includes("bb cc"));
});

for (const [op, line, expected] of [
  ["=", "$x =# '\nbb cc", "bb cc"],
  [",", "$x = 1,# '\n2", "2"],
  ["]", "$x = $y[0]# '\nbb cc", "bb cc"],
  ["+", "$x = 1 +# '\n2", "2"],
]) test(`PowerShell candidate comment right after ${op}`, () => {
  assert.ok(psUnitTexts(line).includes(expected));
});

test("PowerShell quoted, embedded and escaped hashes do not start a spaced comment", () => {
  const line = "aa '# b' b#c `# d";
  assert.deepEqual(parseShell(line, "powershell", true, "spaced").pipelines.flat(), [["aa", "# b", "b#c", "#", "d"]]);
});

test("PowerShell argument-mode twins keep the argument reading", () => {
  for (const arg of ["b=#c", "b]#c", "b+#c"]) {
    const line = `aa ${arg} dd`;
    assert.ok(psUnitTexts(line).includes(line), arg);
    assert.deepEqual(evaluate(line), evaluate("aa b dd"), arg);
  }
});

test("PowerShell comment-reading budget exhaustion goes to the judge rather than crashing", () => {
  const line = `<# ' #>\n${"$(".repeat(10)}Write-Output ${"x".repeat(12_000)}${")".repeat(10)}`;
  const answer = evaluate(line);
  assert.equal(answer.result, undefined);
  assert.equal(answer.danger?.name, judge);
  assert.match(answer.danger.reason, /too many nested texts behind a comment/);
});

test("PowerShell comment readings never vouch for a fixed text", () => {
  for (const line of [
    `iex 'echo hi' | echo # '\n"$(iex 'echo hi')"`,
    `iex 'echo hi'; echo # '\n"$(iex 'echo hi')"`,
    `iex 'echo hi' <# ' #>\n"$(iex 'echo hi')"`,
  ]) {
    const answer = evaluate(line);
    assert.equal(answer.result, undefined);
    assert.ok(answer.dangers?.includes(judge));
  }
});

test("PowerShell texts behind a comment cannot take the exact reading's places", () => {
  const wrap = (s: string) => `iex ${quote(s)}`;
  for (const [depth, inner] of [[2, wrap(readInstall)], [3, wrap(wrap(readInstall))]] as const) {
    const head = `$fixture=iex\u0085${quote(inner)}`;
    assert.deepEqual(iexTexts(head).legacy, new Set());
    assert.ok(iexTexts(head).added.has(inner));
    for (const count of [254, 255, 256, 300, 600]) {
      const fillers = Array.from({ length: count }, (_, i) => `iex "Write-Output fixture-${i}"`);
      const line = [head, "<# ' #>", ...fillers].join("; ");
      assert.equal(tag(evaluate(line, depsOf(true))), "block:install-root-write", `depth ${depth}, ${count} texts`);
    }
  }
});

test("PowerShell comment path words cannot displace an opaque protected ask, with command or cmd", () => {
  const deps = depsOf(false, [{ id: "ps", kind: "command", glob: "powershell", source: "user" }]);
  const expected = evaluate("Get-Date", deps);
  const result = expected.result;
  assert.ok(result && "ask" in result && result.rule === "protected:ps" && result.match?.opaque);
  for (const target of [file(install, "fixture.txt"), file(agentDir, "settings.json"), ".pi/settings.json"]) {
    const line = `Get-Date # '\nSet-Content "${target}" fixture`;
    const command = evaluate(line, deps);
    assert.deepEqual(command, expected, target);
    assert.deepEqual(gateEvaluate("powershell", { cmd: line }, cwd, deps), command, target);
  }
});

test("PowerShell own-ruling refusal finds a sandbox ruling path after a block comment", () => {
  const refuse = (command: string) => selfRulingRefusal("powershell", { command }, cwd, [handoff]);
  const prefix = "Get-Date <# note #>; Set-Content ";
  assert.equal(refuse(`${prefix}${quote(file(handoff, "note.txt"))} fixture`), undefined);
  assert.equal(refuse(`${prefix}${quote(file(handoff, "ruling.md"))} fixture`), SELF_RULING_REASON);
});
