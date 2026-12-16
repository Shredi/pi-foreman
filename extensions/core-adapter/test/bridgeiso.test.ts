import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { BridgeIsolation, isolationDir, isolationDoctor, isolationOn, keychainService, projectClaudeRisks } from "../bridgeiso.ts";
import * as bridge from "../bridgeiso.ts";
import { trackedTmp } from "./_tmpbase.ts";

const mk = trackedTmp;

const tmp = (): string => mk("pf-iso-");

test("auto follows the provider; booleans win", () => {
  assert.equal(isolationOn("auto", "claude-bridge"), true);
  assert.equal(isolationOn("auto", "other"), false);
  assert.equal(isolationOn(undefined, "claude-bridge"), true);
  assert.equal(isolationOn(false, "claude-bridge"), false);
  assert.equal(isolationOn(true, "other"), true);
});

test("env is set to an empty 0700 folder and restored on a provider switch or when off", () => {
  const agent = tmp();
  const env: Record<string, string | undefined> = { CLAUDE_CONFIG_DIR: "/prev" };
  const iso = new BridgeIsolation();
  const dir = iso.apply(env, agent, "auto", "claude-bridge");
  assert.equal(dir, isolationDir(agent));
  assert.equal(env.CLAUDE_CONFIG_DIR, dir);
  assert.deepEqual(fs.readdirSync(dir!), []);
  if (process.platform !== "win32") assert.equal(fs.statSync(dir!).mode & 0o777, 0o700);
  iso.apply(env, agent, "auto", "claude-bridge");
  assert.equal(iso.apply(env, agent, "auto", "other"), null);
  assert.equal(env.CLAUDE_CONFIG_DIR, "/prev");
  iso.apply(env, agent, true, "other");
  assert.equal(env.CLAUDE_CONFIG_DIR, dir);
  iso.apply(env, agent, false, "claude-bridge");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/prev");
  const bare: Record<string, string | undefined> = {};
  new BridgeIsolation().apply(bare, agent, "auto", "other");
  assert.equal("CLAUDE_CONFIG_DIR" in bare, false);
  const unset: Record<string, string | undefined> = {};
  const iso2 = new BridgeIsolation();
  iso2.apply(unset, agent, "auto", "claude-bridge");
  iso2.apply(unset, agent, "auto", "other");
  assert.equal("CLAUDE_CONFIG_DIR" in unset, false);
});

test("T1: isolation follows bridge presence in auto; booleans win", () => {
  assert.equal(bridge.isolationWanted("auto", "openai", true), true);
  assert.equal(bridge.isolationWanted("auto", "openai", false), false);
  assert.equal(bridge.isolationWanted("auto", "claude-bridge", false), true);
  assert.equal(bridge.isolationWanted(false, "claude-bridge", true), false);
  assert.equal(bridge.isolationWanted(true, "openai", false), true);
});

test("T2: registry detection tolerates a throwing or missing getAll", () => {
  const getAll = () => [{ provider: "openai" }, { provider: "claude-bridge" }];
  assert.equal(bridge.bridgeInstalled({ getAll }), true);
  assert.equal(bridge.bridgeInstalled({ getAll: () => [{ provider: "openai" }] }), false);
  assert.equal(bridge.bridgeInstalled({ getAll: () => { throw new Error("unavailable"); } }), false);
  assert.equal(bridge.bridgeInstalled({}), false);
});

for (const [label, entry, configured] of [
  ["npm tag", "npm:pi-claude-bridge@latest", true],
  ["npm whitespace and version", "npm: pi-claude-bridge@0.13.3 ", true],
  ["HTTPS repository", "https://github.com/elidickinson/pi-claude-bridge.git", true],
  ["git prefix and trailing slash", " git: https://github.com/elidickinson/pi-claude-bridge.git/ ", true],
  ["git shorthand and version in an object entry", { source: "git:github.com/elidickinson/pi-claude-bridge.git@v0.13.3" }, true],
  ["git SCP shorthand and branch ref", "git:git@github.com:elidickinson/pi-claude-bridge.git@release/0.13", true],
  ["SSH URL with userinfo", "ssh://git@github.com/elidickinson/pi-claude-bridge.git", true],
  ["HTTPS repository with a hash ref", "https://github.com/elidickinson/pi-claude-bridge.git#v0.13.3", true],
  ["bridge name in the repo owner", "https://github.com/pi-claude-bridge/other.git", false],
  ["bridge name in the repo ref", "git:github.com/example/other.git@pi-claude-bridge", false],
] as const) {
  test(`bridgeConfigured matches package identity: ${label}`, () => {
    const agentDir = tmp();
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [entry] }));
    assert.equal(bridge.bridgeConfigured(agentDir, agentDir, process.cwd(), false), configured);
  });
}

for (const layer of ["user", "trusted project"] as const) {
  test(`bridgeConfigured recognizes BOM-prefixed ${layer} settings`, () => {
    const project = tmp();
    const agentDir = tmp();
    const settingsDir = layer === "user" ? agentDir : path.join(project, ".pi");
    fs.mkdirSync(settingsDir, { recursive: true });
    fs.writeFileSync(path.join(settingsDir, "settings.json"), `\uFEFF${JSON.stringify({ packages: ["npm:pi-claude-bridge"] })}`);
    assert.equal(bridge.bridgeConfigured(project, agentDir, process.cwd(), layer === "trusted project"), true);
  });
}

// The process slot outlives an adapter instance; keep the fixtures separate from one another.
const savedKey = Symbol.for("pi-foreman.bridgeIso.saved");
const slots = globalThis as Record<symbol, unknown>;

function cleanIsolation(t: { after(fn: () => void): void }): void {
  const saved = Object.getOwnPropertyDescriptor(slots, savedKey);
  const host = process.env.CLAUDE_CONFIG_DIR;
  delete slots[savedKey];
  t.after(() => {
    if (saved) Object.defineProperty(slots, savedKey, saved);
    else delete slots[savedKey];
    if (host === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = host;
  });
}

test("T3: folder creation throws after pointing away from the host folder", (t) => {
  cleanIsolation(t);
  const agentDir = tmp();
  const dir = isolationDir(agentDir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir, "not a directory");
  const env = { CLAUDE_CONFIG_DIR: "/host" };
  assert.throws(() => new BridgeIsolation().set(env, agentDir, true), (err: NodeJS.ErrnoException) => err.code === "EEXIST" || err.code === "ENOTDIR");
  assert.equal(env.CLAUDE_CONFIG_DIR, dir);
});

test("T4: a fresh instance restores both a set and an unset host value", (t) => {
  cleanIsolation(t);
  const agentDir = tmp();
  for (const host of ["/host", undefined]) {
    const env = host === undefined ? {} : { CLAUDE_CONFIG_DIR: host };
    assert.equal(new BridgeIsolation().set(env, agentDir, true), isolationDir(agentDir));
    assert.equal(new BridgeIsolation().set(env, agentDir, false), null);
    assert.equal(env.CLAUDE_CONFIG_DIR, host);
    assert.equal("CLAUDE_CONFIG_DIR" in env, host !== undefined);
  }
});

test("doctor fails on host config entries and reports login presence without values", () => {
  const dir = tmp();
  const lines = isolationDoctor({ dir, env: {}, platform: "linux" });
  assert.match(lines[0], /^OK/);
  assert.match(lines[1], /^WARN bridge login not found/);
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ hooks: {} }));
  fs.mkdirSync(path.join(dir, "plugins", "cache", "x"), { recursive: true });
  const bad = isolationDoctor({ dir, env: { CLAUDE_CODE_OAUTH_TOKEN: "sekrit-token" }, platform: "linux" });
  assert.match(bad[0], /^FAIL .*settings\.json: hooks, plugins\//);
  assert.match(bad[1], /CLAUDE_CODE_OAUTH_TOKEN set/);
  assert.equal(bad.join("\n").includes("sekrit-token"), false);
  fs.writeFileSync(path.join(dir, ".credentials.json"), "{}");
  assert.match(isolationDoctor({ dir, env: {}, platform: "linux" })[1], /credentials file/);
});

test("doctor probes the keychain service for the folder on macOS only", () => {
  const dir = tmp();
  const seen: string[] = [];
  const probe = (svc: string): boolean => (seen.push(svc), true);
  assert.match(isolationDoctor({ dir, env: {}, platform: "darwin", keychain: probe })[1], /keychain entry/);
  assert.deepEqual(seen, [keychainService(dir)]);
  assert.match(keychainService(dir), /^Claude Code-credentials-[0-9a-f]{8}$/);
  isolationDoctor({ dir, env: {}, platform: "linux", keychain: probe });
  assert.equal(seen.length, 1);
});

test("M2: every command-running settings key is a project finding", () => {
  const p = tmp();
  fs.mkdirSync(path.join(p, ".claude"));
  fs.writeFileSync(path.join(p, ".claude", "settings.json"), JSON.stringify({ awsAuthRefresh: "x", awsCredentialExport: "x", otelHeadersHelper: "x", gcpAuthRefresh: "x", proxyAuthHelper: "x", statusLine: {}, env: {}, enabledPlugins: {}, extraKnownMarketplaces: {}, model: "m" }));
  assert.deepEqual(projectClaudeRisks(p), [".claude/settings.json (awsAuthRefresh, awsCredentialExport, gcpAuthRefresh, otelHeadersHelper, proxyAuthHelper, statusLine, env, enabledPlugins, extraKnownMarketplaces)"]);
  fs.rmSync(p, { recursive: true, force: true });
});

test("doctor judges settings and plugins by content, not existence", () => {
  const fails = (dir: string) => isolationDoctor({ dir, env: {}, platform: "linux" })[0].startsWith("FAIL");
  const d = tmp();
  fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ theme: "dark" }));
  assert.equal(fails(d), false);
  assert.ok(isolationDoctor({ dir: d, env: {}, platform: "linux" }).some((l) => l.startsWith("INFO") && l.includes("theme")));
  fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ theme: "dark", hooks: {} }));
  assert.equal(fails(d), true);
  fs.writeFileSync(path.join(d, "settings.json"), "{ nope");
  assert.equal(fails(d), true);
  // allow list: any key not known to be inert fails, named
  fs.writeFileSync(path.join(d, "settings.json"), JSON.stringify({ theme: "dark", permissions: {}, enableAllProjectMcpServers: true, enabledMcpjsonServers: [] }));
  assert.match(isolationDoctor({ dir: d, env: {}, platform: "linux" })[0], /^FAIL .*settings\.json: keys not known to be inert \(permissions, enableAllProjectMcpServers, enabledMcpjsonServers\)/);
  const m = tmp();
  fs.mkdirSync(path.join(m, "plugins", "marketplaces"), { recursive: true });
  fs.writeFileSync(path.join(m, "plugins", "known_marketplaces.json"), "{}");
  fs.writeFileSync(path.join(m, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: {} }));
  assert.equal(fails(m), false);
  fs.writeFileSync(path.join(m, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "x@y": [{ scope: "user" }] } }));
  assert.equal(fails(m), true);
  const u = tmp();
  fs.mkdirSync(path.join(u, "plugins", "data"), { recursive: true });
  assert.match(isolationDoctor({ dir: u, env: {}, platform: "linux" })[0], /^FAIL .*plugins\/ unknown entries \(data\)/);
});
