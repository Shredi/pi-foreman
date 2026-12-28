import { test } from "node:test";
import assert from "node:assert/strict";
import { gateEvaluate } from "../gate.ts";
import { psUnitTexts, WORD_SPANS, type PsSource } from "../psunits.ts";

const cwd = "/work";
const JUDGE = "danger-delete-unknown-target";
const RUN = "run";
function verdict(command: string, child: boolean, tool = "powershell"): string {
  const answer = gateEvaluate(tool, { command }, cwd, {
    env: () => ({ cwd, home: "/home/test", platform: "linux", writeRoots: [cwd], child, builder: child, resolver: () => null }),
    unclassified: "judge",
  });
  return answer.result?.rule ?? answer.danger?.name ?? RUN;
}

// Only the gate evaluates these strings. The computed values are unbound and the fixed bodies are inert.
const COMPUTED = "$psText";
const LITERAL = "'Get-Date'";
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
const routes: [label: string, computed: string, literal: string, literalVerdict: string, tool?: string][] = [
  ["space", `iex ${COMPUTED}`, `iex ${LITERAL}`, RUN],
  ["command space", `iex -Command ${COMPUTED}`, `iex -Command ${LITERAL}`, RUN],
  ["command colon", `iex -Command:${COMPUTED}`, `iex -Command:${LITERAL}`, RUN],
  ["command prefix", `iex -c:${COMPUTED}`, `iex -CoM: ${LITERAL}`, RUN],
  ["leading option", `iex -Verbose ${COMPUTED}`, `iex -Verbose ${LITERAL}`, JUDGE],
  ["trailing option", `iex ${COMPUTED} -Verbose`, `iex ${LITERAL} -Verbose`, JUDGE],
  ["option with separate value", `iex -Verbose $true ${COMPUTED}`, `iex -Verbose $true ${LITERAL}`, JUDGE],
  ["double dash", `iex -- ${COMPUTED}`, `iex -- ${LITERAL}`, JUDGE],
  ["stop parsing", `iex --% ${COMPUTED}`, `iex --% ${LITERAL}`, JUDGE],
  ["extra positional text", `iex 1 ${COMPUTED}`, `iex 1 ${LITERAL}`, JUDGE],
  ["pipe", `${COMPUTED} | iex`, `${LITERAL} | iex`, JUDGE],
  ["brackets", `Get-Date; iex(${COMPUTED})`, `Get-Date; iex(${LITERAL})`, JUDGE],
  ["brackets behind an option", `iex -Verbose (${COMPUTED})`, `iex -Verbose (${LITERAL})`, JUDGE],
  ["call operator", `& 'iex' -Verbose ${COMPUTED}`, `& 'iex' -Verbose ${LITERAL}`, JUDGE],
  ["dot operator", `. iex -Verbose ${COMPUTED}`, `. iex -Verbose ${LITERAL}`, JUDGE],
  ["dot with quoted name", `. 'iex' -Verbose ${COMPUTED}`, `. 'iex' -Verbose ${LITERAL}`, JUDGE],
  ["assignment with spaces", `$result = iex ${COMPUTED}`, `$result = iex ${LITERAL}`, RUN],
  ["assignment without spaces", `$result=iex ${COMPUTED}`, `$result=iex ${LITERAL}`, RUN],
  ["return", `return iex ${COMPUTED}`, `return iex ${LITERAL}`, RUN],
  ["block", `{ iex -Verbose ${COMPUTED} }`, `{ iex -Verbose ${LITERAL} }`, JUDGE],
  ["substitution", `$(iex -Verbose ${COMPUTED})`, `$(iex -Verbose ${LITERAL})`, JUDGE],
  ["long name", `Invoke-Expression -Verbose ${COMPUTED}`, `Invoke-Expression -Verbose ${LITERAL}`, JUDGE],
  ["upper case", `IEX -Verbose ${COMPUTED}`, `IEX -Verbose ${LITERAL}`, JUDGE],
  ["module qualified", `Microsoft.PowerShell.Utility\\Invoke-Expression -Verbose ${COMPUTED}`, `Microsoft.PowerShell.Utility\\Invoke-Expression -Verbose ${LITERAL}`, JUDGE],
  ["powershell child script", `pwsh -c 'iex -Verbose ${COMPUTED}'`, `pwsh -c "iex -Verbose ${LITERAL}"`, JUDGE],
  ["bash child script", `pwsh -c 'iex -Verbose ${COMPUTED}'`, `pwsh -c "iex -Verbose ${LITERAL}"`, JUDGE, "bash"],
  ["en dash", `iex –Verbose ${COMPUTED}`, `iex –Verbose ${LITERAL}`, JUDGE],
  ["quoted multiline", `iex 'Get-Date\niex -Verbose ${COMPUTED}'`, "iex 'Get-Date\nGet-Random'", RUN],
  ["double-quoted multiline", `iex "Get-Date\niex -Verbose ${COMPUTED}"`, 'iex "Get-Date\nGet-Random"', RUN],
  ["multiline after a comment", `iex 'Get-Date # comment\nreturn iex ${COMPUTED}'`, "iex 'Get-Date # comment\nGet-Random'", RUN],
  ["nested later position", `iex ${quote(`return iex ${COMPUTED}`)}`, `iex "return iex ${LITERAL}"`, RUN],
  ["neighboring quoted call", `iex -Verbose ${COMPUTED}; iex ${LITERAL}`, `iex ${LITERAL}; iex ${LITERAL}`, JUDGE],
  ["option value followed by bracket", `return iex -Verbose $true (${COMPUTED})`, `return iex -Verbose $true (${LITERAL})`, JUDGE],
  ["assigned option value followed by bracket", `$result=iex -Verbose $true (${COMPUTED})`, `$result=iex -Verbose $true (${LITERAL})`, JUDGE],
  ["dot option value followed by bracket", `. iex -Verbose $true (${COMPUTED})`, `. iex -Verbose $true (${LITERAL})`, JUDGE],
  ["quoted option value followed by bracket", `iex -Verbose ${LITERAL} (${COMPUTED})`, `iex -Verbose ${LITERAL} (${LITERAL})`, JUDGE],
  ["quoted option value behind a pipe", `${COMPUTED} | iex -Verbose ${LITERAL}`, `${LITERAL} | iex -Verbose ${LITERAL}`, JUDGE],
  ["pipe into dot", `${COMPUTED} | . iex`, `${LITERAL} | . iex`, JUDGE],
  ["long alias option", `iex --name=${COMPUTED}`, "iex --name='Get-Date'", JUDGE],
  ["long cmdlet option", `Invoke-Expression --name=${COMPUTED}`, 'Invoke-Expression --name=example', JUDGE],
  ["multiline beside option value", `return iex -Verbose $true 'Get-Date\nreturn iex ${COMPUTED}'`, "return iex -Verbose $true 'Get-Date\nGet-Random'", JUDGE],
  ["multiline beside a second text", `iex ${LITERAL} 'Get-Date\nreturn iex ${COMPUTED}'`, `iex ${LITERAL} 'Get-Date\nGet-Random'`, JUDGE],
  ["redirect before text", `iex > report.txt ${COMPUTED}`, `iex > report.txt ${LITERAL}`, JUDGE],
  ["redirect after text", `iex ${COMPUTED} > report.txt`, `iex ${LITERAL} > report.txt`, JUDGE],
];

for (const [position, prefix, later] of [
  ['option', '', false], ['pipe', 'Get-Date | ', false], ['dot', '. ', false],
  ['assignment with spaces', '$result = ', true], ['assignment without spaces', '$result=', true], ['return', 'return ', true],
] as const) {
  for (const [spelling, name] of [['escaped name', 'i`ex'], ['partly quoted name', `i'ex'`]]) {
    routes.push([`${position}: ${spelling}`, `${prefix}${name} -Verbose ${COMPUTED}`, `${prefix}${name} -Verbose ${LITERAL}`, later ? RUN : JUDGE]);
  }
  for (const [spelling, text] of [
    ['escaped space', 'Write-Output` ok'], ['escaped semicolon', 'Get-Date`;Get-Random'],
    ['escaped newline', 'Get-`\nDate'], ['typographic text quote', '‘Get-Date’'],
  ]) routes.push([`${position}: ${spelling}`, `${prefix}iex -Verbose ${text}`, `${prefix}iex -Verbose ${LITERAL}`, later ? RUN : JUDGE]);
  routes.push([`${position}: escaped command option`, `${prefix}iex -Com\`mand ${COMPUTED}`, `${prefix}iex -Com\`mand ${LITERAL}`, JUDGE]);
}

for (const [label, computed, literal, expected, tool] of routes) {
  test(`${label}: unreadable text goes to the judge`, () => {
    for (const child of [false, true]) assert.equal(verdict(computed, child, tool), JUDGE, child ? "builder" : "foreman");
  });
  test(`${label}: fixed text follows the literal rule`, () => {
    for (const child of [false, true]) assert.equal(verdict(literal, child, tool), expected, child ? "builder" : "foreman");
  });
}

for (const [label, command] of [
  ["single quote", "iex 'Get-Date'"], ["double quote", 'iex "Get-Date"'],
  ["command space", "iex -Command 'Get-Date'"], ["command colon", "iex -Command:'Get-Date'"],
  ["command colon space", "iex -Command: 'Get-Date'"], ["surrounding spaces", "  iex 'Get-Date'  "],
  ["surrounding newlines", "\n iex 'Get-Date' \n"], ["several harmless lines", "iex 'Get-Date\nGet-Random'"],
  ["Elixir short options", "iex -S mix"], ["Elixir eval option", "iex -e '1 + 1'"], ["Elixir require option", "iex -r helper.exs"],
  ["Elixir long option", "iex --name example"], ["help", "Get-Help iex -Full"], ["command lookup", "Get-Command iex"],
  ["bare search word", "Select-String iex"], ["assignment of quoted name", "$result = 'iex'"],
  ["joined assignment of quoted name", "$result='iex'"], ["quoted string with an equals sign", "Write-Output 'name=iex' '$psText'"],
]) test(`free twin: ${label}`, () => {
  for (const child of [false, true]) assert.equal(verdict(command, child), RUN, child ? "builder" : "foreman");
});

// These PowerShell fixtures go only to gateEvaluate; they are never executed.
const HOME_DELETE = "Remove-Item -Recurse ~";
const UNKNOWN_DELETE = "Remove-Item -Recurse $target";
const DENY = "floor-rm-system";
const homeDelete = quote(HOME_DELETE);
const multilineDelete = `Get-Date\n${HOME_DELETE}`;
const quotedMultilineDelete = quote(multilineDelete);
const unknownDelete = quote(UNKNOWN_DELETE);
for (const [label, command, expected] of [
  ["single-quoted multiline", `iex ${quotedMultilineDelete}`, DENY],
  ["double-quoted multiline", `iex "${multilineDelete}"`, DENY],
  ["multiline after a comment", `iex ${quote(`Get-Date # comment\n${HOME_DELETE}`)}`, DENY],
  ["multiline behind an option with a value", `iex -EA Stop ${quotedMultilineDelete}`, DENY],
  ["multiline joined to -Command", `iex -Command:${quotedMultilineDelete}`, DENY],
  ["multiline in the second text", `iex ${LITERAL} ${quotedMultilineDelete}`, DENY],
  ["nested multiline", `iex ${quote(`iex ${quotedMultilineDelete}`)}`, DENY],
  ["spaced assignment", `$result = iex ${homeDelete}`, DENY],
  ["joined assignment", `$result=iex ${homeDelete}`, DENY],
  ["return", `return iex ${homeDelete}`, DENY],
  ["dot with bare name", `. iex ${homeDelete}`, DENY],
  ["dot with quoted name", `. 'iex' ${homeDelete}`, DENY],
  ["escaped name with -Verbose", `i\`ex -Verbose ${homeDelete}`, DENY],
  ["unknown target on the second line", `iex ${quote(`Get-Date\n${UNKNOWN_DELETE}`)}`, JUDGE],
  ["unknown target behind assignment", `$result = iex ${unknownDelete}`, JUDGE],
  ["unknown target behind return", `return iex ${unknownDelete}`, JUDGE],
] as const) test(`fixed delete text: ${label}`, () => {
  for (const child of [false, true]) assert.equal(verdict(command, child), expected, child ? "builder" : "foreman");
});

test("PowerShell sources preserve the text indexed by the original word spans", () => {
  const command = `Write-Output $(Get-Random); pwsh -c ${quote("Get-Date\nGet-Random")}`;
  const sources: PsSource[] = [];
  assert.deepEqual(psUnitTexts(command, undefined, sources), psUnitTexts(command));
  assert.deepEqual(sources.map(({ src }) => src), [command, "Get-Random", "Get-Date\nGet-Random"]);
  for (const { src, parsed } of sources) for (const pipe of parsed.pipelines) for (const words of pipe) {
    assert.equal(WORD_SPANS.get(words)?.length, words.length);
    assert.equal(src.slice(...WORD_SPANS.get(words)![0]), words[0]);
  }
});

test("remote texts only check command positions, not search words", () => {
  for (const child of [false, true]) {
    assert.equal(verdict("ssh fixture.test 'Write-Output iex $psText'", child, "bash"), RUN);
    assert.equal(verdict("ssh fixture.test 'Get-Date; iex -Verbose $psText'", child, "bash"), "danger-remote-command");
  }
});

for (const [label, command] of [
  ["quoted name", "'iex' 'Get-Date'"], ["space in literal body", "iex ' Get-Date '"],
  ["quoted long option", `iex --'name'`], ["escaped long option", 'iex --na`me'],
  ["nested standalone literal", `iex ${quote(`iex ${LITERAL}`)}`],
  ["unterminated literal", "iex 'Get-Date"],
]) test(`${label} still needs a judge`, () => {
  for (const child of [false, true]) assert.equal(verdict(command, child), JUDGE, child ? "builder" : "foreman");
});
