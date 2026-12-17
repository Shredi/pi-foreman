import { afterEach, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { r11Rig, RIG_PERMISSIONS } from "./_r11rig.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { trackedTmp, waitQuiet } from "./_tmpbase.ts";
import coreAdapter from "../index.ts";
import { Classifier } from "../classifier.ts";
import { LOAD_ORDER_NOTICE, bridgeConfigured, isolationDir, loadOrderNotice, readSettingsPackages } from "../bridgeiso.ts";
import { bridgeLines } from "../doctorlines.ts";

const slotKeys = [Symbol.for("pi-foreman.bridgeIso.saved"), Symbol.for("pi-foreman.bridgeIso.prepWarning")];
const slots = globalThis as Record<symbol, unknown>;
const env = () => process.env.CLAUDE_CONFIG_DIR;
let savedHost: string | undefined;
let savedSlots: (PropertyDescriptor | undefined)[];
beforeEach(() => {
  savedHost = env();
  savedSlots = slotKeys.map((key) => Object.getOwnPropertyDescriptor(slots, key));
  for (const key of slotKeys) delete slots[key];
  delete process.env.CLAUDE_CONFIG_DIR;
});
afterEach(() => {
  if (savedHost === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedHost;
  slotKeys.forEach((key, i) => {
    const desc = savedSlots[i];
    if (desc) Object.defineProperty(slots, key, desc);
    else delete slots[key];
  });
});

const openai = { provider: "openai", id: "session" };
const bridge = { provider: "claude-bridge", id: "judge" };
const review = { providers: { openai: { roles: { review: { model: "claude-bridge/judge" } } } } };
const permissionCall = { command: "somecmd --flag" };

function fakeRegistry(installed = false, protectedReply = false) {
  let present = installed;
  const calls: (string | undefined)[] = [];
  const registry = {
    getAll: () => (present ? [openai, bridge] : [openai]),
    find: (provider: string, id: string) => [openai, ...(present ? [bridge] : [])].find((m) => m.provider === provider && m.id === id),
    getProviderAuthStatus: () => ({ configured: true }),
    complete: async () => {
      calls.push(env());
      const reply = protectedReply ? { verdict: "allow", effect: "read", confidence: "high", reason: "only reads" } : { verdict: "clear", reason: "test fixture" };
      return { content: [{ type: "text" as const, text: JSON.stringify(reply) }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  return { registry, calls, setPresent: (on: boolean) => { present = on; } };
}

type Command = { handler: (args: string, ctx: unknown) => Promise<void> };
function notices() {
  const notes: string[] = [];
  return { notes, ui: { notify: (text: string) => void notes.push(text), confirm: async () => false, select: async () => undefined, setStatus: () => undefined, setWidget: () => undefined } };
}

async function rig(t: TestContext, opts: { installed?: boolean; setting?: boolean; provider?: typeof openai; child?: boolean; protected?: boolean; deps?: Record<string, unknown> } = {}) {
  const reg = fakeRegistry(opts.installed, opts.protected);
  const { notes, ui } = notices();
  const commands = new Map<string, Command>();
  const r = await r11Rig(t, {}, {
    ctx: { modelRegistry: reg.registry, model: opts.provider ?? openai, ui, ...(opts.protected ? { [RIG_PERMISSIONS]: { protected: [{ host: "prod-db" }] } } : {}) },
    config: { ...review, ...(opts.setting === undefined ? {} : { bridge: { isolateClaudeConfig: opts.setting } }) },
    child: opts.child,
    deps: { piVersion: async () => "1.2.0", ...opts.deps },
    piExtra: { registerCommand: (n: string, c: Command) => void commands.set(n, c) },
  });
  const command = (n: string, args: string) => commands.get(n)!.handler(args, r.ctx);
  return { ...r, ...reg, dir: isolationDir(r.agentDir), notes, command, doctor: async () => { await command("foreman", "doctor"); return notes.at(-1)!; } };
}

for (const [label, opts, isolated] of [
  ["installed", { installed: true }, true],
  ["absent", {}, false],
  ["explicitly off", { installed: true, setting: false }, false],
] as const) {
  test(`T5: non-bridge session with bridge ${label}`, async (t) => {
    const r = await rig(t, opts);
    assert.equal(env(), isolated ? r.dir : undefined);
    await r.fire("model_select", { model: { ...openai, id: "other" }, source: "set" });
    assert.equal(env(), isolated ? r.dir : undefined);
  });
}

test("T6a: classifier invokes beforeModelCall with the target provider before complete", async () => {
  const order: string[] = [];
  const reg = fakeRegistry(true);
  await new Classifier().judge({ tool: "bash", payload: "somecmd --flag", reason: "test", kind: "owner", role: "foreman", cwd: ".", worktree: ".", defaultBranch: "main" }, {
    registry: { ...reg.registry, complete: () => { order.push("complete"); return reg.registry.complete(); } } as never,
    config: review,
    provider: openai.provider,
    beforeModelCall: (p: string) => void order.push(p),
  });
  assert.deepEqual(order, [bridge.provider, "complete"]);
});

test("T6b: late bridge permission judge sees isolation inside complete", async (t) => {
  const r = await rig(t);
  assert.equal(env(), undefined);
  r.setPresent(true);
  await r.call("bash", permissionCall);
  assert.deepEqual(r.calls, [r.dir]);
});

test("T6c: late bridge protected judge sees isolation inside complete", async (t) => {
  const r = await rig(t, { protected: true });
  assert.equal(env(), undefined);
  r.setPresent(true);
  await r.call("bash", { command: "ssh prod-db uptime" });
  assert.equal(r.events("protected_check").length, 1);
  assert.equal(r.calls[0], r.dir);
});

test("T6d: registered judge-bench command isolates a late bridge", async (t) => {
  const r = await rig(t);
  assert.equal(env(), undefined);
  r.setPresent(true);
  const previous = process.env.FOREMAN_OUT;
  process.env.FOREMAN_OUT = r.agentDir;
  try {
    await r.command("judge-bench", "--model claude-bridge/judge --limit 1");
  } finally {
    if (previous === undefined) delete process.env.FOREMAN_OUT;
    else process.env.FOREMAN_OUT = previous;
  }
  assert.ok(r.calls.length > 0);
  assert.deepEqual([...new Set(r.calls)], [r.dir]);
});

for (const [label, hook, event] of [
  ["T6e", "before_agent_start", { messageType: "user", systemPrompt: "", systemPromptOptions: { sections: {} } }],
  ["T6f", "resources_discover", {}],
] as const) {
  test(`${label}: ${hook} catches late bridge registration`, async (t) => {
    const r = await rig(t);
    assert.equal(env(), undefined);
    r.setPresent(true);
    assert.ok(r.handlersOf(hook).length > 0);
    const result = await r.fire(hook, event);
    if (hook === "resources_discover") assert.equal(result, undefined);
    assert.equal(env(), r.dir);
  });
}

type Handler = (event: unknown, ctx: unknown) => unknown;
async function manualSession(opts: { agentDir: string; project: string; trusted?: boolean; child?: boolean; reload?: boolean; registry: ReturnType<typeof fakeRegistry>["registry"]; laterStart?: Handler }, check: (doctor: () => Promise<string>, startupNotes: readonly string[]) => void | Promise<void>) {
  const { agentDir, project } = opts;
  const keys = ["PI_CODING_AGENT_DIR", "PI_SUBAGENT_CHILD"];
  const saved = keys.map((k) => process.env[k]);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (opts.child) process.env.PI_SUBAGENT_CHILD = "1";
  else delete process.env.PI_SUBAGENT_CHILD;
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Command>();
  const pi = {
    on: (n: string, h: Handler) => void handlers.set(n, [...(handlers.get(n) ?? []), h]),
    registerCommand: (n: string, c: Command) => void commands.set(n, c),
    registerTool: () => undefined, getActiveTools: () => [], getAllTools: () => [],
    setActiveTools: () => undefined, setModel: async () => true, setThinkingLevel: () => undefined, sendMessage: () => undefined,
  };
  const { notes, ui } = notices();
  const ctx = {
    sessionManager: { getSessionId: () => "bridge-manual-start", getSessionFile: () => undefined },
    cwd: project, model: opts.child ? bridge : openai, mode: "print", hasUI: false,
    isProjectTrusted: () => opts.trusted ?? false, modelRegistry: opts.registry, ui,
  };
  try {
    coreAdapter(pi as never, { spawner: probeSpawner() });
    if (opts.laterStart) pi.on("session_start", opts.laterStart);
    for (const h of handlers.get("session_start")!) await h({ reason: opts.reload ? "reload" : "startup" }, ctx);
    await check(async () => { await commands.get("foreman")!.handler("doctor", ctx); return notes.at(-1)!; }, notes.slice());
  } finally {
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    await waitQuiet(path.join(agentDir, "pi-foreman", "state"));
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  }
}

function doctorPackageFixture(projectPackages: unknown[]) {
  const root = trackedTmp("pf-doctor-packages-");
  const agentDir = path.join(root, "agent");
  const project = path.join(root, "project");
  const projectBase = path.join(project, ".pi");
  fs.mkdirSync(projectBase, { recursive: true });
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ radar: { openPrs: { enabled: false } }, presence: { enabled: false } }));
  fs.writeFileSync(path.join(agentDir, "settings.json"), '\uFEFF{"packages":["npm:pi-foreman"]}');
  fs.writeFileSync(path.join(projectBase, "settings.json"), "\uFEFF" + JSON.stringify({ packages: projectPackages }));
  return { agentDir, project, projectBase };
}

const bridgeFirst = /^FAIL pi-claude-bridge loads before pi-foreman/m;
const intercomFiltered = /^INFO pi-intercom bundled but disabled by a package filter/m;
const intercomFilter = { source: "npm:pi-foreman", extensions: ["!node_modules/pi-intercom/**"], skills: ["!node_modules/pi-intercom/**"] };

for (const trusted of [true, false]) {
  test(`BOM package order agrees between startup and /foreman doctor (trusted=${trusted})`, async () => {
    const packages = ["npm:pi-claude-bridge"];
    const fixture = doctorPackageFixture(packages);
    assert.deepEqual(readSettingsPackages(fixture.projectBase), packages);
    assert.deepEqual(readSettingsPackages(fixture.agentDir), ["npm:pi-foreman"]);
    assert.equal(bridgeConfigured(fixture.project, fixture.agentDir, process.cwd(), trusted), trusted);
    await manualSession({ ...fixture, trusted, registry: fakeRegistry().registry }, async (doctor, startup) => {
      assert.equal(startup.includes(LOAD_ORDER_NOTICE), trusted);
      assert.equal(bridgeFirst.test(await doctor()), trusted);
    });
  });

  test(`/foreman doctor applies a BOM project's intercom package filter only when trusted (trusted=${trusted})`, async () => {
    const fixture = doctorPackageFixture([intercomFilter]);
    // Keep the user list plain to isolate the project trust regression.
    fs.writeFileSync(path.join(fixture.agentDir, "settings.json"), '{"packages":["npm:pi-foreman"]}');
    await manualSession({ ...fixture, trusted, registry: fakeRegistry().registry }, async (doctor) => {
      const output = await doctor();
      if (trusted) assert.match(output, intercomFiltered);
      else assert.doesNotMatch(output, intercomFiltered);
    });
  });
}

test("loadOrderNotice permits the original three-argument call and checks declared project order", () => {
  const { project, agentDir } = doctorPackageFixture(["npm:pi-claude-bridge"]);
  assert.equal(loadOrderNotice(project, agentDir, process.cwd()), LOAD_ORDER_NOTICE);
});

test("bridgeLines permits calls without trust and checks declared project order and intercom filters", () => {
  const { project, agentDir } = doctorPackageFixture(["npm:pi-claude-bridge", intercomFilter]);
  const output = bridgeLines({ cwd: project, agentDir, pkgRoot: process.cwd(), settings: { packages: ["npm:pi-foreman"] }, env: {} }).join("\n");
  assert.match(output, bridgeFirst);
  assert.match(output, intercomFiltered);
});

for (const [layer, trusted, isolated] of [["user", false, true], ["project", false, false], ["project", true, true]] as const) {
  test(`T6g: ${layer} packages, trusted=${trusted}, before a later startup handler calls the bridge`, async () => {
    const root = trackedTmp("pf-bridge-start-");
    const agentDir = path.join(root, "agent");
    const project = path.join(root, "project");
    fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
    fs.mkdirSync(agentDir);
    fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ radar: { openPrs: { enabled: false } }, presence: { enabled: false } }));
    fs.writeFileSync(path.join(layer === "user" ? agentDir : path.join(project, ".pi"), "settings.json"), JSON.stringify({ packages: ["npm:pi-claude-bridge"] }));
    const reg = fakeRegistry();
    const laterStart = async () => { reg.setPresent(true); await reg.registry.complete(); };
    await manualSession({ agentDir, project, trusted, registry: reg.registry, laterStart }, () => {
      assert.deepEqual(reg.calls, [isolated ? isolationDir(agentDir) : undefined]);
    });
  });
}

test("T6g: the bridge's Git URL isolates complete in a later extension's session_start", async () => {
  const root = trackedTmp("pf-bridge-start-git-");
  const agentDir = path.join(root, "agent");
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ radar: { openPrs: { enabled: false } }, presence: { enabled: false } }));
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["https://github.com/elidickinson/pi-claude-bridge.git"] }));
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "host-claude-config");
  const reg = fakeRegistry();
  const laterStart = async () => { reg.setPresent(true); await reg.registry.complete(); };
  await manualSession({ agentDir, project, registry: reg.registry, laterStart }, () => {
    assert.deepEqual(reg.calls, [isolationDir(agentDir)]);
  });
});

test("T6g: BOM-prefixed settings isolate complete in a later extension's session_start", async () => {
  const root = trackedTmp("pf-bridge-start-bom-");
  const agentDir = path.join(root, "agent");
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ radar: { openPrs: { enabled: false } }, presence: { enabled: false } }));
  fs.writeFileSync(path.join(agentDir, "settings.json"), `\uFEFF${JSON.stringify({ packages: ["npm:pi-claude-bridge"] })}`);
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "host-claude-config");
  const reg = fakeRegistry();
  const laterStart = async () => { reg.setPresent(true); await reg.registry.complete(); };
  await manualSession({ agentDir, project, registry: reg.registry, laterStart }, () => {
    assert.deepEqual(reg.calls, [isolationDir(agentDir)]);
  });
});

for (const [label, trusted, bom, check] of [
  ["untrusted startup suppresses the warning", false, "", "startup"],
  ["untrusted slash doctor suppresses the FAIL", false, "", "doctor"],
  ["trusted startup still warns", true, "", "startup"],
  ["trusted slash doctor still reports FAIL", true, "", "doctor"],
  ["trusted slash doctor reads BOM-prefixed settings", true, "\uFEFF", "doctor"],
] as const) {
  test(`project bridge Git package load order: ${label}`, async () => {
    const root = trackedTmp("pf-bridge-load-order-");
    const agentDir = path.join(root, "agent");
    const project = path.join(root, "project");
    const projectPi = path.join(project, ".pi");
    fs.mkdirSync(projectPi, { recursive: true });
    fs.mkdirSync(agentDir);
    fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ radar: { openPrs: { enabled: false } }, presence: { enabled: false } }));
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-foreman"] }));
    fs.writeFileSync(path.join(projectPi, "settings.json"), `${bom}${JSON.stringify({ packages: ["https://github.com/elidickinson/pi-claude-bridge.git"] })}`);
    await manualSession({ agentDir, project, trusted, registry: fakeRegistry().registry }, async (doctor, startupNotes) => {
      const output = check === "startup" ? startupNotes.join("\n") : await doctor();
      const loadOrder = check === "startup" ? /^pi-foreman: pi-claude-bridge loads before pi-foreman/m : /^FAIL pi-claude-bridge loads before pi-foreman/m;
      if (trusted) assert.match(output, loadOrder);
      else assert.doesNotMatch(output, loadOrder);
    });
  });
}

const latched = /OK   bridge isolation on \(turned on earlier in this Pi process; stays on until Pi restarts\)/;
test("T7: auto latches after removal; false on a fresh extension restores the host even for the judge", async (t) => {
  const host = path.join(os.tmpdir(), "host-claude-config");
  process.env.CLAUDE_CONFIG_DIR = host;
  const r = await rig(t, { installed: true });
  assert.equal(env(), r.dir);
  r.setPresent(false);
  await r.fire("model_select", { model: openai, source: "set" });
  await r.noticeTurn();
  assert.equal(env(), r.dir);
  assert.match(await r.doctor(), latched);
  const off = await rig(t, { installed: true, setting: false });
  assert.equal(env(), host);
  await off.call("bash", permissionCall);
  assert.deepEqual(off.calls, [host]);
});

test("T7b: auto after a reload from true keeps isolation with a neutral reason", async (t) => {
  const r = await rig(t, { setting: true });
  assert.equal(env(), r.dir);
  fs.writeFileSync(path.join(r.agentDir, "foreman.json"), JSON.stringify({ radar: { openPrs: { enabled: false } } }));
  await manualSession({ agentDir: r.agentDir, project: r.project, registry: r.registry, reload: true }, async (doctor) => {
    assert.equal(env(), r.dir);
    assert.match(await doctor(), latched);
  });
});

test("T8a-b: parent env copied by the child runner; bridge-model child keeps isolation", async (t) => {
  const parent = await rig(t, { installed: true });
  const inherited = { ...process.env }.CLAUDE_CONFIG_DIR;
  assert.equal(inherited, parent.dir);
  delete slots[slotKeys[0]]; // a new process inherits the env, not globalThis
  await manualSession({ agentDir: parent.agentDir, project: parent.project, registry: parent.registry, child: true }, () => {
    assert.equal(env(), inherited);
  });
});

test("T8c: non-bridge child with the bridge installed isolates", async (t) => {
  const r = await rig(t, { installed: true, child: true });
  assert.equal(env(), r.dir);
});

test("auth notice names the actual isolated folder, not the configured preference", async (t) => {
  const r = await rig(t, { provider: bridge });
  delete process.env.CLAUDE_CONFIG_DIR;
  await r.fire("after_provider_response", { status: 401, headers: {} });
  const notice = r.notes.find((n) => n.includes("login was refused"))!;
  assert.match(notice, /claude auth login/);
  assert.doesNotMatch(notice, /CLAUDE_CONFIG_DIR/);
});

const noOk = (report: string): void => assert.doesNotMatch(report, /^OK   bridge (?:isolation|login)/m);
const errno = (code: string) => Object.assign(new Error(`injected ${code}`), { code });

test("T9: non-bridge doctor confirms the actual folder and names the registry reason", async (t) => {
  const r = await rig(t, { installed: true });
  const report = await r.doctor();
  assert.match(report, /^OK   bridge isolation on \(claude-bridge is installed; judge and other in-process calls may use it\)$/m);
  assert.ok(report.includes(`OK   bridge isolation folder ${r.dir} holds no code-loading settings`));
  assert.match(report, /^(OK   bridge login present|WARN bridge login not found)/m);
});

test("T9a: env mismatch reports only the restart/unset fix", async (t) => {
  const r = await rig(t, { installed: true });
  delete process.env.CLAUDE_CONFIG_DIR;
  const report = await r.doctor();
  assert.match(report, /^FAIL bridge isolation wanted .* but CLAUDE_CONFIG_DIR is unset — fix: restart Pi; if CLAUDE_CONFIG_DIR is set in the shell or service that starts Pi, unset it there$/m);
  noOk(report);
});

test("T9b: existing file reports the same rename fix in the warning and doctor", async (t) => {
  const mkdirSync = (dir: string) => { fs.mkdirSync(path.dirname(dir), { recursive: true }); fs.writeFileSync(dir, "file"); throw errno("EEXIST"); };
  const r = await rig(t, { installed: true, deps: { bridgeFs: { ...fs, mkdirSync } } });
  assert.equal(env(), r.dir);
  assert.ok(r.notes.some((n) => n.includes(`rename or move the file at ${r.dir} aside, then restart Pi`)));
  const report = await r.doctor();
  assert.ok(report.includes(`FAIL bridge isolation folder ${r.dir} is not a directory — fix: rename or move that file aside, then restart Pi`));
  noOk(report);
});

test("T9 prep: model select warns once per process on mkdir EACCES, including after reload", async (t) => {
  const deps = { bridgeFs: { ...fs, mkdirSync: () => { throw errno("EACCES"); } } };
  const r = await rig(t, { deps });
  r.setPresent(true);
  await r.fire("model_select", { model: openai, source: "set" });
  await r.noticeTurn();
  assert.equal(env(), r.dir);
  assert.deepEqual(r.notes.filter((n) => n.includes("injected EACCES")).map((n) => n.includes(`check that ${path.dirname(r.dir)} exists and is writable by you, then restart Pi`)), [true]);
  const reloaded = await rig(t, { installed: true, deps });
  assert.ok(!reloaded.notes.some((n) => n.includes("injected EACCES")));
});

for (const [method, code, message, fix] of [
  ["statSync", "ENOENT", "does not exist", (dir: string) => `check that ${path.dirname(dir)} exists and is writable by you`],
  ["statSync", "EACCES", "cannot be checked (EACCES)", (dir: string) => `give your user access to ${path.dirname(dir)}`],
  ["readdirSync", "EACCES", "is not readable and writable by you (EACCES)", (dir: string) => `give your user read, write and search rights on ${dir}`],
  ["accessSync", "EACCES", "is not readable and writable by you (EACCES)", (dir: string) => `give your user read, write and search rights on ${dir}`],
] as const) {
  test(`T9: doctor rejects ${method} ${code}`, async (t) => {
    const r = await rig(t, { installed: true, deps: { bridgeFs: { ...fs, [method]: () => { throw errno(code); } } } });
    const report = await r.doctor();
    assert.ok(report.includes(`FAIL bridge isolation folder ${r.dir} ${message} — fix: ${fix(r.dir)}, then restart Pi`));
    noOk(report);
  });
}

test("T9-real: doctor checks real list and search rights on the isolation folder", async (t) => {
  const r = await rig(t, { installed: true });
  // Plant the folder even on the old adapter so the test distinguishes the doctor's checks.
  fs.mkdirSync(r.dir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = r.dir;
  const check = async () => {
    const report = await r.doctor();
    if (process.getuid?.() === 0) {
      assert.match(report, /^OK   bridge isolation on /m);
      assert.match(report, /^OK   bridge isolation folder /m);
    } else {
      assert.match(report, /^FAIL bridge isolation folder .* is not readable and writable by you \(\w+\) — fix: give your user read, write and search rights on .*?, then restart Pi$/m);
      noOk(report);
    }
  };
  if (process.platform === "win32") {
    const user = process.env.USERNAME ?? os.userInfo().username;
    try {
      execFileSync("icacls", [r.dir, "/deny", `${user}:(RD)`], { windowsHide: true });
      await check();
    } finally {
      execFileSync("icacls", [r.dir, "/remove:d", user], { windowsHide: true });
    }
  } else {
    try {
      for (const mode of [0o000, 0o600]) {
        fs.chmodSync(r.dir, mode);
        await check();
      }
    } finally {
      fs.chmodSync(r.dir, 0o700);
    }
  }
});

test("T9: absent bridge does not add isolation lines", async (t) => {
  const r = await rig(t);
  assert.doesNotMatch(await r.doctor(), /^(?:OK   |FAIL )bridge isolation /m);
});
