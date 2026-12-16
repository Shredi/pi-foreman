import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig, RIG_PERMISSIONS } from "./_r11rig.ts";
import { Classifier, type ClassifierCtx, type JudgeCall } from "../classifier.ts";
import { BINDING_NS, BINDINGS_ENV } from "../usage.ts";

const config = { providers: {
  fake: { roles: { review: { model: "m" } } },
  alt: { roles: { review: { model: "m" } } },
  switched: { roles: { review: { model: "fake/other" } } },
} };
const command = "git branch -D old-topic";
const providerText = "ECONNRESET provider-fragment";
const judgeCall: JudgeCall = { tool: "bash", payload: command, reason: "danger-git", kind: "child", role: "builder", cwd: "/w", worktree: "/w", defaultBranch: "main" };

for (const [label, complete, expected, message] of [
  ["thrown", () => { throw new Error(providerText); }, `provider_error:${providerText}`, providerText],
  ["error reply", () => ({ stopReason: "error", errorMessage: providerText }), `provider_error:${providerText}`, providerText],
  ["error reply without text", () => ({ stopReason: "error" }), "provider_error:error", ""],
  ["missing reply", () => undefined, "no reply", ""],
] as const) {
  test(`classifier reports ${label} once without altering the refusal`, async () => {
    const notices: unknown[] = [];
    let calls = 0;
    const ctx: ClassifierCtx = {
      config, provider: "fake", registry: { find: () => ({}), complete: async () => { calls++; return complete(); } } as never,
      onProviderError: (failure: unknown) => { notices.push(failure); throw new Error("UI unavailable"); },
    };
    const result = await new Classifier().judge(judgeCall, ctx);
    assert.deepEqual([result.clear, !result.clear && result.cause, result.reason, calls], [false, "provider_error", expected, 1]);
    assert.deepEqual(notices, [{ provider: "fake", modelId: "m", message }]);
  });
}

test("classifier does not report abort, timeout or missing model; timeout still retries once", async () => {
  for (const [label, expectedCalls, cause] of [["aborted", 1, "provider_error"], ["signal", 1, "provider_error"], ["timeout", 2, "timeout"], ["missing", 0, "no_model"]] as const) {
    const ac = new AbortController();
    const notices: unknown[] = [];
    const retries: string[] = [];
    let calls = 0;
    const result = await new Classifier().judge(judgeCall, {
      config, provider: "fake", timeoutMs: 5, signal: ac.signal,
      onRetry: (r) => retries.push(r), onProviderError: (failure: unknown) => notices.push(failure),
      registry: { find: () => label === "missing" ? undefined : {}, complete: async () => {
        calls++;
        if (label === "signal") { ac.abort(); throw new Error(providerText); }
        if (label === "timeout") return new Promise<never>(() => undefined);
        return { stopReason: "aborted" };
      } } as never,
    });
    assert.deepEqual([result.clear, !result.clear && result.cause, calls], [false, cause, expectedCalls], label);
    assert.deepEqual(notices, [], label);
    assert.deepEqual(retries, label === "timeout" ? ["timeout"] : [], label);
  }
});

test("categories and warning text never quote a provider, command or request fragment", async () => {
  const { outageCategory, judgeOutageText } = await import("../judgeoutage.ts");
  for (const [message, category, words] of [
    ["429 … weekly limit", "limit", "usage limit reached"],
    [`${providerText} ${command} PRIVATE_REQUEST`, "network", "network error"],
    ["401 unauthorized", "login", "login failed"],
    ["413 request too large", "too-large", "request too large"],
    ["", "unknown", "unknown provider error"],
    ["unexpected vendor reply", "unknown", "unknown provider error"],
  ] as const) {
    assert.equal(outageCategory(message), category);
    const text = judgeOutageText({ provider: "fake", modelId: "m\n\x1b", category, helper: { role: "build\r", launchId: "x".repeat(45) } });
    assert.ok(text.startsWith(`Helper build (launch ${"x".repeat(40)}): pi-foreman: the permission judge model "fake/m" fails (${words}).`));
    assert.doesNotMatch(text, /ECONNRESET|provider-fragment|old-topic|PRIVATE_REQUEST|[\r\n]/);
  }
  assert.equal(outageCategory("401 network quota context window"), "login");
  assert.equal(outageCategory("429 network request too large"), "limit");
  assert.equal(outageCategory("context window websocket"), "too-large");
});

async function rig(t: TestContext, opts: { helper?: boolean; hasUI?: boolean; childPane?: boolean; noAsk?: boolean; protected?: boolean; launchId?: string } = {}) {
  const notes: { text: string; level: string }[] = [];
  const sent: unknown[] = [];
  const requests: string[] = [];
  const ac = new AbortController();
  const signal = { current: ac, abortOnReply: false };
  const ui = { notify: (text: string, level: string) => notes.push({ text, level }), setStatus: () => undefined, setWidget: () => undefined };
  const binding = { [BINDING_NS]: { foremanSession: "owner-session", workspace: process.cwd(), role: "builder", launchId: opts.launchId ?? "launch-1", kind: "first", model: null, ...(opts.noAsk ? { noAsk: "deny" } : {}) } };
  const saved = process.env[BINDINGS_ENV];
  if (opts.helper || opts.childPane) process.env[BINDINGS_ENV] = JSON.stringify(binding);
  let r;
  try {
    r = await r11Rig(t, {}, {
      child: opts.helper, config: { ...config, ...(opts.noAsk ? { gate: { childAsk: "deny" } } : {}) },
      ctx: { ui, hasUI: opts.hasUI ?? true, signal: ac.signal,
        ...(opts.protected ? { [RIG_PERMISSIONS]: { protected: [{ host: "prod-db", note: "production" }] } } : {}),
        modelRegistry: { getProviderAuthStatus: () => ({ configured: false }), find: () => ({ id: "m" }), complete: async (_m: never, req: { messages: { content: string }[] }) => {
          requests.push(req.messages[0].content);
          if (signal.abortOnReply) signal.current.abort();
          throw new Error(providerText);
        } },
      }, piExtra: { sendMessage: (m: unknown) => sent.push(m) },
    });
  } finally {
    if (saved === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = saved;
  }
  if (opts.childPane) r.handoff("child-pane", "child");
  return { ...r, outages: () => notes.filter(({ text }) => text.includes("the permission judge model \"")), sent, requests,
    folder: (id = r.sessionId) => path.join(r.agentDir, "pi-foreman", "state", "judge-outage", id),
    judge: () => r.call("bash", { command }), signal,
    newSignal: () => { signal.current = new AbortController(); (r.ctx as { signal?: AbortSignal }).signal = signal.current.signal; },
  };
}

const refusal = `pi-foreman: refused: the permission judge failed: provider_error:${providerText} Nobody is asked. Rewrite the call (split it, use a tool, use paths the gate can read) or report it to the foreman.`;

test("judge failures still refuse and warn the pane once per exact provider/model without a model message", async (t) => {
  const r = await rig(t);
  for (let i = 0; i < 2; i++) assert.deepEqual(await r.judge(), { block: true, reason: refusal });
  const [notice, ...rest] = r.outages();
  assert.equal(rest.length, 0);
  assert.equal(notice?.level, "warning");
  assert.match(notice.text, /fake\/m.*network error.*roles\.review\.model.*restart the session.*switch to a provider/);
  assert.doesNotMatch(notice.text, /ECONNRESET|provider-fragment|old-topic/);
  assert.ok(r.requests.every((req) => !notice.text.includes(req)));
  assert.deepEqual(r.sent, []);
  r.setModel({ provider: "alt", id: "foreman" });
  assert.deepEqual(await r.judge(), { block: true, reason: refusal });
  assert.equal(r.outages().length, 2);
  assert.match(r.outages()[1].text, /alt\/m/);
  r.setModel({ provider: "switched", id: "foreman" });
  assert.deepEqual(await r.judge(), { block: true, reason: refusal });
  assert.equal(r.outages().length, 3);
  assert.match(r.outages()[2].text, /fake\/other/);
});

test("Esc during a protected check gives no notice; a later non-cancelled check does", async (t) => {
  const r = await rig(t, { protected: true });
  const check = () => r.call("bash", { command: "ssh prod-db vendorctl status" });
  r.signal.abortOnReply = true;
  const cancelled = await check();
  assert.match(cancelled?.reason ?? "", /is protected and the check did not allow this call \(provider_error\)/);
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.outages(), []);
  r.signal.abortOnReply = false;
  r.newSignal();
  assert.deepEqual(await check(), cancelled);
  assert.equal(r.requests.length, 2);
  assert.equal(r.outages().length, 1);
  assert.deepEqual(r.sent, []);
});

const rec = { provider: "fake", modelId: "m", category: "limit", role: "builder", launchId: "launch-1", at: 123 };
function drop(dir: string, name = "rec-test.json", data = JSON.stringify(rec)): string {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  fs.writeFileSync(f, data);
  return f;
}

test("shutdown stops scanning; reload and resume preserve dedupe and replay queued records; quit removes the folder", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const r = await rig(t);
  await r.judge();
  const dir = r.folder();
  assert.match(fs.readdirSync(dir).join(), /^shown-[a-f0-9]{16}$/);
  for (const reason of ["reload", "resume"]) {
    await r.fire("session_shutdown", { reason });
    assert.ok(fs.existsSync(dir));
    const queued = drop(dir, "rec-away.json", JSON.stringify({ ...rec, modelId: `away-${reason}` }));
    t.mock.timers.tick(5000);
    assert.ok(fs.existsSync(queued), "the stopped scanner must not take the record");
    await r.fire("session_start", { reason });
    const previous = r.outages().length;
    await r.judge();
    assert.equal(r.outages().length, previous);
    t.mock.timers.tick(5000);
    assert.equal(r.outages().length, previous + 1);
    assert.match(r.outages().at(-1)!.text, new RegExp(`away-${reason}`));
    assert.ok(!fs.existsSync(queued));
  }
  await r.fire("session_shutdown", { reason: "quit" });
  assert.ok(!fs.existsSync(dir));
});

for (const noAsk of [false, true]) {
  test(`helper writes only one six-field parent record per model${noAsk ? " with childAsk deny" : ""}`, async (t) => {
    const launchId = noAsk ? "launch-deny" : "launch-1";
    const r = await rig(t, { helper: true, hasUI: false, noAsk, launchId });
    await r.judge();
    const dir = r.folder("owner-session");
    const names = fs.readdirSync(dir);
    assert.equal(names.length, 1);
    assert.match(names[0], new RegExp(`^rec-[a-f0-9]{16}-${launchId}\\.json$`));
    const file = path.join(dir, names[0]);
    const text = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    assert.deepEqual(parsed, { ...rec, launchId, category: "network", at: parsed.at });
    assert.equal(typeof parsed.at, "number");
    assert.doesNotMatch(text, /ECONNRESET|provider-fragment|old-topic/);
    fs.unlinkSync(file); // the parent may have already consumed the first report
    await r.judge();
    assert.equal(r.requests.length, 2);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test("a helper does not resend a record after an adapter reload in the same process", async (t) => {
  const opts = { helper: true, hasUI: false, launchId: "launch-reload" };
  const first = await rig(t, opts);
  await first.judge();
  assert.equal(fs.readdirSync(first.folder("owner-session")).length, 1);
  await first.fire("session_shutdown", { reason: "reload" });
  const reloaded = await rig(t, opts);
  await reloaded.judge();
  assert.equal(reloaded.requests.length, 1);
  assert.ok(!fs.existsSync(reloaded.folder("owner-session")));
});

test("a child session with its own pane warns there and does not send its parent a record", async (t) => {
  const r = await rig(t, { childPane: true });
  await r.judge();
  assert.equal(r.outages().length, 1);
  assert.ok(!fs.existsSync(r.folder("owner-session")));
});

for (const ownFirst of [false, true]) {
  test(`parent scanner dedupes ${ownFirst ? "own then helper" : "helper then own"} and ignores invalid records`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const r = await rig(t);
    if (ownFirst) await r.judge();
    const dir = r.folder();
    for (const [name, data] of Object.entries({ malformed: "{", category: JSON.stringify({ ...rec, category: "other" }), types: JSON.stringify({ ...rec, at: "123" }), oversized: JSON.stringify({ ...rec, modelId: "x".repeat(4100) }) })) {
      drop(dir, `rec-${name}.json`, data);
    }
    const file = drop(dir);
    t.mock.timers.tick(4999);
    assert.equal(r.outages().length, ownFirst ? 1 : 0);
    t.mock.timers.tick(1);
    assert.equal(r.outages().length, 1);
    assert.match(r.outages()[0].text, ownFirst ? /network error/ : /^Helper builder \(launch launch-1\): .*usage limit reached/);
    assert.ok(!fs.existsSync(file));
    drop(dir);
    t.mock.timers.tick(5000);
    assert.ok(!fs.existsSync(file));
    if (!ownFirst) await r.judge();
    assert.equal(r.outages().length, 1);
    assert.deepEqual(r.sent, []);
  });
}

test("headless parent does not consume records or show a warning", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const r = await rig(t, { hasUI: false });
  const file = drop(r.folder());
  t.mock.timers.tick(5000);
  await r.judge();
  assert.equal(r.requests.length, 1);
  assert.ok(fs.existsSync(file));
  assert.deepEqual(r.outages(), []);
});
