// W5 through the real tool_call handler. The fake judge answers; no gated command is executed.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { readChildAsk, writeChildRuling } from "../childask.ts";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { gateLogFile } from "../gatelog.ts";
import { REPEAT_REFUSAL_ERROR } from "../launchwait.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { r11Rig } from "./_r11rig.ts";
import { mkTestTmp } from "./_tmpbase.ts";

type Reply = "refuse" | "unsure" | "clear" | "owner" | "invalid_verdict" | "timeout" | "provider_error" | "no_model";
type Route = { askDir: string; foremanSession?: string; launchId?: string };
const reason = "fixture judge reason";
const command = (n: number) => `git branch -D limit-topic-${n}`;
const push = "git push origin main";
const repeatStop = new RegExp(REPEAT_REFUSAL_ERROR);

function temporaryRoute(t: TestContext): Route {
  const askDir = mkTestTmp("pf-limit-ask-");
  t.after(() => fs.rmSync(askDir, { recursive: true, force: true }));
  return { askDir };
}

async function setup(t: TestContext, o: { child?: boolean; route?: Route; asksOff?: boolean; headless?: boolean; select?: (title: string, signal?: AbortSignal) => Promise<string | undefined> } = {}) {
  const saved = { binding: process.env[BINDINGS_ENV], exitCode: process.exitCode };
  if (o.child) process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-fixture", role: "builder", launchId: "fixture-run", workspace: "", kind: "first", ...o.route } });
  else delete process.env[BINDINGS_ENV];
  t.after(() => {
    if (saved.binding === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved.binding;
    process.exitCode = saved.exitCode ?? 0;
  });
  const state = { reply: "refuse" as Reply, judged: 0, titles: [] as string[] };
  const modelRegistry = {
    find: () => (state.reply === "no_model" ? undefined : { id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async () => {
      state.judged++;
      if (state.reply === "timeout") return new Promise<never>(() => undefined);
      if (state.reply === "provider_error") throw new Error("fixture provider error");
      const text = state.reply === "invalid_verdict" ? "not json" : JSON.stringify({ verdict: state.reply, ...(state.reply === "owner" ? { class: "data-loss" } : {}), reason });
      return { content: [{ type: "text", text }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const ui = {
    notify: () => undefined, setStatus: () => undefined, setWidget: () => undefined,
    select: (title: string, _options: string[], opts?: { signal?: AbortSignal }) => {
      state.titles.push(title);
      return o.select ? o.select(title, opts?.signal) : Promise.resolve("allow once");
    },
    input: async () => "fixture parent reason",
  };
  const abort = new AbortController();
  t.after(() => abort.abort());
  const config = { gate: { reviewTimeoutMs: 200, ...(o.asksOff ? { childAsk: "deny" } : {}) }, providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/builder" } } } } };
  const rig = await r11Rig(t, {}, { child: o.child, ctx: { ui, modelRegistry, signal: abort.signal, ...(o.headless ? { hasUI: false, mode: "print" } : {}) }, config });
  const bash = (line: string | number) => rig.call("bash", { command: typeof line === "number" ? command(line) : line });
  const denied = async (line: string | number) => {
    const result = await bash(line);
    assert.equal(result?.block, true, `expected a refusal for ${line}`);
    return String(result?.reason);
  };
  const log = () => fs.readFileSync(gateLogFile(rig.agentDir), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  const dialogRules = () => log().filter((l) => l.layer === "dialog").map((l) => l.rule);
  return { ...rig, state, bash, denied, log, dialogRules };
}

async function until<T>(check: () => T | undefined, what: string): Promise<T> {
  const end = performance.now() + 5000;
  do {
    const value = check();
    if (value !== undefined) return value;
    await sleep(10);
  } while (performance.now() < end);
  throw new Error(`expected ${what} within 5 seconds`);
}

/** Do not wait for the real deadline if the gate or fixture failed to open an ask. */
async function question<T>(route: Route, reply: Promise<T>, n = 1) {
  let settled = false;
  void reply.then(() => { settled = true; }, () => { settled = true; });
  return until(() => {
    const ask = readChildAsk(route.askDir);
    if (ask?.n === n) return ask;
    assert.equal(settled, false, `call finished without parent question ${n}`);
    return undefined;
  }, `parent question ${n}`);
}

function checkTitle(title: string, n: number, count: string) {
  assert.ok(title.includes(command(n)), title);
  assert.match(title, /judge refused (?:this|the) call/i);
  assert.ok(title.includes(count), title);
  assert.ok(title.includes(reason), title);
}

test("row limit: refuse and unsure count; the third asks once with the call, reason and count", async (t) => {
  const r = await setup(t);
  await r.denied(1);
  r.state.reply = "unsure";
  await r.denied(2);
  assert.deepEqual(r.dialogRules(), []);
  assert.equal(await r.bash(3), undefined);
  assert.deepEqual(r.dialogRules(), ["judge-limit-row"]);
  assert.deepEqual(r.events("dialog").map((e) => e.rule), ["judge-limit-row"]);
  checkTitle(r.state.titles[0], 3, "3 in a row");
  await r.denied(3); // Allow once did not cache the call.
  assert.equal(r.state.titles.length, 1);
});

test("an allowed call resets the row without asking", async (t) => {
  const r = await setup(t);
  await r.denied(1);
  await r.denied(2);
  assert.equal(await r.bash("git status"), undefined);
  await r.denied(3);
  await r.denied(4);
  assert.deepEqual(r.dialogRules(), []);
  assert.equal(await r.bash(5), undefined);
  checkTitle(r.state.titles[0], 5, "3 in a row");
});

for (const together of [false, true]) {
  test(together ? "both limits at once use the row rule" : "total limit: twenty refusals across judge clears use the total rule in log and trace", async (t) => {
    const r = await setup(t);
    for (let n = 1; n <= 19; n++) {
      r.state.reply = "refuse";
      await r.denied(n);
      if (!together || n <= 17) {
        r.state.reply = "clear";
        assert.equal(await r.bash(n + 50), undefined);
      }
    }
    assert.deepEqual(r.dialogRules(), []);
    r.state.reply = "refuse";
    assert.equal(await r.bash(20), undefined);
    const rule = together ? "judge-limit-row" : "judge-limit-total";
    assert.deepEqual(r.dialogRules(), [rule]);
    assert.deepEqual(r.events("dialog").map((e) => e.rule), [rule]);
    checkTitle(r.state.titles[0], 20, together ? "3 in a row" : "20 in total");
    assert.equal(await r.bash("git status"), undefined);
    await r.denied(21);
    assert.deepEqual(r.dialogRules(), [rule], "the total was reset as well");
  });
}

test("parallel refusals reserve one question before awaiting its answer", async (t) => {
  const releases: ((v: string) => void)[] = [];
  const r = await setup(t, { select: (_title, signal) => new Promise((resolve) => {
    releases.push(resolve);
    signal?.addEventListener("abort", () => resolve(undefined), { once: true });
  }) });
  await r.denied(1);
  await r.denied(2);
  let ended = 0;
  const parallel = [3, 4, 5].map(async (n) => { const result = await r.bash(n); ended++; return result; });
  try {
    await until(() => ended === 3 || releases.length > 1 || (ended === 2 && releases.length === 1) ? true : undefined, "parallel decisions at the open question");
    assert.equal(releases.length, 1);
    assert.equal(ended, 2);
  } finally {
    for (const release of releases) release("allow once");
  }
  assert.equal((await Promise.all(parallel)).filter((v) => v?.block).length, 2);
  assert.deepEqual(r.dialogRules(), ["judge-limit-row"]);
});

test("excluded third refusal followed by an allow resets the row", async (t) => {
  const r = await setup(t);
  await r.denied(1);
  await r.denied(2);
  assert.match(await r.denied(push), /permission judge refused/);
  assert.equal(await r.bash("git status"), undefined);
  await r.denied(3);
  await r.denied(4);
  assert.deepEqual(r.dialogRules(), []);
  assert.equal(await r.bash(5), undefined);
  checkTitle(r.state.titles[0], 5, "3 in a row");
});

const mixedWrite = "git remote remove fixture; echo x > $DIR/f";
const exclusions: [string, string, string, ...string[]][] = [
  ["push", push, "danger-git-push"],
  ["push as first of two labels", `${push}; ssh fixture uptime`, "danger-git-push", "danger-remote"],
  ["push as second label", `git branch -D fixture; ${push}`, "danger-git", "danger-git-push"],
  ["withheld delete alone", "find $TARGET -delete", "danger-delete-unknown-target"],
  ["withheld delete as first of two labels", "find $TARGET -delete; git branch -D fixture", "danger-delete-unknown-target", "danger-git"],
  ["withheld delete as second of two labels", "git remote remove fixture; find $TARGET -delete", "danger-git-config", "danger-delete-unknown-target"],
  ["withheld delete", "rm -rf $TARGET", "danger-delete-unknown-target", "danger-write-outside"],
  ["withheld delete as second label", "git remote remove fixture; rm -rf $TARGET", "danger-git-config", "danger-delete-unknown-target", "danger-write-outside"],
  ["withheld write alone", "chmod -R u+w $TARGET", "danger-unknown-write-target"],
  ["withheld write as first of two labels", "chmod -R u+w $TARGET; git branch -D fixture", "danger-unknown-write-target", "danger-git"],
  ["withheld write as second of two labels", "git remote remove fixture; chmod -R u+w $TARGET", "danger-git-config", "danger-unknown-write-target"],
  ["withheld write as second label", "git remote remove fixture; echo x > $TARGET", "danger-git-config", "danger-unknown-write-target", "danger-write-outside"],
  ["withheld write and second-label unreadable write", "echo x > $TARGET", "danger-unknown-write-target", "danger-write-outside"],
  ["child's unreadable write", "echo x > $DIR/f", "danger-write-outside"],
  ["child's mixed unreadable write as first label", "echo x > $DIR/f; git branch -D fixture", "danger-write-outside", "danger-git"],
  ["child's mixed unreadable write as second label", mixedWrite, "danger-git-config", "danger-write-outside"],
];
for (const [name, line, ...labels] of exclusions) {
  test(`excluded third refusal (${name}) never asks, but an eligible fourth does`, async (t) => {
    const route = temporaryRoute(t);
    const r = await setup(t, { child: true, route });
    const child = { child: true, builder: true };
    const out = gateEvaluate("bash", { command: line }, r.project, { env: (cwd) => baseFloorEnv(cwd, child), roots: () => ({ ...child, role: "builder", tmpAccess: false, worktree: r.project, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [] }) });
    assert.deepEqual(out.dangers, labels);
    await r.denied(1);
    await r.denied(2);
    const third = r.denied(line);
    let settled = false;
    void third.then(() => { settled = true; }, () => { settled = true; });
    const unexpected = await until(() => readChildAsk(route.askDir) ?? (settled ? null : undefined), "the third refusal or a parent question");
    if (unexpected) writeChildRuling(route.askDir, unexpected.n, { allow: false, reason: "unexpected question" });
    const refused = await third;
    assert.equal(unexpected, null, "excluded refusal opened a parent question");
    assert.match(refused, /Nobody is asked/);
    if (labels.includes("danger-write-outside") && labels.every((label) => label === "danger-write-outside" || label === "danger-unknown-write-target")) {
      assert.match(refused, /denied \(danger-write-outside\)/);
      assert.equal(r.log().at(-1)?.rule, "danger-write-outside");
    } else {
      assert.match(refused, /the permission judge refused it: fixture judge reason/);
      assert.equal(r.log().at(-1)?.rule, "judge:model");
      assert.equal(r.events("guard").at(-1)?.rule, `judge:${labels[0]}`);
    }
    assert.equal(r.state.judged, 3);
    assert.equal(readChildAsk(route.askDir), null);
    const fourth = r.bash(4);
    const ask = await question(route, fourth);
    assert.match(ask.cause, /4 in a row/);
    writeChildRuling(route.askDir, ask.n, { allow: true });
    assert.equal(await fourth, undefined);
  });
}

for (const kind of ["headless", "no binding route", "asks off", "gone route"] as const) {
  test(`${kind}: crossing the limit refuses as before, with no dialog`, async (t) => {
    const route = kind === "asks off" || kind === "gone route" ? temporaryRoute(t) : undefined;
    if (kind === "gone route") fs.rmSync(route!.askDir, { recursive: true });
    const r = await setup(t, { child: kind !== "headless", headless: kind === "headless", route, asksOff: kind === "asks off" });
    for (let n = 1; n <= 4; n++) assert.match(await r.denied(n), /permission judge refused.*Nobody is asked/);
    assert.deepEqual(r.dialogRules(), []);
    assert.deepEqual(r.state.titles, []);
    if (route) assert.equal(readChildAsk(route.askDir), null);
  });
}

test("helper repeat stop wins on the third judge refusal", async (t) => {
  const route = temporaryRoute(t);
  const r = await setup(t, { child: true, route });
  await r.denied(1);
  await r.denied(2);
  assert.match(await r.denied(1), repeatStop);
  assert.equal(readChildAsk(route.askDir), null);
  assert.deepEqual(r.dialogRules(), []);
});

test("two identical mixed child write refusals still stop under judge-refused", async (t) => {
  const route = temporaryRoute(t);
  const r = await setup(t, { child: true, route });
  const first = await r.denied(mixedWrite);
  assert.match(first, /the permission judge refused it/);
  assert.doesNotMatch(first, repeatStop);
  const second = await r.denied(mixedWrite);
  assert.match(second, repeatStop);
  assert.ok(second.endsWith(first), second);
  assert.equal(r.state.judged, 2);
  assert.equal(readChildAsk(route.askDir), null);
  assert.deepEqual(r.dialogRules(), []);
});

test("a helper starts at zero; a parent sees the limit question, and allow once retains the judge repeat-stop key", async (t) => {
  const parent = await setup(t);
  await parent.denied(1);
  await parent.denied(2);
  const launch = { agent: "builder", task: "fixture" };
  assert.equal((await parent.launch(launch)).res, undefined);
  const route = (launch as typeof launch & { extensionBindings: Record<string, Route> }).extensionBindings[BINDING_NS];
  assert.ok(route.askDir);
  const child = await setup(t, { child: true, route });
  await child.denied(1);
  await child.denied(2);
  assert.deepEqual(parent.state.titles, []);
  const crossing = child.bash(3);
  await question(route, crossing);
  await until(() => parent.state.titles[0], "the question in the parent's pane");
  assert.equal(await crossing, undefined);
  checkTitle(parent.state.titles[0], 3, "3 in a row");
  assert.match(parent.state.titles[0], /from the builder/);
  assert.deepEqual(child.dialogRules(), ["judge-limit-row"]);
  assert.match(await child.denied(3), repeatStop);
  assert.equal(parent.state.titles.length, 1);
});

test("a parent's denial at the limit counts under parent-deny, not judge-refused", async (t) => {
  const route = temporaryRoute(t);
  const r = await setup(t, { child: true, route });
  r.state.reply = "owner";
  const original = r.bash(3);
  writeChildRuling(route.askDir, (await question(route, original)).n, { allow: false, reason: "not this call" });
  assert.match(String((await original)?.reason), /denied by the parent: not this call/);
  r.state.reply = "refuse";
  await r.denied(1);
  await r.denied(2);
  const third = r.bash(3);
  const ask = await question(route, third, 2);
  writeChildRuling(route.askDir, ask.n, { allow: false, reason: "still no" });
  assert.match(String((await third)?.reason), repeatStop);
  assert.deepEqual(r.events("dialog").map((e) => e.decision), ["parent-deny", "parent-deny"]);
});

for (const short of [false, true]) {
  test(short ? "a helper limit ask for test_run keeps the original call deadline" : "a helper limit ask times out at 15 minutes without adding a refusal", async (t) => {
    const route = temporaryRoute(t);
    const r = await setup(t, { child: true, route });
    await r.denied(1);
    await r.denied(2);
    const now = Date.now();
    const pending = short ? r.call("test_run", { command: ["git", "branch", "-D", "limit-topic-3"] }) : r.bash(3);
    const ask = await question(route, pending);
    const expected = short ? 140_000 : 900_000;
    assert.ok(ask.deadline >= now + expected && ask.deadline <= Date.now() + expected, `unexpected deadline ${ask.deadline - now} ms`);
    const clock = t.mock.method(Date, "now", () => ask.deadline + 1);
    try {
      assert.match(String((await pending)?.reason), short ? /not answered within 150 s/ : /no answer in 15 minutes/);
    } finally {
      clock.mock.restore();
    }
    assert.equal(r.events("dialog").at(-1)?.decision, "parent-timeout");
    await r.denied(4);
    await r.denied(5);
    assert.equal(readChildAsk(route.askDir)?.n, 1);
    const next = r.bash(6);
    const fresh = await question(route, next, 2);
    writeChildRuling(route.askDir, fresh.n, { allow: false, reason: "first parent denial" });
    assert.match(String((await next)?.reason), /denied by the parent: first parent denial/);
  });
}

for (const failure of ["timeout", "invalid_verdict", "provider_error", "no_model"] as const) {
  test(`${failure} neither counts nor resets a pending row`, async (t) => {
    const r = await setup(t);
    await r.denied(1);
    await r.denied(2);
    r.state.reply = failure;
    await r.denied(3);
    assert.equal(r.log().at(-1)?.rule, `judge:${failure}`);
    assert.deepEqual(r.dialogRules(), []);
    r.state.reply = "refuse";
    assert.equal(await r.bash(4), undefined);
    checkTitle(r.state.titles[0], 4, "3 in a row");
  });
}

for (const lifecycle of ["reload", "resume", "fork", "new"] as const) {
  test(`${lifecycle} starts the row and total at zero`, async (t) => {
    const r = await setup(t);
    for (let n = 1; n <= 19; n++) {
      await r.denied(n);
      if (n < 18) assert.equal(await r.bash("git status"), undefined);
    }
    await r.fire("session_shutdown", { reason: lifecycle });
    if (lifecycle === "fork" || lifecycle === "new") r.ctx.sessionManager.getSessionId = () => `${r.sessionId}-${lifecycle}`;
    await r.fire("session_start", { reason: lifecycle });
    await r.denied(20);
    await r.denied(21);
    assert.equal(r.state.titles.length, 0);
    assert.equal(await r.bash(22), undefined);
    checkTitle(r.state.titles[0], 22, "3 in a row");
  });
}

test("a fixed floor never reaches the judge's refusal limit", async (t) => {
  const r = await setup(t);
  await r.denied(1);
  await r.denied(2);
  await r.denied(push); // Reached the limit, but the next eligible call is still owed the question.
  const fixed = await r.call("read", { path: path.join(r.agentDir, "auth.json") });
  assert.match(String(fixed?.reason), /permission floor \(secret-path\)/);
  assert.equal(r.state.judged, 3);
  assert.deepEqual(r.dialogRules(), []);
  assert.equal(await r.bash(4), undefined);
  checkTitle(r.state.titles[0], 4, "4 in a row");
});

test("deny and stop at the limit latches the normal owner stop", async (t) => {
  const r = await setup(t, { select: async () => "deny and stop" });
  await r.denied(1);
  await r.denied(2);
  assert.match(await r.denied(3), /user, who asked you to stop/);
  assert.match(await r.denied(4), /user, who asked you to stop/);
  assert.equal(r.state.judged, 3);
  assert.equal(r.state.titles.length, 1);
});
