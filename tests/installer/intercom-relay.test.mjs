// setup.mjs --intercom-hc relay launcher, crossMachine.remoteArgv and --remote-argv-word.
import "./_hermetic-env.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import "./_sandbox-home.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.resolve(HERE, "..", ".."));
const SETUP = path.join(ROOT, "setup.mjs");
const FAKE_PI = path.join(HERE, "fixtures", "fake-pi.mjs");
const FOREMAN = "git:github.com/Shredi/pi-foreman";
const EMPTY_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "pf-pi-ai-data-"));
after(() => fs.rmSync(EMPTY_DATA, { recursive: true, force: true }));

const BASES = [];
after(() => {
  for (const b of BASES) {
    fs.rmSync(b, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    fs.rmSync(`${b}-calls.jsonl`, { force: true });
  }
});

function fresh() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-installer-hc-")));
  BASES.push(base);
  const agentDir = path.join(base, "agent");
  const cwd = path.join(base, "project");
  fs.mkdirSync(agentDir);
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(agentDir, "settings.json"), `${JSON.stringify({ packages: [FOREMAN] })}\n`);
  return { base, agentDir, cwd, log: `${base}-calls.jsonl`, cfg: path.join(agentDir, "intercom", "config.json") };
}

function run(env, args) {
  const r = spawnSync(process.execPath, [SETUP, ...args, "--agent-dir", env.agentDir], {
    cwd: env.cwd,
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: env.agentDir, PI_FOREMAN_PI_BIN: FAKE_PI, FAKE_PI_LOG: env.log, PI_FOREMAN_PI_AI_DATA: EMPTY_DATA },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const ownArgv = (env) => [process.execPath, path.join(env.agentDir, "intercom", "relay.mjs")];
const readCfg = (env) => JSON.parse(fs.readFileSync(env.cfg, "utf8"));
const relayFile = (env) => path.join(env.agentDir, "intercom", "relay.mjs");
const argvFile = (env) => path.join(env.agentDir, "intercom", "relay-argv.json");
const winFwd = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const expectedArgv = (env) => [winFwd(fs.realpathSync.native(process.execPath)), winFwd(path.join(fs.realpathSync.native(env.agentDir), "intercom", "relay.mjs"))];
const own = expectedArgv;

test("--intercom-hc writes relay.mjs and relay-argv.json, prints the argv, and the launcher runs pi-intercom for its own agent dir", () => {
  const env = fresh();
  const r = run(env, ["--intercom-hc"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Other machines reach this machine with: "remoteArgv": \[/);
  assert.match(r.out, /same OS and install paths/);
  assert.deepEqual(JSON.parse(fs.readFileSync(argvFile(env), "utf8")), { remoteArgv: own(env) });
  assert.deepEqual(readCfg(env).crossMachine.remoteArgv, own(env));
  const l = spawnSync(process.execPath, [relayFile(env), "list", "--json"], { encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: path.join(env.base, "elsewhere") }, timeout: 60000 });
  const json = JSON.parse(l.stdout);
  assert.equal(json.ok, false);
});

test("dry run lists the launcher files and writes none", () => {
  const env = fresh();
  const r = run(env, ["--dry-run", "--intercom-hc"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /would write .*relay\.mjs/);
  assert.equal(fs.existsSync(relayFile(env)), false);
  assert.equal(fs.existsSync(argvFile(env)), false);
});

test("an existing remoteArgv is kept and the own value is printed beside it; --remote-argv-word replaces it", () => {
  const env = fresh();
  fs.mkdirSync(path.dirname(env.cfg), { recursive: true });
  fs.writeFileSync(env.cfg, JSON.stringify({ crossMachine: { remoteArgv: ["pi-intercom"] } }));
  const r = run(env, ["--intercom-hc"]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(readCfg(env).crossMachine.remoteArgv, ["pi-intercom"]);
  assert.match(r.out, /remoteArgv kept as \["pi-intercom"\]; this machine's own relay command would be/);
  const w = run(env, ["--intercom-hc", "--remote-argv-word", "C:/Program Files/nodejs/node.exe", "--remote-argv-word", "C:/Users/<user>/relay.mjs"]);
  assert.notEqual(w.code, 0, "angle brackets are refused");
  const ok = run(env, ["--intercom-hc", "--remote-argv-word", "C:/Program Files/nodejs/node.exe", "--remote-argv-word", "C:/Users/me/.pi/agent/intercom/relay.mjs"]);
  assert.equal(ok.code, 0, ok.out);
  assert.deepEqual(readCfg(env).crossMachine.remoteArgv, ["C:/Program Files/nodejs/node.exe", "C:/Users/me/.pi/agent/intercom/relay.mjs"]);
});

test("plain setup refreshes the launcher and fills an absent remoteArgv when the transport is already hc; without hc it writes nothing", () => {
  const env = fresh();
  fs.mkdirSync(path.dirname(env.cfg), { recursive: true });
  fs.writeFileSync(env.cfg, JSON.stringify({ crossMachine: { transport: "hc" } }));
  const r = run(env, []);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(readCfg(env).crossMachine.remoteArgv, own(env));
  assert.equal(fs.existsSync(relayFile(env)), true);
  fs.writeFileSync(relayFile(env), "stale");
  assert.equal(run(env, []).code, 0);
  assert.notEqual(fs.readFileSync(relayFile(env), "utf8"), "stale");
  const plain = fresh();
  assert.equal(run(plain, []).code, 0);
  assert.equal(fs.existsSync(relayFile(plain)), false);
});

test("--remote-argv-word needs --intercom-hc and a valid word list", () => {
  const env = fresh();
  assert.equal(run(env, ["--remote-argv-word", "x"]).code, 2);
  assert.equal(run(env, ["--intercom-hc", "--remote-argv-word", "-x"]).code, 2);
  assert.equal(run(env, ["--intercom-hc", "--remote-argv-word", "a;b"]).code, 2);
  assert.match(run(env, ["--help"]).out, /--remote-argv-word/);
});

test("--remove deletes relay.mjs and relay-argv.json only", () => {
  const env = fresh();
  assert.equal(run(env, ["--intercom-hc"]).code, 0);
  const keep = path.join(env.agentDir, "intercom", "other.txt");
  fs.writeFileSync(keep, "x");
  const r = run(env, ["--remove"]);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(relayFile(env)), false);
  assert.equal(fs.existsSync(argvFile(env)), false);
  assert.equal(fs.existsSync(keep), true);
  assert.equal(fs.existsSync(env.cfg), true);
});
