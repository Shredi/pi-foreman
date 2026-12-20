// `foreman session-ops state --json` (sessionops-cli.ts, sessionops-facts.ts): the JSON shape from a real temp settings folder, the dispatch of each launcher, and the import graph.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { main, USAGE } from "../sessionops-cli.ts";
import { collectFacts } from "../sessionops-facts.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, "..", "..", "..");
const SID = "11111111-2222-3333-4444-555555555555";
const NOW = Date.parse("2026-12-13T12:00:00Z");

function world(t: { after(fn: () => void): void }, now = NOW) {
  const root = fs.realpathSync(mkTestTmp("pf-sops-cli-"));
  t.after(() => rmTestTmp(root));
  const agentDir = path.join(root, ".pi", "agent");
  const live = path.join(agentDir, "pi-foreman", "state", "live");
  const handoff = path.join(root, "handoff");
  fs.mkdirSync(live, { recursive: true });
  fs.mkdirSync(handoff, { recursive: true });
  fs.writeFileSync(path.join(handoff, "parent"), "top\n");
  fs.writeFileSync(path.join(handoff, "live.json"), JSON.stringify({ piSessionId: SID }));
  const panes = path.join(agentDir, "pi-foreman", "state", "panes");
  fs.mkdirSync(panes, { recursive: true });
  fs.writeFileSync(path.join(panes, `${SID}.lock`), "x");
  fs.utimesSync(path.join(panes, `${SID}.lock`), new Date(now), new Date(now));
  fs.writeFileSync(path.join(live, `${SID}.json`), JSON.stringify({ v: 1, sessionId: SID, pid: 4242, cwd: root, heartbeatAt: new Date(now).toISOString(), state: "idle", presence: "idle", hcTerminal: "t1", intercomId: "child-x", handoff, label: "x", pi: { version: "1.0" }, editorEmpty: true, scriptJob: false, shareJoined: false, secret: "not-a-field", waits: [{ kind: "file", note: "n", extra: 1 }], runs: [], tasks: [] }));
  fs.writeFileSync(path.join(agentDir, "pi-foreman", "state", "sessions.json"), JSON.stringify({ version: 1, sessions: [{ label: "x", child: "child-x", parent: "top", backend: "hc", hc: { address: "t1" }, status: "open", handoff, cwd: root, restartedEpoch: 1 }] }));
  const env = { FOREMAN_TEST_LOCK_DIR: path.join(root, "locks") };
  fs.mkdirSync(path.join(root, "locks", "test-runs"), { recursive: true });
  fs.writeFileSync(path.join(root, "locks", "test-runs", "r1.json"), JSON.stringify({ id: "r1", pid: 4242, state: "running", owner: "session:4242:abc" }));
  fs.writeFileSync(path.join(root, "locks", "test-runs", "r2.done.json"), JSON.stringify({ id: "r2", pid: 4242, state: "running" }));
  return { root, agentDir, env };
}

test("state --json: live sessions with the fields the tool reads, the registry with the handoff facts, test runs, installed versions", (t) => {
  const w = world(t);
  const f = collectFacts({ agentDir: w.agentDir, env: w.env, now: NOW + 1000, platform: "linux", home: w.root, pidAlive: (p) => p === 4242, installed: { harness: { version: "1", commit: "c" }, piVersion: "1.0" } });
  assert.equal(f.v, 1);
  assert.equal(f.platform, "linux");
  assert.equal(f.defaultAgentDir, true);
  assert.equal(f.sessions.length, 1);
  const s = f.sessions[0]!;
  assert.equal(s.running, true);
  assert.equal(s.live.sessionId, SID);
  assert.equal((s.live as Record<string, unknown>).secret, undefined, "fields the tool does not read are not passed on");
  assert.deepEqual(s.live.waits, [{ kind: "file", note: "n" }]);
  assert.deepEqual(s.files, { parentFile: true, liveJsonSessionId: SID, lockFresh: true });
  assert.equal(f.registry[0]!.liveJsonSessionId, SID);
  assert.equal(f.registry[0]!.files!.lockFresh, true);
  assert.equal(f.registry[0]!.restartedEpoch, 1);
  assert.deepEqual(f.testRuns, [{ state: "running", pid: 4242, owner: "session:4242:abc" }], "a live record only, the .done file skipped");
  assert.deepEqual(f.installed, { harness: { version: "1", commit: "c" }, piVersion: "1.0" });
  assert.deepEqual(f.alive, [4242]);
});

test("a dead pid is not running; a stale heartbeat older than a week is not listed", (t) => {
  const w = world(t);
  const dead = collectFacts({ agentDir: w.agentDir, env: w.env, now: NOW, platform: "linux", home: w.root, pidAlive: () => false, installed: { harness: { version: null, commit: null }, piVersion: null } });
  assert.equal(dead.sessions[0]!.running, false);
  const old = collectFacts({ agentDir: w.agentDir, env: w.env, now: NOW + 8 * 24 * 3600 * 1000, platform: "linux", home: w.root, pidAlive: () => true, installed: { harness: { version: null, commit: null }, piVersion: null } });
  assert.equal(old.sessions.length, 0);
});

test("main: prints the facts as one JSON line; anything but `state --json` is a usage error", async () => {
  let out = "";
  let err = "";
  const deps = () => ({ facts: async () => ({ v: 1 as const, platform: "linux", defaultAgentDir: true, now: 1, installed: { harness: { version: null, commit: null }, piVersion: null }, sessions: [], registry: [], testRuns: [], shares: [], alive: [] }) });
  assert.equal(await main(["state", "--json"], (s) => (out += s), (s) => (err += s), deps), 0);
  assert.equal(out.endsWith("\n") && out.trim().split("\n").length === 1, true);
  assert.equal(JSON.parse(out).v, 1);
  assert.equal(await main(["state"], () => undefined, (s) => (err += s), deps), 2);
  assert.equal(await main([], () => undefined, (s) => (err += s), deps), 2);
  assert.match(err, new RegExp(USAGE.slice(0, 20)));
});

test("launchers: the platform's launcher runs `session-ops state --json` and rejects other arguments (the .cmd and .ps1 name the same file)", (t) => {
  const w = world(t, Date.now());
  const env = { ...process.env, PI_CODING_AGENT_DIR: w.agentDir, HOME: w.root, USERPROFILE: w.root, ...w.env };
  // Windows runs bin/foreman.cmd, every other system runs bin/foreman
  const launch = (args: string[]) => (process.platform === "win32" ? spawnSync("cmd", ["/d", "/c", path.join(PKG, "bin", "foreman.cmd"), ...args], { env, encoding: "utf8" }) : spawnSync(path.join(PKG, "bin", "foreman"), args, { env, encoding: "utf8" }));
  const ok = launch(["session-ops", "state", "--json"]);
  assert.equal(ok.status, 0, ok.stderr);
  const facts = JSON.parse(ok.stdout.trim().split("\n").pop()!);
  assert.equal(facts.v, 1);
  assert.equal(facts.sessions[0].live.sessionId, SID);
  const bad = launch(["session-ops", "nope"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage: foreman session-ops state --json/);
  for (const f of ["foreman.cmd", "foreman.ps1"]) {
    const text = fs.readFileSync(path.join(PKG, "bin", f), "utf8");
    assert.match(text, /session-ops/, f);
    assert.match(text, /sessionops-cli\.ts/, f);
  }
});

test("import graph: the session-ops state CLI imports only node:* and pi-foreman modules without a static Pi package import", () => {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/^(?:import|export)\s(?!type\s)[^;]*?from\s+"([^"]+)"/gms)) {
      const spec = m[1]!;
      if (spec.startsWith("node:")) continue;
      assert.ok(spec.startsWith("./") || spec.startsWith("../../scripts/"), `${path.basename(file)} imports ${spec}`);
      assert.ok(!/livestate|\/bg\.ts|sessionops\.ts|ownerdialog/.test(spec), `${path.basename(file)} imports ${spec}`);
      walk(path.join(path.dirname(file), spec));
    }
  };
  walk(path.join(HERE, "..", "sessionops-cli.ts"));
  assert.ok(seen.size >= 4);
});

test("state --json: hasHistory comes from the pane note's session file; no note or another session: the field is absent", (t) => {
  const w = world(t);
  const inst = { harness: { version: "1", commit: "c" }, piVersion: "1.0" };
  const run = () => collectFacts({ agentDir: w.agentDir, env: w.env, now: NOW + 1000, platform: "linux", home: w.root, pidAlive: (p) => p === 4242, installed: inst }).sessions[0]!;
  assert.equal("hasHistory" in run(), false, "no note: unknown, nothing guessed");
  const note = path.join(w.agentDir, "pi-foreman", "state", "panes", "t1.json");
  const file = path.join(w.agentDir, "sessions", "x", `a_${SID}.jsonl`);
  fs.writeFileSync(note, JSON.stringify({ v: 1, sessionId: SID, sessionFile: file, cwd: w.root, terminal: "t1" }));
  assert.equal(run().hasHistory, false, "the file does not exist yet");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}\n");
  assert.equal(run().hasHistory, true);
  fs.writeFileSync(note, JSON.stringify({ v: 1, sessionId: "other-session-id", sessionFile: file }));
  assert.equal("hasHistory" in run(), false, "a note of another session says nothing");
});
