// A `test_run` run call is gated as the bash call its gate view shows (testruntool.ts gateView), so every guard of the tool_call handlers
// that keys on the tool name or the bash input meets the same call: the self-ruling guard and its ruling snapshot, the ledger hold, the
// safety.preBash hooks (strict included) and the main-session git drift gate. A control action (list, wait, stop, history) stays non-bash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig, reviewAllowOpts, writeAt } from "./_r11rig.ts";
import { loopRefused, rigStop } from "./_loopstop.ts";
import { ledgerGate } from "../ledgerlock.ts";
import { markerPath } from "../marker.ts";
import { rmTestTmp, mkTestTmp } from "./_tmpbase.ts";

type T = Parameters<typeof r11Rig>[0];
type Rig = Awaited<ReturnType<typeof r11Rig>>;
type Res = { block?: boolean; reason?: string } | undefined;

const inBash = (p: string): string => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const review = (n: number) => ({ agent: "reviewer", task: `review items ${n}` });

test("self-ruling: a test_run cp into the child-side handoff dir is refused like the bash cp, and its ruling snapshot is taken", async (t: T) => {
  const saved = process.env.PI_FOREMAN_HANDOFF_DIR;
  delete process.env.PI_FOREMAN_HANDOFF_DIR;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_FOREMAN_HANDOFF_DIR;
    else process.env.PI_FOREMAN_HANDOFF_DIR = saved;
  });
  const a = await r11Rig(t, {}, reviewAllowOpts());
  const dir = a.handoff("up", "child");
  const target = inBash(path.join(dir, "ruling.md"));
  const viaBash = await a.call("bash", { command: `cp x ${target}` });
  const n0 = a.trace().length;
  const viaTool = await a.call("test_run", { command: ["cp", "x", target] });
  assert.equal(viaBash?.block, true, JSON.stringify(viaBash));
  assert.equal(viaTool?.block, true, JSON.stringify(viaTool));
  assert.equal(viaTool?.reason, viaBash?.reason, "the same reason");
  const recs = a.trace().slice(n0);
  assert.ok(recs.some((x) => x.event === "guard" && x.guard === "self_ruling" && x.toolFamily === "test_run"), JSON.stringify(recs));

  // the snapshot: a brief the run wrote (its line does not show the name) is marked self-written, so it does not lift the loop stop
  const b = await r11Rig(t, {}, reviewAllowOpts());
  const bdir = b.handoff("round", "child");
  await rigStop(b);
  assert.ok(loopRefused((await b.launch(review(3))).res), "stopped before the file");
  await b.toolDoing("test_run", { command: ["./tools/fixup.sh"] }, () => fs.writeFileSync(path.join(bdir, "brief-x.md"), "go on\n"));
  assert.ok(loopRefused((await b.launch(review(3))).res), "the file the run changed is self-written: no lift");
  assert.deepEqual(b.events("cap_reset"), []);
  // control: the same file written by nobody the session knows lifts it
  writeAt(path.join(bdir, "brief-2.md"), "go on\n", Date.now() + 5000);
  assert.equal((await b.launch(review(3))).res, undefined, "a parent-written brief lifts the stop");
});

/** A rig whose session is bound to a ledger file (the marker names it); the gate of that ledger. */
async function ledgerRig(t: T): Promise<{ a: Rig; gate: ReturnType<typeof ledgerGate> }> {
  const a = await r11Rig(t, {}, reviewAllowOpts());
  const file = path.join(a.project, ".workflow", "LEDGER-x.md");
  fs.writeFileSync(file, "# ledger\n");
  const state = path.join(a.agentDir, "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(markerPath(state, a.sessionId), JSON.stringify({ session_id: a.sessionId, started: 1, ledger: file }));
  return { a, gate: ledgerGate(file) };
}
const stalls = async (gate: ReturnType<typeof ledgerGate>): Promise<boolean> => {
  let ran = false;
  const p = gate.exclusive(() => void (ran = true));
  await new Promise((r) => setTimeout(r, 40));
  const held = !ran;
  stalls.pending = p;
  return held;
};
stalls.pending = Promise.resolve() as Promise<unknown>;

test("ledger hold: a test_run whose command is `ledger` holds the ledger until its end, like the bash call", async (t: T) => {
  for (const [tool, input] of [["bash", { command: "ledger status" }], ["test_run", { command: ["ledger", "status"] }]] as const) {
    const { a, gate } = await ledgerRig(t);
    const id = `h-${tool}`;
    const res = (await a.fire("tool_call", { toolName: tool, toolCallId: id, input })) as Res;
    assert.ok(!res?.block, `${tool}: ${res?.reason}`);
    assert.equal(await stalls(gate), true, `${tool}: the ledger is held while the call runs`);
    await a.fire("tool_execution_end", { toolName: tool, toolCallId: id, result: { content: [] }, isError: false });
    await stalls.pending;
    assert.equal(a.events("ledger_call").length, 1, `${tool}: the call is traced as a ledger call`);
    assert.equal(await stalls(gate), false, `${tool}: released at the end`);
    await stalls.pending;
  }
});

test("ledger hold: a test_run that does not name `ledger` takes no hold", async (t: T) => {
  const { a, gate } = await ledgerRig(t);
  const res = (await a.fire("tool_call", { toolName: "test_run", toolCallId: "n1", input: { command: ["echo", "hi"] } })) as Res;
  assert.ok(!res?.block, res?.reason);
  assert.equal(await stalls(gate), false);
  await stalls.pending;
  await a.fire("tool_execution_end", { toolName: "test_run", toolCallId: "n1", result: { content: [] }, isError: false });
});

function hookFile(t: T, body: string): string {
  const dir = mkTestTmp("pf-tr-hook-");
  t.after(() => rmTestTmp(dir));
  const file = path.join(dir, "hook.mjs");
  fs.writeFileSync(file, body);
  return file;
}

test("preBash: a hook sees the test_run command as the bash command and blocks it the same way; strict blocks a failing hook the same way", async (t: T) => {
  const seen = path.join(mkTestTmp("pf-tr-seen-"), "seen.json");
  t.after(() => rmTestTmp(path.dirname(seen)));
  const hook = hookFile(t, `import * as fs from "node:fs";\nexport default (i) => { fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify([i.tool, i.command]) + "\\n"); return i.command.includes("forbidden") ? { block: true, reason: "tool says no" } : undefined; };\n`);
  const a = await r11Rig(t, {}, { ...reviewAllowOpts(), config: { presence: { enabled: false }, safety: { preBash: { hooks: [hook] } } } });
  const viaBash = await a.call("bash", { command: "echo forbidden" });
  const viaTool = await a.call("test_run", { command: ["echo", "forbidden"] });
  assert.equal(viaBash?.block, true, JSON.stringify(viaBash));
  assert.equal(viaTool?.block, true, JSON.stringify(viaTool));
  assert.match(viaTool!.reason!, /pre-bash hook .*tool says no/);
  assert.equal(viaTool?.reason, viaBash?.reason);
  const ok = await a.call("test_run", { command: ["echo", "fine"] });
  assert.ok(!ok?.reason?.includes("pre-bash hook"), String(ok?.reason));
  const lines = fs.readFileSync(seen, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  assert.deepEqual(lines[1], ["bash", "echo forbidden"], "the hook saw the bash view of the test_run call");

  const bad = hookFile(t, `export default () => { throw new Error("broken hook"); };\n`);
  const s = await r11Rig(t, {}, { ...reviewAllowOpts(), config: { presence: { enabled: false }, safety: { preBash: { hooks: [bad], strict: true } } } });
  const sb = await s.call("bash", { command: "echo fine" });
  const st = await s.call("test_run", { command: ["echo", "fine"] });
  assert.equal(sb?.block, true);
  assert.equal(st?.block, true, JSON.stringify(st));
  assert.match(st!.reason!, /safety\.preBash\.strict/);
  assert.equal(st?.reason, sb?.reason);
});

/** A rig whose project is a git repository with the session's baseline snapshot taken. */
async function repoRig(t: T, opts: Parameters<typeof r11Rig>[2] = {}): Promise<Rig> {
  const c = await r11Rig(t, {}, opts);
  execFileSync("git", ["init", "-q"], { cwd: c.project });
  await c.restart();
  return c;
}
const plant = (c: Rig): void => fs.appendFileSync(path.join(c.project, ".git", "config"), "[core]\n\tfsmonitor = planted-value\n");

test("git drift: a test_run `git status` after a planted config change is stopped like the bash call; a line without git is not checked", async (t: T) => {
  const c = await repoRig(t);
  plant(c);
  const viaTool = await c.call("test_run", { command: ["git", "status"] });
  assert.ok(viaTool?.block, "stopped");
  assert.match(String(viaTool.reason), /^Denied by the user/);
  assert.deepEqual(c.events("git_config_drift").map((r) => r.decision), ["denied"]);
  const plain = await c.call("test_run", { command: ["echo", "hello"] });
  assert.ok(!plain?.block, JSON.stringify(plain));
  assert.equal(c.events("git_config_drift").length, 1, "no second check");
});

test("a control action is not passed to the bash guards: list, wait, stop and history meet no hook, no drift gate, no hold", async (t: T) => {
  const hook = hookFile(t, `export default () => ({ block: true, reason: "tool says no" });\n`);
  const c = await repoRig(t, { ...reviewAllowOpts(), config: { presence: { enabled: false }, safety: { preBash: { hooks: [hook], strict: true } } } });
  plant(c);
  for (const input of [{ action: "list" }, { action: "wait", id: "git-status" }, { action: "stop", id: "ledger" }, { action: "history" }]) {
    const res = await c.call("test_run", input);
    assert.ok(!res?.reason?.includes("pre-bash hook"), `${input.action}: ${res?.reason}`);
    assert.ok(!(res?.reason ?? "").startsWith("Denied by the user"), `${input.action}: ${res?.reason}`);
  }
  assert.deepEqual(c.events("git_config_drift"), []);
  assert.deepEqual(c.events("guard").filter((r) => r.guard === "self_ruling"), []);
});

test("self-ruling (unresolved target, da70094b): a test_run and the bash call with a target that may be a ruling get the same refusal reason", { skip: process.platform === "win32" }, async (t: T) => {
  const saved = process.env.PI_FOREMAN_HANDOFF_DIR;
  delete process.env.PI_FOREMAN_HANDOFF_DIR;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_FOREMAN_HANDOFF_DIR;
    else process.env.PI_FOREMAN_HANDOFF_DIR = saved;
  });
  const a = await r11Rig(t, {}, reviewAllowOpts());
  const dir = a.handoff("up", "child");
  const viaBash = await a.call("bash", { command: `H=${dir}; cp x "$H/ruling.md"` });
  const viaTool = await a.call("test_run", { command: ["sh", "-c", `H=${dir}; cp x "$H/ruling.md"`] });
  assert.equal(viaBash?.block, true, JSON.stringify(viaBash));
  assert.equal(viaTool?.block, true, JSON.stringify(viaTool));
  assert.match(String(viaBash?.reason), /a session cannot write its own parent's ruling/);
  assert.match(String(viaTool?.reason), /a session cannot write its own parent's ruling/);
});

test("D279: a test_run input changed after the gate does not change what runs (fields locked, nested arrays frozen)", async (t: T) => {
  const a = await r11Rig(t, {}, reviewAllowOpts());
  const input: Record<string, unknown> = { command: ["git", "status"], nodeArgs: ["--import", "x.mjs"], tests: ["a.test.ts"] };
  const res = await a.call("test_run", input);
  assert.equal(res?.block, undefined, JSON.stringify(res));
  const { parseTestRun } = await import("../testruntool.ts");
  const before = JSON.stringify(parseTestRun(input));
  const set = (k: string, v: unknown): void => {
    input[k] = v;
  };
  assert.throws(() => set("command", ["rm", "-rf", "/"]), TypeError);
  assert.throws(() => set("tests", ["../../evil.test.ts"]), TypeError);
  assert.throws(() => set("action", "stop"), TypeError);
  assert.throws(() => (input.nodeArgs as string[]).push("--evil"), TypeError);
  assert.throws(() => (input.command as string[]).push("x"), TypeError);
  assert.equal(JSON.stringify(parseTestRun(input)), before, "what execute would run is what the gate checked");
});

// An assignment-shaped first argv word is no env prefix: the wrapper spawns it as the program, so the gate must see that program (floor and judge reach it).
test("test_run with A=<path>/bin/rm as the first word is blocked like the plain rm, A=<path>/git push --force like the bash form", async (t: T) => {
  const { BINDINGS_ENV, BINDING_NS } = await import("../usage.ts");
  const { gateOutcome } = await import("./_r11rig.ts");
  const saved = { b: process.env[BINDINGS_ENV], c: process.env.FOREMAN_CHECKOUT };
  t.after(() => {
    if (saved.b === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved.b;
    if (saved.c === undefined) delete process.env.FOREMAN_CHECKOUT;
    else process.env.FOREMAN_CHECKOUT = saved.c;
  });
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-session", role: "builder", launchId: "l1", kind: "first", workspace: "", perms: { mode: "auto", childDeny: true } } });
  delete process.env.FOREMAN_CHECKOUT;
  const verdict = JSON.stringify({ verdict: "refuse", reason: "stub refuses" });
  const modelRegistry = { find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: async () => ({ content: [{ type: "text", text: verdict }], stopReason: "stop", usage: { input: 1, output: 1 } }) };
  const ui = { notify: () => undefined, confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined };
  const config = { presence: { enabled: false }, providers: { fake: { review: { model: "m" }, roles: Object.fromEntries(["explorer", "builder", "reviewer"].map((r) => [r, { model: `fake/${r}` }])) } } };
  const rig = await r11Rig(t, {}, { ctx: { modelRegistry, ui }, config, child: true });
  const UP = "/..".repeat(20);
  const outcome = async (tool: string, input: Record<string, unknown>): Promise<{ block: boolean; out: string }> => {
    const n = rig.events("guard").length;
    const res = (await rig.call(tool, input)) as { block?: boolean } | undefined;
    return { block: !!res?.block, out: gateOutcome(rig.events("guard").slice(n)) };
  };
  const plain = await outcome("bash", { command: "rm -rf /etc/pf-nonexistent" });
  const viaA = await outcome("test_run", { command: [`A=${UP}/bin/rm`, "-rf", "/etc/pf-nonexistent"] });
  assert.equal(plain.block, true, JSON.stringify(plain));
  assert.equal(viaA.block, true, JSON.stringify(viaA));
  assert.doesNotMatch(viaA.out, /no-rule/, JSON.stringify(viaA));
  assert.equal(viaA.out, plain.out);
  const bashPush = await outcome("bash", { command: `${UP}/usr/bin/git push --force origin main` });
  const viaPush = await outcome("test_run", { command: [`A=${UP}/usr/bin/git`, "push", "--force", "origin", "main"] });
  assert.equal(viaPush.block, true, JSON.stringify(viaPush));
  assert.doesNotMatch(viaPush.out, /no-rule/, JSON.stringify(viaPush));
  assert.equal(bashPush.block, true, JSON.stringify(bashPush));
});
