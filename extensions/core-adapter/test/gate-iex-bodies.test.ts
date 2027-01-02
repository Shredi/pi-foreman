import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { gateEvaluate, type GateDeps, type GateOutcome } from "../gate.ts";
import { iexTexts } from "../floors.ts";
import type { GateRoots } from "../pathrules.ts";
import type { ProtectedEntry } from "../permconfig.ts";
import { MAX_DEPTH } from "../psunits.ts";

// Command fixtures go to the permission gate only. No shell is started.
// Keep the floor and judge texts on Linux semantics; selfmod and output binding need native roots.
const posix = { cwd: "/work", home: "/fixture-home", platform: "linux" };
const native = { cwd: path.resolve(posix.cwd), home: path.resolve(posix.home), platform: process.platform };
const install = path.resolve("/install");
const judge = "danger-delete-unknown-target";
const deny = "floor-builtin-deny";
const token = "gh auth token";
const harmless = "Get-Date";
const selfmod = "Set-Content .pi/settings.json x";
const remote = "docker exec fixture rm -rf /data";
const unknownWrite = "truncate -s 0 $LOG";
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
const wrap = (s: string) => `iex ${quote(s)}`;
const nest = (text: string, depth: number) => {
  for (let i = 0; i < depth; i++) text = wrap(text);
  return text;
};
function depsOf(child = false, overrides: Partial<GateRoots> = {}, entries?: ProtectedEntry[], { cwd, home, platform } = posix): GateDeps & { cwd: string } {
  const agentDir = (platform === "win32" ? path.win32 : path.posix).join(home, ".pi", "agent");
  return {
    cwd,
    env: () => ({ cwd, home, agentDir, platform, writeRoots: [cwd], child, builder: child, resolver: () => null }),
    roots: () => ({ worktree: cwd, home, agentDir, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child, builder: child, role: child ? "builder" : "foreman", tmpAccess: false, ...overrides }),
    unclassified: "judge",
    protected: entries,
  };
}
const answer = (command: string, deps = depsOf(), tool = "powershell") => gateEvaluate(tool, { command }, deps.cwd, deps);
const rule = ({ result, danger }: GateOutcome) => result?.rule ?? danger?.name;
function block(outcome: GateOutcome, expected: string, hint?: string) {
  assert.ok(outcome.result && "block" in outcome.result, hint ?? rule(outcome));
  assert.equal(outcome.result.rule, expected, hint);
}

const loneForms = (body: string) => [
  wrap(body), `iex "${body}"`, `iex -Command ${quote(body)}`, `iex -Command "${body}"`,
  `Invoke-Expression ${quote(body)}`, `Invoke-Expression -Command "${body}"`, `$result = ${wrap(body)}`,
];
for (const [body, expected] of [
  [token, deny], ["security find-generic-password -s fixture -w", deny], ["sudo ls", "floor-privilege"], ["shutdown -h now", "floor-shutdown"],
  ["shred /opt/fixture", "floor-delete-outside"], ["find /opt/fixture -delete", "floor-delete-outside"],
  ["chmod -R 777 /", "floor-chmod-system"], ["Set-Content .git/config x", "floor-secret-path"],
  ["Remove-Item -Recurse ~", "floor-rm-system"], ["Format-Volume -DriveLetter D", "floor-disk"],
  ["Get-Content ~/.npmrc", "floor-secret-path"], ["Set-Content .workflow/permissions.json x", "floor-policy-file"],
]) test(`fixed text meets the bare floor: ${expected} (${body})`, () => {
  for (const child of [false, true]) {
    const deps = depsOf(child);
    block(answer(body, deps), expected, body);
    for (const cmd of loneForms(body)) block(answer(cmd, deps), expected, cmd);
  }
});

test("judge-only fixed texts contribute the bare danger", () => {
  for (const child of [false, true]) for (const [body, label] of [[remote, "danger-remote-command"], [unknownWrite, "danger-unknown-write-target"]]) {
    const deps = depsOf(child);
    assert.equal(rule(answer(body, deps)), label);
    for (const cmd of [wrap(body), `$result=${wrap(body)}`]) {
      const out = answer(cmd, deps);
      assert.equal(out.result, undefined);
      assert.ok(out.dangers?.includes(label), cmd);
    }
  }
});

test("child git and self-modification words are checked inside the fixed text", () => {
  const deps = depsOf(true, {}, undefined, native);
  const git = "Set-Content .git/description x";
  for (const body of [git, selfmod]) {
    const bare = answer(body, deps);
    assert.ok(bare.result && "block" in bare.result, body);
    block(answer(wrap(body), deps), bare.result.rule, body);
  }
});

test("non-lone fixed texts, including separators in the text, still meet the bare floor", () => {
  const line = wrap(token);
  for (const child of [false, true]) for (const cmd of [
    `${harmless}; ${line}`, `iex -Verbose ${quote(token)}`, `& 'iex' ${quote(token)}`,
    wrap(line), `iex -Command:${quote(token)}`, `$(iex ${quote(token)})`,
    ...["; ", " | ", "\n"].map((sep) => wrap(`${harmless}${sep}${token}`)),
  ]) block(answer(cmd, depsOf(child)), deny, cmd);
});

test("fixed text agrees with braced environment home and long-dash parameters", () => {
  for (const child of [false, true]) for (const [body, expected] of [
    ["Remove-Item -Recurse ${env:USERPROFILE}", "floor-rm-system"], ["gh auth status ––show-token", deny],
  ]) {
    const deps = depsOf(child);
    block(answer(body, deps), expected);
    block(answer(wrap(body), deps), expected);
  }
});

test("deduplicated fixed-text walk evaluates every level through MAX_DEPTH", () => {
  for (let depth = 1; depth <= MAX_DEPTH; depth++) block(answer(nest(token, depth)), deny, `level ${depth}`);
  const over = answer(nest(token, MAX_DEPTH + 1));
  assert.equal(over.result, undefined);
  assert.ok(over.dangers?.includes(judge));
  const deep = nest(token, MAX_DEPTH + 1);
  for (const lines of [[deep, wrap(token)], [wrap(token), deep]]) block(answer(lines.join("; ")), deny);
});

test("fixed-text passes count distinct texts and hold the remainder for the judge", () => {
  const calls = Array.from({ length: 512 }, (_, i) => wrap(`Write-Output fixture-${i}`));
  const within = [...calls.slice(1, 256), calls[1], wrap(token)]; // a repeat costs no slot
  block(answer(within.join("; ")), deny);
  // No exact reading here, so the third pass takes up what the first one cut, with 256 places of its own.
  block(answer([...calls.slice(0, 256), wrap(token)].join("; ")), deny);
  block(answer([...calls.slice(1), wrap(token)].join("; ")), deny);
  const over = answer([...calls, wrap(token)].join("; "));
  assert.equal(over.result, undefined);
  assert.ok(over.dangers?.includes(judge));
});

const exactWrap = (body: string) => `$fixture=iex\u0085${quote(body)}`;
const fixedFixtures = (count: number, run = (body: string) => `$fixture=iex ${quote(body)}`) =>
  Array.from({ length: count }, (_, i) => run(`Write-Output fixture-${i}`));
const installBody = "Get-Content $FOREMAN_OUT/report.txt";
const installDeps = () => depsOf(true, { out: path.join(install, "out"), install: [install] }, undefined, native);

for (const count of [254, 255, 256]) test(`exact-only text does not displace main's nested verdict at ${count} legacy texts`, () => {
  const legacy = [...fixedFixtures(count - 1), wrap(wrap(installBody))];
  const deps = installDeps();
  for (const added of [[], [exactWrap("Write-Output extra")]]) {
    const out = answer([...legacy, ...added].join("; "), deps);
    // At 256 phase one cuts the nested text at the limit. The doubled quotes make the exact reading hold the cut parent too,
    // so phase two reads it on its own budget and finds the block (a decoy line with the same text sets must block).
    block(out, "install-root-write", added.length ? "with exact text" : "legacy only");
  }
});

test("the exact-only count has its own limit even when the legacy phase has no decision", () => {
  const legacy = fixedFixtures(256);
  const exact = fixedFixtures(256, (body) => exactWrap(`${body}-exact`));
  for (const prefix of [[], legacy]) {
    const atLimit = answer([...prefix, ...exact, exact[0]].join("; "));
    assert.equal(atLimit.result, undefined);
    assert.equal(atLimit.danger, null);
    const over = answer([...prefix, ...exact, exactWrap("Write-Output extra")].join("; "));
    assert.equal(over.result, undefined);
    assert.equal(over.danger?.name, judge);
  }
});

test("an exact-only fixed text below the limit reaches the gate even after a full legacy phase", () => {
  const legacy = fixedFixtures(256);
  for (const body of [installBody, wrap(installBody), exactWrap(installBody)]) {
    const out = answer([...legacy, exactWrap(body)].join("; "), installDeps());
    block(out, "install-root-write", body);
  }
  const nestedInLegacy = [...legacy.slice(1), wrap(exactWrap(installBody))];
  block(answer(nestedInLegacy.join("; "), installDeps()), "install-root-write");
});

test("the exact phase keeps the original fixed-text depth bound", () => {
  const legacy = fixedFixtures(255);
  const calls = [...legacy, wrap(exactWrap(nest(installBody, MAX_DEPTH - 2)))];
  block(answer(calls.join("; "), installDeps()), "install-root-write");
  const over = answer([...legacy, wrap(exactWrap(nest(installBody, MAX_DEPTH - 1)))].join("; "), installDeps());
  assert.equal(over.result, undefined);
  assert.equal(over.danger?.name, judge);
});

// A legacy decoy reaches the shared text S too, but drops what is nested in S at a bound (or never reaches S).
// The exact reading reaches S on its own; the answer must stay as strict as for the line without the decoy.
const shadowFixtures = () => [
  { body: "Set-Content .workflow/permissions.json x", deps: depsOf(), name: "foreman floor" },
  { body: "Set-Content .workflow/permissions.json x", deps: depsOf(true), name: "child floor" },
  { body: installBody, deps: installDeps(), name: "child install root" },
];
function decoyKeepsBlock(prefix: string[], decoy: string, exact: string, deps: GateDeps & { cwd: string }, name: string) {
  const alone = answer([...prefix, exact].join("; "), deps).result;
  assert.ok(alone && "block" in alone, `${name}: the line without the decoy blocks`);
  for (const [order, pair] of [["decoy first", [decoy, exact]], ["exact first", [exact, decoy]]] as const) {
    block(answer([...prefix, ...pair].join("; "), deps), alone.rule, `${name}, ${order}`);
  }
}

test("iexTexts keeps a text both readings hold in both sets", () => {
  const shared = "Write-Output shared";
  for (const line of [[wrap(shared), exactWrap(shared)], [exactWrap(shared), wrap(shared)]]) {
    assert.deepEqual(iexTexts(line.join("; ")), { legacy: new Set([shared]), added: new Set([shared]), behind: new Set(), fixed: new Set([shared]) });
  }
});

test("review probes: a decoy at the depth bound, in the last slot or past the limit hides no exact text", () => {
  const deps = installDeps();
  const inner = wrap(installBody);
  block(answer([nest(inner, MAX_DEPTH), exactWrap(inner)].join("; "), deps), "install-root-write");
  block(answer([nest(wrap("Set-Content .workflow/permissions.json x"), MAX_DEPTH), exactWrap(wrap("Set-Content .workflow/permissions.json x"))].join("; ")), "floor-policy-file");
  block(answer([...fixedFixtures(254), wrap(wrap(inner)), exactWrap(inner)].join("; "), deps), "install-root-write");
  block(answer([...fixedFixtures(256), wrap(installBody), exactWrap(installBody)].join("; "), deps), "install-root-write");
});

for (let levels = 0; levels < MAX_DEPTH; levels++) test(`a legacy decoy at the depth bound hides no shallower exact text (${levels} nested levels)`, () => {
  for (const { body, deps, name } of shadowFixtures()) {
    const shared = nest(body, levels);
    // The decoy reads S at depth MAX_DEPTH + 1 - levels, so the body falls one level past the bound.
    const decoy = nest(shared, MAX_DEPTH + 1 - levels);
    for (let depth = 1; depth + levels <= MAX_DEPTH; depth++) decoyKeepsBlock([], decoy, nest(exactWrap(shared), depth - 1), deps, `${name}, exact depth ${depth}`);
  }
});

for (const slot of [255, 256]) test(`a legacy decoy in slot ${slot} whose nested texts fall past the limit hides no exact text`, () => {
  for (const { body, deps, name } of shadowFixtures()) {
    const shared = nest(body, 257 - slot);
    for (const [prefix, decoy] of [[fixedFixtures(slot - 1), wrap(shared)], [fixedFixtures(slot - 2), nest(shared, 2)]] as const) {
      decoyKeepsBlock(prefix, decoy, exactWrap(shared), deps, `${name}, decoy depth ${decoy === wrap(shared) ? 1 : 2}`);
    }
  }
});

for (const slot of [257, 258]) test(`a legacy text past the limit (slot ${slot}) hides no exact text`, () => {
  for (const { body, deps, name } of shadowFixtures()) for (const levels of [0, 1]) {
    const shared = nest(body, levels);
    decoyKeepsBlock(fixedFixtures(slot - 1), wrap(shared), exactWrap(shared), deps, `${name}, ${levels} nested levels`);
  }
});

test("a text whose own nested texts were all taken up is read again when a deeper one fell past the limit", () => {
  // S holds C in single quotes without doubling, so the exact reading of S does not find C again; C's nested text is cut.
  for (const child of [false, true]) for (const [body, expected] of [[token, deny], ["sudo ls", "floor-privilege"]]) {
    const shared = wrap(`iex "${body}"`);
    decoyKeepsBlock(fixedFixtures(254), wrap(shared), exactWrap(shared), depsOf(child), `${expected}, child ${child}`);
    // Alone the line blocks too: the doubled quotes of wrap(S) let the exact reading reach S, whose nested text phase one cut.
    block(answer([...fixedFixtures(254), wrap(shared)].join("; "), depsOf(child)), expected, `alone, ${expected}, child ${child}`);
  }
  for (const child of [false, true]) {
    const out = answer([...fixedFixtures(254), wrap(wrap(`iex "${harmless}"`))].join("; "), depsOf(child));
    assert.equal(out.result, undefined, `harmless, child ${child}`);
    assert.ok(out.dangers?.includes(judge), `harmless, child ${child}`);
  }
});

test("the third pass reads texts past the exact phase's own limit, and past its own the answer is a judge look", () => {
  const deps = installDeps();
  const legacy = (count: number) => fixedFixtures(count);
  const exact = (count: number) => fixedFixtures(count, (body) => exactWrap(`${body}-exact`));
  const decoy = nest(installBody, 2);
  // Phase two also reads what phase one cut at 256 (the last fixture, the decoy's wrap(body)), so the body becomes its 257th text.
  // In the third line both cut texts come before the body, so its last blocking count is one fixture lower.
  const tails = [
    [256, [decoy, exactWrap(installBody)], 254],
    [257, [exactWrap(installBody)], 254],
    [257, [decoy, exactWrap(installBody)], 253],
    [257, [exactWrap(installBody), decoy], 254],
  ] as const;
  for (const [count, tail, below] of tails) {
    const name = `${count} legacy, tail ${tail.length === 1 ? "exact" : tail[0] === decoy ? "decoy first" : "exact first"}`;
    for (let fixtures = below + 1; fixtures <= 255; fixtures++) {
      block(answer([...legacy(count), ...exact(fixtures), ...tail].join("; "), deps), "install-root-write", `${name}, ${fixtures} exact fixtures`);
    }
    // Enough exact texts to fill the third pass too: the judge looks.
    const over = answer([...legacy(count), ...exact(512), ...tail].join("; "), deps);
    assert.equal(over.result, undefined, `${name}, 512 exact fixtures`);
    assert.ok(over.dangers?.includes(judge), `${name}, 512 exact fixtures`);
    block(answer([...legacy(count), ...exact(below), ...tail].join("; "), deps), "install-root-write", `${name}, ${below} exact fixtures`);
  }
});

test("ordinary texts cut at phase one's limit share the exact phase's 256 slots with one exact-only text", () => {
  const deps = installDeps();
  // Cut ordinary texts and exact-only texts share phase two's 256 slots. The third pass can pick up what it cut.
  block(answer([...fixedFixtures(511), exactWrap(installBody)].join("; "), deps), "install-root-write", "511 fixtures, exact last");
  for (const count of [512, 513]) {
    block(answer([...fixedFixtures(count), exactWrap(installBody)].join("; "), deps), "install-root-write", `${count} fixtures, exact last`);
  }
  for (const count of [511, 512, 513]) {
    block(answer([exactWrap(installBody), ...fixedFixtures(count)].join("; "), deps), "install-root-write", `${count} fixtures, exact first`);
  }
  const over = answer([...fixedFixtures(768), exactWrap(installBody)].join("; "), deps);
  assert.equal(over.result, undefined);
  assert.ok(over.dangers?.includes(judge));
});

// A nested script or substitution only the exact reading finds (U+0085 or a typographic quote) beside an ordinary copy of the same nested text.
const nestedForms: Array<[string, (body: string) => string, (body: string) => string]> = [
  ["pwsh -c", (b) => `pwsh\u0085-c "${wrap(b)}"`, (b) => `pwsh -c "${wrap(b)}"`],
  ["powershell -c", (b) => `powershell\u0085-c "${wrap(b)}"`, (b) => `powershell -c "${wrap(b)}"`],
  ["cmd /c", (b) => `cmd\u0085/c "${wrap(b)}"`, (b) => `cmd /c "${wrap(b)}"`],
  ["a substitution", (b) => `Write-Output 'a\u2018; "$(${wrap(b)})"; Write-Output 'b'`, (b) => `Write-Output "$(${wrap(b)})"`],
  ["cmd /c around pwsh -c", (b) => `cmd\u0085/c pwsh -c "${wrap(b)}"`, (b) => `cmd /c pwsh -c "${wrap(b)}"`],
  ["a substitution around pwsh -c", (b) => `Write-Output 'a\u2018; "$(pwsh -c ${wrap(b)})"; Write-Output 'b'`, (b) => `Write-Output "$(pwsh -c ${wrap(b)})"`],
  ["pwsh -c around a substitution", (b) => `pwsh\u0085-c "Write-Output $(${wrap(b)})"`, (b) => `pwsh -c "Write-Output $(${wrap(b)})"`],
];
for (const [name, exact, ordinary] of nestedForms) test(`an ordinary copy of a text nested in ${name} hides no exact-only copy`, () => {
  assert.ok(iexTexts(`${ordinary(token)}; ${exact(token)}`).added.has(token), "the exact reading keeps the nested text");
  for (const child of [false, true]) for (const count of [0, 256]) {
    // Past the limit only phase two reads the exact copy: the ordinary copy must not take it away, as the harmless twin does not.
    for (const copy of [ordinary(harmless), ordinary(token)]) decoyKeepsBlock(fixedFixtures(count), copy, exact(token), depsOf(child), `${name}, child ${child}, ${count} fixtures`);
  }
});

test("re-reading a text phase one inspected costs phase two no slot", () => {
  const deps = installDeps();
  const shared = wrap(installBody);
  // Phase two re-reads S (no slot), then 255 exact-only texts and the body fill its 256 slots.
  const exact = fixedFixtures(255, (body) => exactWrap(`${body}-exact`));
  for (const lines of [[nest(shared, MAX_DEPTH), exactWrap(shared), ...exact], [exactWrap(shared), ...exact, nest(shared, MAX_DEPTH)]]) {
    block(answer(lines.join("; "), deps), "install-root-write");
  }
  // One more exact-only text pushes the body into phase three; another 256 leave it for the judge.
  const lines = [nest(shared, MAX_DEPTH), exactWrap(shared)];
  block(answer([...lines, ...exact, exactWrap("Write-Output extra")].join("; "), deps), "install-root-write");
  const over = answer([...lines, ...fixedFixtures(512, (body) => exactWrap(`${body}-exact`))].join("; "), deps);
  assert.equal(over.result, undefined);
  assert.ok(over.dangers?.includes(judge));
});

for (const kind of ["command", "host"] as const) test(`opaque ${kind} check wins over a plain ask and retains danger labels`, () => {
  const deps = depsOf(false, {}, [{ id: "P1", source: "fixture", kind, glob: kind === "command" ? "powershell" : "power*" }]);
  const original = answer(harmless, deps);
  const r = original.result;
  assert.ok(r && "ask" in r && r.match?.opaque);
  for (const cmd of [wrap(harmless), wrap(remote), wrap(selfmod), `${selfmod}; ${wrap(harmless)}`]) {
    const result = answer(cmd, deps).result;
    assert.ok(result && "ask" in result && result.match?.opaque, cmd);
    assert.equal(result.rule, r.rule);
    assert.deepEqual(result.match, r.match);
  }
  const judged = answer(wrap(remote), deps);
  assert.equal(judged.danger?.name, "danger-remote-command");
  assert.ok(judged.dangers?.includes("danger-remote-command"));
  const both = answer(`${unknownWrite}; ${wrap(remote)}`, deps);
  assert.equal(both.danger?.name, "danger-unknown-write-target");
  assert.ok(both.dangers?.includes("danger-remote-command"));
  assert.deepEqual(both.segments, original.segments);
  block(answer(wrap(token), deps), deny);
});

test("judge labels join, while plain asks take priority and ties keep the outer ask", () => {
  const base = answer(unknownWrite);
  const joined = answer(`${unknownWrite}; ${wrap(remote)}`);
  assert.equal(joined.result, undefined);
  assert.equal(joined.danger?.name, base.danger?.name);
  assert.ok(joined.dangers?.includes("danger-remote-command"));
  const deps = depsOf(false, {}, undefined, native);
  const self = answer(selfmod, deps).result;
  assert.ok(self && "ask" in self && self.cause === "selfmod");
  assert.deepEqual(answer(wrap(selfmod), deps).result, self);
  assert.deepEqual(answer(`${selfmod}; ${wrap(remote)}`, deps).result, self);
  const installDeps = depsOf(false, { install: [install] }, undefined, native);
  assert.deepEqual(answer(`${selfmod}; ${wrap(`Set-Content ${path.join(install, "other.txt")} x`)}`, installDeps).result, self);
  assert.deepEqual(answer(`${unknownWrite}; ${wrap(selfmod)}`, deps).result, self);
});

test("body evaluation reads the same expanded line at every level and keeps the output-binding guards", () => {
  const opts = { out: path.join(install, "out"), install: [install] };
  const deps = depsOf(true, opts, undefined, native);
  const body = "Get-Content $FOREMAN_OUT/report.txt";
  for (const cmd of [`iex "${body}"`, wrap(body), wrap(`iex "${body}"`)]) block(answer(cmd, deps), "install-root-write", cmd);
  for (const guarded of [depsOf(false, opts, undefined, native), depsOf(true, { install: opts.install }, undefined, native)]) {
    assert.notEqual(rule(answer(`iex "${body}"`, guarded)), "install-root-write");
  }
  for (const prefix of ["FOREMAN_OUT=/elsewhere; ", "eval command; "]) {
    assert.notEqual(rule(answer(wrap(`${prefix}${body}`), deps)), "install-root-write", prefix);
  }
  const direct = gateEvaluate("powershell", { cmd: wrap(token) }, posix.cwd, depsOf());
  block(direct, deny);
});

test("an error while reading a body fails closed as gate-error", () => {
  const deps = depsOf();
  const env = deps.env;
  let calls = 0;
  deps.env = (dir) => {
    if (++calls > 1) throw new Error("fixture body read failed");
    return env(dir);
  };
  block(answer(wrap(harmless), deps), "gate-error");
});

test("harmless fixed twins stay free for both roles", () => {
  // The harmless assertion pins the old free path; the denied twin proves the gate read the shape.
  for (const child of [false, true]) {
    const deps = depsOf(child);
    for (const cmd of loneForms(harmless)) {
      assert.equal(rule(answer(cmd, deps)), undefined, cmd);
      block(answer(cmd.replace(harmless, token), deps), deny, cmd);
    }
  }
});

const heredocs = `cd ..
cat > note.ps1 <<'FIRST'
# a fixture
FIRST
cat > lines.mjs <<'SECOND'
const marker = [];
SECOND
pwsh -c 'if'`;

test("two quoted heredocs and a PowerShell segment do not crash the delete scan", () => {
  const deps = depsOf();
  assert.notEqual(rule(answer(heredocs, deps, "bash")), "gate-error");
  block(answer(`${heredocs}\nshred /opt/fixture`, deps, "bash"), "floor-delete-outside");
});

// Doubled typographic quotes in an argument with plain outer quotes: PowerShell reads each pair, mixed ones too, as its second character.
// The space in the install folder splits the path as long as the pair is not decoded.
const spaced = path.resolve("/fixture install");
const spacedDeps = (entries?: ProtectedEntry[], child = true) => depsOf(child, { install: [spaced] }, entries, native);
const typographic = [["'", "‘", "’"], ['"', "“", "”"]] as const;
type Style = typeof typographic[number];
function wrapDoubled(text: string, [outer, left, right]: Style, mixed: boolean): string {
  const doubled = Array.from(text, (c) => c === outer ? c + c : c === left || c === right ? (mixed ? outer : c) + c : c).join("");
  return `iex ${outer}${doubled}${outer}`;
}
const printPath = ([, left, right]: Style) => `Write-Output ${left}${path.join(spaced, "fixture.txt")}${right}`;
const curly = typographic[1];
const decodedOnly = (text: string) => `$fixture=${wrapDoubled(text, curly, true)}`; // mixed pairs: no earlier phase reads the text
const payload = decodedOnly(printPath(curly));

for (const style of typographic) for (const mixed of [false, true]) for (const levels of [1, 2, 3]) {
  test(`doubled ${mixed ? "mixed" : "typographic"} quotes in ${style[0]} are decoded at ${levels} level${levels > 1 ? "s" : ""}`, () => {
    // Only the outermost call is assigned: a `$` inside double quotes makes the string expandable.
    const nested = (text: string) => {
      for (let i = 0; i < levels; i++) text = wrapDoubled(text, style, mixed);
      return `$fixture=${text}`;
    };
    const line = nested(printPath(style));
    const twin = nested(`Write-Output ${style[1]}a fixture${style[2]}`);
    for (const key of ["command", "cmd"]) {
      const run = (text: string) => gateEvaluate("powershell", { [key]: text }, native.cwd, spacedDeps());
      block(run(line), "install-root-write", `${key}: ${line}`);
      // The twin keeps the answer it had before: free where the legacy reading takes the text, else the look for a computed string.
      assert.equal(rule(run(twin)), mixed || levels > 1 ? judge : undefined, `${key}: ${twin}`);
    }
  });
  test(`doubled ${mixed ? "mixed" : "typographic"} quotes in ${style[0]} are decoded inside pwsh -c at ${levels} level${levels > 1 ? "s" : ""}`, () => {
    const outer = style[0] === "'" ? '"' : "'";
    const nested = (text: string) => {
      for (let i = 0; i < levels; i++) text = wrapDoubled(text, style, mixed);
      return text;
    };
    const line = nested(`Remove-Item -Recurse ${style[1]}~${style[2]}`);
    const twin = nested(`Get-ChildItem -Recurse ${style[1]}docs${style[2]}`);
    for (const child of [false, true]) {
      for (const key of ["command", "cmd"]) block(gateEvaluate("powershell", { [key]: line }, posix.cwd, depsOf(child)), "floor-rm-system", line);
      block(answer(`pwsh -c ${outer}${line}${outer}`, depsOf(child), "bash"), "floor-rm-system", line);
      const same = answer(`pwsh -c ${outer}${twin}${outer}`, depsOf(child), "bash");
      assert.equal(same.result, undefined, twin);
      assert.ok(same.dangers?.includes(judge), twin);
    }
  });
}

test("iexTexts decodes every pair of doubled quotes, one level at a time", () => {
  for (const style of typographic) for (const mixed of [false, true]) {
    let text = printPath(style);
    for (let level = 1; level <= 3; level++) {
      const line = wrapDoubled(text, style, mixed);
      assert.deepEqual(iexTexts(line).fixed, new Set([text]), line);
      text = line;
    }
  }
});

test("a lone typographic quote or an expandable string is no decoded text", () => {
  for (const line of ["iex 'a’b'", 'iex "a“b"', 'iex "a““ $b"', 'iex "a““ `b"', "iex ‘a’’b’"]) {
    assert.deepEqual(iexTexts(line).fixed, new Set(), line);
  }
  assert.deepEqual(iexTexts("iex ''; iex '‘''").fixed, new Set(["'"]));
});

test("a decoded text behind more than 256 fixed texts gets the answer of its short form", () => {
  const short = answer(payload, spacedDeps());
  block(short, "install-root-write");
  for (const count of [255, 256, 300, 512, 767]) for (const key of ["command", "cmd"]) {
    const line = [...fixedFixtures(count), payload].join("; ");
    assert.deepEqual(gateEvaluate("powershell", { [key]: line }, native.cwd, spacedDeps()).result, short.result, `${count} texts, ${key}`);
  }
  const over = answer([...fixedFixtures(768), payload].join("; "), spacedDeps());
  assert.equal(over.result, undefined);
  assert.ok(over.dangers?.includes(judge));
});

test("the third pass has 256 places for new texts and follows a text read before at no place", () => {
  const fresh = (count: number) => fixedFixtures(count, (body) => decodedOnly(`${body} “a”`));
  for (const known of [[], [wrap("Write-Output known")], [wrap(wrap("Write-Output known"))]]) {
    block(answer([...known, ...fresh(255), payload].join("; "), spacedDeps()), "install-root-write");
    const over = answer([...known, ...fresh(256), payload].join("; "), spacedDeps());
    assert.equal(over.result, undefined);
    assert.ok(over.dangers?.includes(judge));
  }
  // The first pass reads the text around the payload; the third one goes on from it.
  block(answer(wrap(payload), spacedDeps()), "install-root-write");
});

test("the third pass keeps the depth bound of the fixed texts", () => {
  const nested = (levels: number) => {
    let text = printPath(curly);
    for (let i = 0; i < levels; i++) text = wrapDoubled(text, curly, true);
    return `$fixture=${text}`;
  };
  block(answer(nested(MAX_DEPTH), spacedDeps()), "install-root-write");
  const over = answer(nested(MAX_DEPTH + 1), spacedDeps());
  assert.equal(over.result, undefined);
  assert.ok(over.dangers?.includes(judge));
});

test("a call with cmd shares no text key with a nested text", () => {
  for (const word of ["undefined", "null"]) {
    const line = `${wrap(word)}; ${payload}`;
    for (const input of [{ command: line }, { cmd: line }, { command: null, cmd: line }]) {
      block(gateEvaluate("powershell", input, native.cwd, spacedDeps()), "install-root-write", word);
    }
  }
});

test("a decoded text never vouches for a string-run call", () => {
  // The assigned form counts as computed only because the decoded text sets no literal; a lone call stays with the judge either way.
  for (const line of ['$fixture=iex "Write-Output ""a"""', '$fixture=iex "Write-Output "“a"”"', 'iex "Write-Output ""a"""', 'iex "Write-Output "“a"”"']) {
    assert.equal(iexTexts(line).fixed.size, 1, line);
    const out = answer(line);
    assert.equal(out.result, undefined, line);
    assert.ok(out.dangers?.includes(judge), line);
  }
});

test("a decoded text takes no place from an earlier phase", () => {
  // Only an earlier phase reads the payload: undecoded it names the install folder, decoded it holds a harmless string.
  const misread = (space: string) => `$fixture=iex${space}"Write-Output ““ ${install}””"`;
  assert.equal(rule(answer(`Write-Output “ ${install}”`, installDeps())), undefined);
  const first = decodedOnly("Write-Output “a”");
  const exact = (count: number) => fixedFixtures(count, (body) => exactWrap(`${body}-exact`));
  // The exact texts come first on the line, so phase two has no place left for a text phase one cuts.
  block(answer([first, ...exact(256), ...fixedFixtures(255), misread(" ")].join("; "), installDeps()), "install-root-write", "last place of phase one");
  block(answer([first, ...exact(255), misread("\u0085")].join("; "), installDeps()), "install-root-write", "last place of phase two");
});

test("a comment in a decoded text cannot displace an opaque protected ask, with command or cmd", () => {
  const deps = spacedDeps([{ id: "ps", kind: "command", glob: "powershell", source: "user" }], false);
  const expected = answer(harmless, deps).result;
  assert.ok(expected && "ask" in expected && expected.match?.opaque);
  const write = `Get-Date # '\nSet-Content "${path.join(spaced, "fixture.txt")}" fixture`;
  const line = `${write}; ${decodedOnly(`${write} “a”`)}`;
  for (const key of ["command", "cmd"]) assert.deepEqual(gateEvaluate("powershell", { [key]: line }, native.cwd, deps).result, expected, key);
});

test("48 kB of nested fixed texts stays bounded", () => {
  const size = 48_000;
  const seed = Array.from({ length: 256 }, (_, i) => nest(`Write-Output fixture-${i}`, MAX_DEPTH + 1)).join("; ");
  const line = `${seed}; #${"x".repeat(size - seed.length - 3)}`;
  assert.equal(line.length, size);
  const start = performance.now();
  const out = answer(line);
  const ms = performance.now() - start;
  const referenceStart = performance.now();
  for (let i = 0; i < 256; i++) answer(`Write-Output fixture-${i}`);
  const referenceMs = performance.now() - referenceStart;
  // Scale to this runner with plain calls that don't exercise the nesting or comment scan.
  // Normal runs take about 5x the reference time; unbounded rescans typically take 12x or more.
  assert.ok(ms < 8 * referenceMs, `${ms.toFixed(1)} ms nested vs ${referenceMs.toFixed(1)} ms for 256 plain calls`);
  assert.ok(out.dangers?.includes(judge));
});
