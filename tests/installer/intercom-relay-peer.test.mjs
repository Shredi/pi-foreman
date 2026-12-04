// setup.mjs --peer: --remote-argv-word words go to crossMachine.machines.<name>.remoteArgv.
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

const readCfg = (env) => JSON.parse(fs.readFileSync(env.cfg, "utf8"));
const relayFile = (env) => path.join(env.agentDir, "intercom", "relay.mjs");
const argvFile = (env) => path.join(env.agentDir, "intercom", "relay-argv.json");
const winFwd = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const expectedArgv = (env) => [winFwd(fs.realpathSync.native(process.execPath)), winFwd(path.join(fs.realpathSync.native(env.agentDir), "intercom", "relay.mjs"))];

const own = expectedArgv;
const WORDS = ["--remote-argv-word", "C:/Program Files/nodejs/node.exe", "--remote-argv-word", "C:/Users/me/.pi/agent/intercom/relay.mjs"];
const WIN = ["C:/Program Files/nodejs/node.exe", "C:/Users/me/.pi/agent/intercom/relay.mjs"];

test("--peer writes the per-machine entry, fills the single value with the own command, and keeps other keys", () => {
  const env = fresh();
  fs.mkdirSync(path.dirname(env.cfg), { recursive: true });
  fs.writeFileSync(env.cfg, JSON.stringify({ crossMachine: { machines: { other: { remoteArgv: ["x"] }, win: { note: 1 } } } }));
  const r = run(env, ["--intercom-hc", "--peer", "win", ...WORDS]);
  assert.equal(r.code, 0, r.out);
  const cm = readCfg(env).crossMachine;
  assert.deepEqual(cm.machines.win, { note: 1, remoteArgv: WIN });
  assert.deepEqual(cm.machines.other, { remoteArgv: ["x"] });
  assert.deepEqual(cm.remoteArgv, own(env), "the single value is not replaced by the peer's words");
  assert.match(r.out, /crossMachine\.machines\.win\.remoteArgv/);
});

test("--peer on a fresh config, and a rerun changes nothing", () => {
  const env = fresh();
  assert.equal(run(env, ["--intercom-hc", "--peer", "win", ...WORDS]).code, 0);
  const first = fs.readFileSync(env.cfg, "utf8");
  assert.deepEqual(JSON.parse(first).crossMachine.machines.win.remoteArgv, WIN);
  assert.equal(run(env, ["--intercom-hc", "--peer", "win", ...WORDS]).code, 0);
  assert.equal(fs.readFileSync(env.cfg, "utf8"), first);
});

test("--peer dry run writes nothing", () => {
  const env = fresh();
  const r = run(env, ["--dry-run", "--intercom-hc", "--peer", "win", ...WORDS]);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(env.cfg), false);
});

test("--peer needs a machine name, --intercom-hc and --remote-argv-word", () => {
  const env = fresh();
  assert.equal(run(env, ["--intercom-hc", "--peer", "a@b", ...WORDS]).code, 2);
  assert.equal(run(env, ["--intercom-hc", "--peer", "-x", ...WORDS]).code, 2);
  assert.equal(run(env, ["--peer", "win", ...WORDS]).code, 2);
  assert.equal(run(env, ["--intercom-hc", "--peer", "win"]).code, 2);
  assert.match(run(env, ["--help"]).out, /--peer/);
});

test("without --peer the words still replace the single value", () => {
  const env = fresh();
  assert.equal(run(env, ["--intercom-hc", ...WORDS]).code, 0);
  const cm = readCfg(env).crossMachine;
  assert.deepEqual(cm.remoteArgv, WIN);
  assert.equal(cm.machines, undefined);
});

test("--peer refuses the names pi-intercom reserves and writes nothing", () => {
  for (const name of ["__proto__", "constructor", "prototype"]) {
    const env = fresh();
    const r = run(env, ["--intercom-hc", "--peer", name, ...WORDS]);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /reserved/);
    assert.equal(fs.existsSync(env.cfg), false);
  }
});
