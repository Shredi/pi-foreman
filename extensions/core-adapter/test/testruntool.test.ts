// The test_run tool (testruntool.ts, ledger item 1 / D291): field validation, the wrapper argv per action, the gate's view (POSIX quoting round trip),
// the gate through the real tool_call handler (judged like the bash form, control actions allowed), the output shape and the exposure (deferred, searchable).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { mkTestTmp } from "./_tmpbase.ts";
import { r11Rig, gateOutcome } from "./_r11rig.ts";
import { posixOnly } from "./_platform.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { parseShell } from "../shellast.ts";
import { hiddenSet } from "../deferred.ts";
import { TEST_RUN_TAIL_LINES, execTestRun, gateCommand, gateView, innerArgv, isTestRunControl, parseTestRun, quoteWord, shapeOutput, wrapperArgs, type TestRunCall } from "../testruntool.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const defaults = JSON.parse(fs.readFileSync(path.join(root, "config", "foreman.defaults.json"), "utf8"));

const error = (input: unknown): string => {
  const p = parseTestRun(input);
  assert.equal(p.ok, false, JSON.stringify(input));
  return p.ok ? "" : p.error;
};
const call = (input: unknown): TestRunCall => {
  const p = parseTestRun(input);
  assert.ok(p.ok, JSON.stringify(p));
  return p.ok ? p.call : (undefined as never);
};

test("field validation: a wrong action, both command and tests, a max over 540, an empty argv and misplaced fields name the field", () => {
  assert.match(error({ action: "restart" }), /field action/);
  assert.match(error({ command: ["npm", "test"], tests: ["a.test.ts"] }), /exactly one of the fields command and tests/);
  assert.match(error({}), /exactly one of the fields command and tests/);
  assert.match(error({ command: [] }), /field command/);
  assert.match(error({ command: [""] }), /field command/);
  assert.match(error({ tests: [] }), /field tests/);
  assert.match(error({ action: "wait", id: "abc-1", max: 541 }), /field max/);
  assert.match(error({ action: "wait", id: "abc-1", max: 0 }), /field max/);
  assert.match(error({ action: "wait", max: 10 }), /field id/);
  assert.match(error({ action: "stop", id: "-x" }), /field id/);
  assert.match(error({ command: ["a"], nodeArgs: ["--x"] }), /field nodeArgs/);
  assert.match(error({ tests: ["a.test.ts"], lane: "exclusive" }), /field lane/);
  assert.match(error({ command: ["a"], lane: "fast" }), /field lane/);
  assert.match(error({ command: ["a"], detach: true, timeout: 5 }), /field timeout/);
  assert.match(error({ action: "list", id: "x" }), /field id does not belong to action list/);
  assert.match(error({ action: "history", days: -1 }), /field days/);
  assert.equal(call({ action: "wait", id: "abc-1", max: 540 }).max, 540);
  assert.equal(call({ command: ["npm", "test"] }).action, "run");
});

test("--session-paths only in the targeted or light lane (a tests run is targeted at least)", () => {
  const args = (input: unknown) => wrapperArgs(call(input));
  assert.ok(args({ command: ["x"], lane: "targeted" }).includes("--session-paths"));
  assert.ok(args({ command: ["x"], lane: "light" }).includes("--session-paths"));
  assert.ok(!args({ command: ["x"] }).includes("--session-paths"));
  assert.ok(!args({ command: ["x"], lane: "exclusive" }).includes("--session-paths"));
  assert.ok(args({ tests: ["a.test.ts"] }).includes("--session-paths"));
  assert.ok(args({ tests: ["a.test.ts"], lane: "light" }).includes("--session-paths"));
});

test("the wrapper gets the right words per action", () => {
  const args = (input: unknown) => wrapperArgs(call(input));
  assert.deepEqual(args({ command: ["npm", "test"] }), ["--", "npm", "test"]);
  assert.deepEqual(args({ command: ["npm", "test"], detach: true }), ["--detach", "--", "npm", "test"]);
  assert.deepEqual(args({ command: ["npm", "test"], timeout: 90 }), ["--timeout", "90", "--", "npm", "test"]);
  assert.deepEqual(args({ command: ["x"], lane: "targeted" }), ["--targeted", "--session-paths", "--", "x"]);
  assert.deepEqual(args({ command: ["x"], lane: "light", detach: true }), ["--detach", "--light", "--session-paths", "--", "x"]);
  assert.deepEqual(args({ tests: ["a.test.ts", "b/*.test.ts"], nodeArgs: ["--import", "./h.mjs"] }), ["--targeted", "--session-paths", "--node-test", "--", "node", "--import", "./h.mjs", "--test", "a.test.ts", "b/*.test.ts"]);
  assert.deepEqual(args({ action: "wait", id: "r1", max: 300 }), ["--wait", "r1", "--max", "300"]);
  assert.deepEqual(args({ action: "wait", id: "r1" }), ["--wait", "r1"]);
  assert.deepEqual(args({ action: "stop", id: "r1" }), ["--stop", "r1"]);
  assert.deepEqual(args({ action: "list" }), ["--list"]);
  assert.deepEqual(args({ action: "history", days: 3 }), ["--history", "--days", "3"]);
});

test("gateView quotes the inner argv as POSIX words and a round trip through shellast gives the same words back", { skip: posixOnly }, () => {
  assert.equal(quoteWord("a/b.test.ts"), "a/b.test.ts");
  assert.equal(quoteWord("it's"), "'it'\\''s'");
  assert.equal(quoteWord(""), "''");
  const words = ["echo", "two words", "it's", "$HOME", "back\\slash", "line\nbreak", "", "a;b", "`x`", "$(id)", "*.ts", "-n"];
  const line = gateCommand(call({ command: words }));
  const [seg, ...rest] = parseShell(line, { cwd: "/w", platform: "linux" });
  assert.equal(rest.length, 0, line);
  assert.deepEqual([seg.program, ...seg.argv], words);
  const viaTests = gateCommand(call({ tests: ["a b.test.ts"], nodeArgs: ["--import", "./h.mjs"] }));
  assert.equal(viaTests, "node --import ./h.mjs --test 'a b.test.ts'");
  const v = gateView("test_run", { command: ["npm", "test"] });
  assert.deepEqual(v, { toolName: "bash", input: { command: "npm test" } });
  // control, invalid and other tools are seen as they are
  const control = { action: "wait", id: "r1" };
  assert.deepEqual(gateView("test_run", control), { toolName: "test_run", input: control });
  assert.deepEqual(gateView("test_run", { command: [] }), { toolName: "test_run", input: { command: [] } });
  assert.deepEqual(gateView("bash", { command: "ls" }), { toolName: "bash", input: { command: "ls" } });
  assert.equal(isTestRunControl("test_run", control), true);
  assert.equal(isTestRunControl("test_run", { command: ["x"] }), false);
  assert.equal(isTestRunControl("bash", control), false);
});

test("the output starts with `exit <n>` and keeps the last 200 lines", () => {
  const long = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const text = shapeOutput(1, long);
  const lines = text.split("\n");
  assert.equal(lines[0], "exit 1");
  assert.equal(lines.at(-1), "line 450");
  assert.equal(lines.includes("line 251"), true);
  assert.equal(lines.includes("line 250"), false);
  assert.equal(lines.length, 1 + 1 + TEST_RUN_TAIL_LINES);
  assert.equal(shapeOutput(0, "ok\n"), "exit 0\nok");
  assert.equal(shapeOutput(3, ""), "exit 3");
});

test("execTestRun starts the wrapper script with --generic and the words, in the given folder, and returns exit and the id line", async (t) => {
  const dir = mkTestTmp("test-run-tool");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "fake.mjs");
  fs.writeFileSync(script, 'process.stderr.write("foreman_test_run: run fake-1 (pid 1, cwd x)\\n");\nconsole.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\nprocess.exit(3);\n');
  const r = await execTestRun(call({ command: ["npm", "test"], detach: true }), { script, cwd: dir });
  assert.equal(r.exit, 3);
  assert.equal(r.id, "fake-1");
  const lines = r.text.split("\n");
  assert.equal(lines[0], "exit 3");
  const seen = JSON.parse(lines.find((l) => l.startsWith("{"))!);
  assert.deepEqual(seen.argv, ["--generic", "--detach", "--", "npm", "test"]);
  assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(dir));
  const w = await execTestRun(call({ action: "wait", id: "r9", max: 5 }), { script, cwd: dir });
  assert.deepEqual(JSON.parse(w.text.split("\n").find((l) => l.startsWith("{"))!).argv, ["--generic", "--wait", "r9", "--max", "5"]);
});

// ---- the gate through the real tool_call handler

async function gateRig(t: Parameters<typeof r11Rig>[0]) {
  const saved = { b: process.env[BINDINGS_ENV] };
  t.after(() => {
    if (saved.b === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved.b;
  });
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-session", role: "builder", launchId: "l1", kind: "first", workspace: "", perms: { mode: "auto", childDeny: true } } });
  const state = { judged: 0 };
  const verdict = JSON.stringify({ verdict: "clear", reason: "stub" });
  const modelRegistry = { find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: async () => { state.judged++; return { content: [{ type: "text", text: verdict }], stopReason: "stop", usage: { input: 1, output: 1 } }; } };
  const ui = { notify: () => undefined, confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined };
  const config = { presence: { enabled: false }, gate: { unclassified: "allow" }, providers: { fake: { review: { model: "m" }, roles: Object.fromEntries(["explorer", "builder", "reviewer"].map((r) => [r, { model: `fake/${r}` }])) } } };
  const rig = await r11Rig(t, {}, { ctx: { modelRegistry, ui }, config, child: true });
  return { rig, state };
}

test("a run call is judged as the bash call it stands for: a dangerous argv is refused or judged like the bash form", { skip: posixOnly }, async (t) => {
  const { rig, state } = await gateRig(t);
  // a delete outside the worktree: blocked in the bash form, so blocked here
  const blocked = await rig.call("test_run", { command: ["rm", "-rf", "/etc/pf-nonexistent"] });
  assert.ok(blocked?.block, JSON.stringify(blocked));
  assert.equal(state.judged, 0);
  assert.ok(rig.events("guard").some((e) => e.toolFamily === "test_run" && e.via === "bash" && e.decision === "blocked"), "the trace keeps toolFamily test_run with via bash");
  // another machine: a judge-first line in the bash form, one judge request here too (another host name, so the judge cache does not answer)
  const before = state.judged;
  const bashRes = await rig.call("bash", { command: "ssh hosta ls" });
  const bashJudged = state.judged - before;
  const res = await rig.call("test_run", { command: ["ssh", "hostb", "ls"] });
  assert.equal(state.judged - before - bashJudged, bashJudged);
  assert.ok(bashJudged > 0, "the bash form reaches the judge (otherwise this test proves nothing)");
  assert.equal(!!res?.block, !!bashRes?.block);
  // a harmless test command runs with no judge
  const j = state.judged;
  assert.equal(await rig.call("test_run", { tests: ["a.test.ts"], nodeArgs: ["--import", "./h.mjs"] }), undefined);
  assert.equal(state.judged, j);
});

test("wait, stop, list and history are allowed with the rule test_run-control and never judged", { skip: posixOnly }, async (t) => {
  const { rig, state } = await gateRig(t);
  for (const input of [{ action: "wait", id: "r1", max: 60 }, { action: "stop", id: "r1" }, { action: "list" }, { action: "history", days: 2 }]) {
    const n = rig.events("guard").length;
    assert.equal(await rig.call("test_run", input), undefined);
    const recs = rig.events("guard").slice(n);
    assert.equal(gateOutcome(recs), "allowed:test_run-control", JSON.stringify(input));
  }
  assert.equal(state.judged, 0);
});

test("the argv after the wrapper's -- is exactly the gate view's argv; nothing from nodeArgs, tests or command is a wrapper flag", { skip: posixOnly }, () => {
  const cases: TestRunCall[] = [
    { action: "run", tests: ["a.test.js"], nodeArgs: ["--"] },
    { action: "run", tests: ["a.test.js"], nodeArgs: ["--exec", "rm", "-rf", "/x"] },
    { action: "run", tests: ["a.test.js"], nodeArgs: ["--detach"] },
    { action: "run", tests: ["a.test.js"], nodeArgs: ["--generic"] },
    { action: "run", tests: ["--detach", "--exec"] },
    { action: "run", command: ["--detach", "x"] },
    { action: "run", command: ["x", "--", "--targeted", "--wait"], lane: "light" },
  ];
  for (const c of cases) {
    const w = wrapperArgs(c);
    const dash = w.indexOf("--");
    assert.ok(dash >= 0, JSON.stringify(c));
    const lead = w.slice(0, dash);
    assert.ok(lead.every((x) => ["--targeted", "--light", "--session-paths", "--node-test"].includes(x)), `only wrapper flags before the --: ${JSON.stringify(w)}`);
    assert.equal(lead.length, c.tests ? 3 : c.lane ? 2 : 0, JSON.stringify(w));
    assert.equal(lead.includes("--session-paths"), !!c.tests || !!c.lane, JSON.stringify(w));
    assert.equal(lead.includes("--node-test"), !!c.tests, JSON.stringify(w));
    const after = w.slice(dash + 1);
    assert.deepEqual(after, innerArgv(c));
    const [seg, ...more] = parseShell(gateCommand(c), { cwd: "/w", platform: "linux" });
    assert.equal(more.length, 0);
    assert.deepEqual([seg.program, ...seg.argv], after);
    assert.equal(gateCommand(c), after.map((x, i) => quoteWord(x, i === 0)).join(" "));
  }
  assert.deepEqual(wrapperArgs(call({ tests: ["a.test.js"], nodeArgs: ["--exec", "rm", "-rf", "/x"], detach: true })), ["--detach", "--targeted", "--session-paths", "--node-test", "--", "node", "--exec", "rm", "-rf", "/x", "--test", "a.test.js"]);
});

test("the bypass input is judged like the plain bash line, not silently allowed", { skip: posixOnly }, async (t) => {
  const { rig, state } = await gateRig(t);
  const abs = "/etc/pf-nonexistent-bypass";
  const before = state.judged;
  const bashRes = await rig.call("bash", { command: `node --exec rm -rf ${abs} --test a.test.js` });
  const bashJudged = state.judged - before;
  const n = rig.events("guard").length;
  const res = await rig.call("test_run", { tests: ["a.test.js"], nodeArgs: ["--exec", "rm", "-rf", abs] });
  const toolJudged = state.judged - before - bashJudged;
  assert.equal(!!res?.block, !!bashRes?.block);
  assert.equal(toolJudged, bashJudged);
  const recs = rig.events("guard").slice(n);
  assert.ok(recs.some((e) => e.toolFamily === "test_run" && e.via === "bash"), "judged through the bash view");
  assert.notEqual(gateOutcome(recs), "allowed:test_run-control");
});

// ---- exposure

test("test_run is deferred in the main session and searchable for the reviewer and the builder", () => {
  assert.ok(defaults.tools.deferred.includes("test_run"));
  assert.deepEqual(defaults.roles.reviewer.searchable, ["test_run"]);
  assert.ok(defaults.roles.builder.searchable.includes("test_run"));
  assert.equal(defaults.roles.builder.tools.includes("test_run"), false, "searchable names stay out of tools");
  assert.deepEqual(hiddenSet({ patterns: defaults.tools.deferred, declared: ["read", "bash", "test_run", "tool_search"], loaded: [], planMode: false }), ["test_run"]);
  for (const role of ["builder", "reviewer"]) assert.match(fs.readFileSync(path.join(root, "agents", `${role}.md`), "utf8").split(/^---$/m)[1], /^tools:.*\btest_run\b/m, role);
});

test("the adapter registers test_run and refuses invalid fields without spawning", async (t) => {
  const registered = new Map<string, { execute(id: string, p: Record<string, unknown>, s: undefined, u: undefined, ctx: { cwd: string }): Promise<{ content: { text: string }[]; isError?: boolean }> }>();
  await r11Rig(t, {}, { piExtra: { registerTool: (d: { name: string }) => void registered.set(d.name, d as never) } });
  const tool = registered.get("test_run");
  assert.ok(tool, "test_run is registered");
  const r = await tool.execute("c1", { command: ["a"], tests: ["b"] }, undefined, undefined, { cwd: process.cwd() });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /exactly one of the fields command and tests/);
});

// ---- the gate's program is the program the wrapper spawns (assignment-shaped and reserved-word heads, `=` words)

test("gate view round trip: one plain command, no assignment, no redirect, argv equal to the inner argv and to the wrapper's argv after --", () => {
  const heads = ["A=x", "A=/../bin/rm", "FOO=bar", "!", "{", "}", "[[", "if", "time", "coproc", "function", "case", "-", "=", "a=b=c", "then", "do", "done", "esac", "fi", "elif", "else", "in", "for", "while", "until", "select"];
  const inputs: unknown[] = [];
  for (const h of heads) {
    inputs.push({ command: [h] }, { command: [h, "-rf", "/etc/x"] }, { command: ["npm", h, "x=y"] });
  }
  inputs.push(
    { command: ["git", "push", "--force", "origin", "main"] },
    { tests: ["a=b.test.ts", "c.test.ts"] },
    { tests: ["a.test.ts"], nodeArgs: ["--import=./x.mjs", "--env-file=.env"] },
    { tests: ["a.test.ts"], nodeArgs: ["A=1"], detach: true },
  );
  for (const input of inputs) {
    const c = call(input);
    const line = gateCommand(c);
    const segs = parseShell(line, { cwd: "/w", platform: "linux" });
    assert.equal(segs.length, 1, line);
    const [seg] = segs;
    assert.equal(seg.assignPrefix, undefined, line);
    assert.deepEqual(seg.redirects, [], line);
    assert.deepEqual([seg.program, ...seg.argv], innerArgv(c), line);
    const w = wrapperArgs(c);
    assert.deepEqual(w.slice(w.indexOf("--") + 1), innerArgv(c), line);
  }
  assert.equal(gateCommand(call({ command: ["npm", "test"] })), "npm test");
  assert.equal(gateCommand(call({ command: ["git", "push"] })), "git push");
});
