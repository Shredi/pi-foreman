import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { gateEvaluate, type GateDeps, type GateOutcome } from "../gate.ts";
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

test("fixed-text count stops after 256 distinct texts and holds the remainder for the judge", () => {
  const calls = Array.from({ length: 256 }, (_, i) => wrap(`Write-Output fixture-${i}`));
  const within = [...calls.slice(1), calls[1], wrap(token)]; // a repeat costs no slot
  block(answer(within.join("; ")), deny);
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
    if (count < 256) block(out, "install-root-write", added.length ? "with exact text" : "legacy only");
    else {
      assert.equal(out.result, undefined);
      assert.ok(out.dangers?.includes(judge));
    }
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

test("48 kB of nested fixed texts stays bounded", () => {
  const size = 48_000;
  const seed = Array.from({ length: 256 }, (_, i) => nest(`Write-Output fixture-${i}`, MAX_DEPTH + 1)).join("; ");
  const line = `${seed}; #${"x".repeat(size - seed.length - 3)}`;
  assert.equal(line.length, size);
  const start = performance.now();
  const out = answer(line);
  const ms = performance.now() - start;
  // Leave headroom for loaded CI while catching runaway rescans of the nested texts.
  assert.ok(ms < 3_000, `${ms.toFixed(1)} ms`);
  assert.ok(out.dangers?.includes(judge));
});
