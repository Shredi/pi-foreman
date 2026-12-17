import { afterEach, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { BridgeIsolation, isolationDir } from "../bridgeiso.ts";
import { liveReplayApi } from "../warmwire.ts";
import { r11Rig } from "./_r11rig.ts";

const slotKeys = [Symbol.for("pi-foreman.bridgeIso.saved"), Symbol.for("pi-foreman.bridgeIso.prepWarning")];
const slots = globalThis as Record<symbol, unknown>;
const env = () => process.env.CLAUDE_CONFIG_DIR;
let priorEnv: string | undefined;
let priorSlots: unknown[];
beforeEach(() => {
  priorEnv = env();
  priorSlots = slotKeys.map((key) => slots[key]);
  for (const key of slotKeys) delete slots[key];
  delete process.env.CLAUDE_CONFIG_DIR;
});
afterEach(() => {
  if (priorEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = priorEnv;
  slotKeys.forEach((key, i) => { if (priorSlots[i] === undefined) delete slots[key]; else slots[key] = priorSlots[i]; });
});

type Command = { handler(args: string, ctx: unknown): Promise<void> };
const bridge = { provider: "claude-bridge", id: "bridge-test" };
const session = { provider: "fake", id: "session" };
const warmMs = 55 * 60_000;

async function warmRig(t: TestContext) {
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  const registry = new ModelRegistry(runtime);
  runtime.registerVirtualModel({ provider: "router", id: "auto", name: "auto", input: ["text"], contextWindow: 100_000, maxTokens: 4000, route: () => ({ model: registry.find(bridge.provider, bridge.id)!, thinkingLevel: "off" }) });
  const model = registry.find("router", "auto");
  assert.ok(model);
  const find = registry.find.bind(registry);
  registry.find = (p, id) => p === model.provider && id === model.id ? { ...model, cost: { input: 5, output: 10, cacheRead: 0.1, cacheWrite: 5 } } : find(p, id);
  const commands = new Map<string, Command>();
  const notes: string[] = [];
  const r = await r11Rig(t, {}, {
    config: { providers: { router: { cache: { ttlSeconds: 3600, billing: "token", keepalive: { enabled: true }, warmCompact: false } } } },
    ctx: { model, modelRegistry: registry, hasPendingMessages: () => false, ui: { confirm: async () => true, notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {}, select: async () => undefined } },
    piExtra: { registerCommand: (n: string, c: Command) => commands.set(n, c) },
  });
  await r.fire("resources_discover", { reason: "startup" });
  assert.equal(env(), undefined);
  const host = path.join(r.agentDir, "host-config");
  process.env.CLAUDE_CONFIG_DIR = host;
  const seen: (string | undefined)[] = [];
  const registerBridge = () => {
    const core = createFauxCore({ provider: bridge.provider, models: [{ id: bridge.id, reasoning: false }] });
    core.setResponses([fauxAssistantMessage(fauxText("ok")), fauxAssistantMessage(fauxText("ok"))]);
    runtime.registerProvider(bridge.provider, {
      api: core.api, baseUrl: "http://127.0.0.1:1", apiKey: "fixture",
      models: core.models.map((m) => ({ id: m.id, name: m.id, api: m.api, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 100_000, maxTokens: 4000 })),
      streamSimple(...args) { assert.equal(args[0].provider, bridge.provider); seen.push(env()); return core.streamSimple(...args); },
    });
  };
  return { ...r, host, seen, notes, registerBridge, dir: isolationDir(r.agentDir), doctorWarm: () => commands.get("foreman")!.handler("doctor warm", r.ctx) };
}

test("liveReplayApi accepts callers without a dispatch hook", async () => {
  const pi = { getThinkingLevel: () => "off" as const, getSettings: () => { throw new Error("not used by replay"); } };
  const api = await liveReplayApi({ pi, hidden: () => ["hidden_tool"] }, {} as never);
  assert.equal(api.thinkingLevel(), "off");
  assert.deepEqual(api.hidden?.(), ["hidden_tool"]);
});

test("I1: both doctor warm requests isolate a virtual model routed to a late bridge", async (t) => {
  const r = await warmRig(t);
  r.registerBridge();
  assert.equal(env(), r.host);
  await r.doctorWarm();
  assert.equal(r.seen.length, 2, JSON.stringify(r.notes));
  assert.deepEqual(r.seen, [r.dir, r.dir]);
});

test("I1: idle replay isolates a virtual model routed to a bridge registered after capture", async (t) => {
  const r = await warmRig(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await r.fire("agent_start", {});
  await r.fire("context_with_system", { messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() }] });
  const reply = { role: "assistant", provider: "router", model: "auto", usage: { input: 1000 }, stopReason: "stop", content: [], timestamp: Date.now() };
  await r.fire("message_end", { message: reply });
  await r.fire("turn_end", { message: reply });
  await r.fire("agent_settled", {});
  r.registerBridge();
  assert.equal(env(), r.host);
  t.mock.timers.tick(warmMs);
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(r.seen, [r.dir], JSON.stringify(r.events("keepalive")));
});

for (const [hook, event] of [
  ["context_with_system", { messages: [] }],
  ["session_before_compact", { reason: "manual" }],
  ["session_before_tree", { preparation: { userWantsSummary: true, entriesToSummarize: [{}] } }],
] as const) {
  test(`I1: ${hook} ensures isolation even when the bridge registered after startup and turn start`, async (t) => {
    const r = await warmRig(t);
    await r.fire("before_agent_start", { prompt: "hello", systemPrompt: "fixture", systemPromptOptions: { sections: {} } });
    r.registerBridge();
    assert.equal(env(), r.host);
    await r.fire(hook, event);
    assert.equal(env(), r.dir);
  });
}

test("I2: a directory link cannot expose the host folder to the judge and doctor refuses it", async (t) => {
  const commands = new Map<string, Command>();
  const notes: string[] = [];
  const seen: (string | undefined)[] = [];
  let present = false;
  const registry = {
    getAll: () => present ? [session, bridge] : [session],
    find: (p: string, id: string) => registry.getAll().find((m) => m.provider === p && m.id === id),
    getProviderAuthStatus: () => ({ configured: true }),
    complete: async () => { seen.push(env()); return { content: [{ type: "text", text: '{"verdict":"clear","reason":"fixture"}' }], stopReason: "stop" }; },
  };
  const r = await r11Rig(t, {}, {
    config: { providers: { fake: { roles: { review: { model: `${bridge.provider}/${bridge.id}` } } } } },
    ctx: { model: session, modelRegistry: registry, ui: { confirm: async () => false, notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {}, select: async () => undefined } },
    piExtra: { registerCommand: (n: string, c: Command) => commands.set(n, c) },
    deps: { piVersion: async () => "1.2.0" },
  });
  const host = path.join(r.agentDir, "host-config");
  fs.mkdirSync(host, { mode: 0o755 });
  const mode = fs.statSync(host).mode;
  process.env.CLAUDE_CONFIG_DIR = host;
  const dir = isolationDir(r.agentDir);
  if (process.platform === "win32") fs.symlinkSync(host, dir, "junction");
  else fs.symlinkSync(host, dir);
  present = true;
  await r.fire("resources_discover", { reason: "startup" });
  await r.call("bash", { command: "somecmd --flag" });
  await commands.get("foreman")!.handler("doctor", r.ctx);
  const fix = `remove the link at ${dir} (it points elsewhere), then restart Pi`;
  assert.deepEqual({ calls: seen, mode: fs.statSync(host).mode, warnings: notes.filter((n) => n.includes("could not prepare") && n.includes(fix)).length, doctorFail: notes.at(-1)!.split("\n").some((line) => line.startsWith("FAIL bridge isolation folder") && line.includes(fix)), doctorOK: /^OK   bridge (?:isolation|login)/m.test(notes.at(-1)!) }, { calls: [], mode, warnings: 1, doctorFail: true, doctorOK: false });
  assert.ok(path.isAbsolute(env()!));
  assert.ok(fs.statSync(path.dirname(env()!)).isFile());
  assert.throws(() => fs.mkdirSync(env()!, { recursive: true }));
  new BridgeIsolation().set(process.env, r.agentDir, false);
  assert.equal(env(), host, "explicit false after reload restores the saved host value");
});
