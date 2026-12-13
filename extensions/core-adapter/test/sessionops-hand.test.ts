// Revision round of foreman_session_restart, pure parts: the printed hand command never carries untrusted text as command words, the tri-state quit
// outcome, the key groups, the foreground identity of a shell, the round-foreground check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSession, handCommand, quitOutcome, resumeKeyGroups, resumeKeys, roundParentRemote, shellFront } from "../sessionops-core.ts";
import type { HcGet, LiveRec } from "../sessionops-core.ts";
import { machineArgv, completeFacts } from "../sessionops.ts";

const SID = "11111111-2222-3333-4444-555555555555";
const HOSTILE = ["a b", "x; touch /tmp/pwned", "$(id)", "`id`", "a\nb", "../../etc", "x && y", "'quoted'", "", "UPPER-CASE-NOT-UUID", `${SID}; id`, `${SID} extra`, `${SID}\n`];

test("hand command: a valid UUID in the fixed template, the folder as quoted text", () => {
  const line = handCommand({ kind: "shell", sessionId: SID, cwd: "/work/a b" });
  assert.equal(line, `quit it (/quit), then in the folder "/work/a b": pi --session ${SID}`);
});

test("hand command: a session id failing the UUID form gets a sentence and no command, whatever the id holds", () => {
  for (const id of HOSTILE) {
    const line = handCommand({ kind: "shell", sessionId: id, cwd: "/w" });
    assert.match(line, /resume it from its own terminal/, id);
    assert.doesNotMatch(line, /pi --session/, id);
    assert.ok(!line.includes(id) || id === "", `the id is not echoed: ${JSON.stringify(id)}`);
  }
});

test("hand command: a hostile folder stays inside quotes, control characters become spaces", () => {
  const line = handCommand({ kind: "shell", sessionId: SID, cwd: '/w"; touch x; "\n\u001b[2Jevil' });
  assert.equal(line.split("\n").length, 1, "one line");
  assert.ok(!line.includes("\u001b"));
  assert.match(line, /^quit it \(\/quit\), then in the folder "(?:[^"\\]|\\.)*": pi --session [0-9a-f-]{36}$/);
});

test("hand command: a round names its label or child id only in the safe word form; otherwise a sentence with no command", () => {
  assert.equal(handCommand({ kind: "round", sessionId: SID, label: "alpha", cwd: "/w" }), "foreman session restart alpha");
  assert.equal(handCommand({ kind: "round", sessionId: SID, label: "x; rm -rf ~", child: "child-1", cwd: "/w" }), "foreman session restart child-1");
  for (const bad of HOSTILE.filter((x) => x !== "UPPER-CASE-NOT-UUID")) {
    const line = handCommand({ kind: "round", sessionId: SID, label: bad, child: bad, cwd: "/w" });
    assert.doesNotMatch(line, /foreman session restart/, JSON.stringify(bad));
    assert.ok(!line.includes(bad) || bad === "", JSON.stringify(bad));
  }
});

test("hand command: a machine names itself only in the safe word form (dots allowed)", () => {
  assert.equal(handCommand({ kind: "round", sessionId: SID, label: "alpha", machine: "box.example", cwd: "/w" }), "foreman session restart alpha@box.example");
  assert.match(handCommand({ kind: "shell", sessionId: SID, machine: "box", cwd: "/w" }), /^on box: quit it/);
  const bad = handCommand({ kind: "round", sessionId: SID, label: "alpha", machine: "x; id", cwd: "/w" });
  assert.doesNotMatch(bad, /foreman session restart/);
  assert.doesNotMatch(bad, /x; id/);
  assert.doesNotMatch(handCommand({ kind: "shell", sessionId: SID, machine: "x; id", cwd: "/w" }), /x; id/);
});

test("hand command: a custom settings folder is named after the session id", () => {
  const line = handCommand({ kind: "shell", sessionId: SID, cwd: "/w", agentFlag: " --agent-dir '/opt/pi agent'" });
  assert.ok(line.endsWith(`pi --session ${SID} --agent-dir '/opt/pi agent'`), line);
});

test("resume keys: a non-UUID is refused, the groups are the same keys as the flat list", () => {
  assert.equal(resumeKeys("alpha beta", "darwin"), null);
  assert.equal(resumeKeyGroups("alpha beta", "darwin"), null);
  for (const p of ["darwin", "win32"]) assert.deepEqual(resumeKeyGroups(SID, p)!.flat(), resumeKeys(SID, p));
  assert.deepEqual(resumeKeyGroups(SID, "linux")!.at(-1), ["enter"]);
});

test("quit outcome: an unknown Pi state at the end is not-verified, never quit or did-not-quit; before the end it is pending", () => {
  const base = { kind: "shell" as const, rootPid: 50, piPid: 100, hc: null, final: false };
  assert.equal(quitOutcome({ ...base, piAlive: null }).outcome, "pending");
  assert.equal(quitOutcome({ ...base, piAlive: null, final: true }).outcome, "not-verified");
  assert.equal(quitOutcome({ ...base, kind: "round", piAlive: null, final: true }).outcome, "not-verified");
  assert.equal(quitOutcome({ ...base, kind: "round", piAlive: false, final: true }).outcome, "quit");
});

const hc = (o: Partial<HcGet> = {}): HcGet => ({ address: "t1", pid: 50, state: "live", foreground: { pid: 100, cwd: "/w" }, status: { app: "pi", state: "idle" }, records: {}, ...o });
test("shell front: the same terminal, root and foreground pid, program and folder as the base; any change fails", () => {
  const base = { pid: 50, foregroundPid: 50, app: "zsh" };
  const front = hc({ foreground: { pid: 50, cwd: "/w" }, status: { app: "zsh", state: "idle" } });
  const same = (a: string, b: string) => a === b;
  assert.equal(shellFront(front, base, "/w", same), true);
  assert.equal(shellFront(null, base, "/w", same), false);
  assert.equal(shellFront({ ...front, foreground: { pid: 777, cwd: "/w" } }, base, "/w", same), false);
  assert.equal(shellFront({ ...front, pid: 777 }, base, "/w", same), false);
  assert.equal(shellFront({ ...front, status: { app: "vim", state: "idle" } }, base, "/w", same), false);
  assert.equal(shellFront({ ...front, state: "finished" }, base, "/w", same), false);
  assert.equal(shellFront({ ...front, foreground: { pid: 50, cwd: "/other" } }, base, "/w", same), false);
});

const live = (o: Partial<LiveRec> = {}): LiveRec => ({ sessionId: SID, pid: 100, cwd: "/w", heartbeatAt: new Date(1_000_000).toISOString(), presence: "idle", hcTerminal: "t1", pi: { version: "1" }, editorEmpty: true, scriptJob: false, shareJoined: false, waits: [], runs: [], tasks: [], ...o } as LiveRec);
test("check: a round needs Pi in front in its terminal; a shell round-trip check is unchanged", () => {
  const round = { status: "open", backend: "hc", lockFresh: false, parent: "top", handoffParentFile: true, liveJsonSessionId: SID, cwd: "/w" };
  const i = { live: live(), now: 1_000_000, pidAlive: () => true, kind: "round" as const, testRuns: [], shares: [], round };
  assert.equal(checkSession({ ...i, hc: hc({ pid: 100, foreground: { pid: 100, cwd: "/w" } }) }).ok, true);
  const bad = checkSession({ ...i, hc: hc({ pid: 100, foreground: { pid: 777, cwd: "/w" } }) });
  assert.deepEqual(bad.failures.map((f) => f.code), ["kind-round"]);
});

test("round parent on another machine: the `<id>@<machine>` form only", () => {
  assert.equal(roundParentRemote("top@here"), true);
  assert.equal(roundParentRemote("top"), false);
  assert.equal(roundParentRemote(null), false);
});

test("machineArgv: a dotted machine name is one key; words with spaces are argv elements; an invalid list is refused, not replaced by `foreman`", () => {
  const cfg = { "box.example": { foremanArgv: ["/opt/bin/foreman"] }, win: { foremanArgv: ["powershell.exe", "-File", "C:/Program Files/foreman.ps1"] }, bad1: { foremanArgv: ["a\nb"] }, bad2: { foremanArgv: [] }, bad3: { foremanArgv: "foreman" }, plain: {} };
  assert.deepEqual(machineArgv(cfg, "box.example"), { ok: true, argv: ["/opt/bin/foreman"] });
  assert.deepEqual(machineArgv(cfg, "win"), { ok: true, argv: ["powershell.exe", "-File", "C:/Program Files/foreman.ps1"] });
  assert.deepEqual(machineArgv(cfg, "plain"), { ok: true, argv: ["foreman"] });
  for (const m of ["bad1", "bad2", "bad3"]) assert.equal(machineArgv(cfg, m).ok, false, m);
});

test("complete facts: every field the tool reads must be there", () => {
  const f = { v: 1, platform: "linux", defaultAgentDir: true, now: 1, installed: { harness: { version: "1", commit: "a" }, piVersion: null }, sessions: [], registry: [], testRuns: [], shares: [], alive: [] };
  assert.ok(completeFacts(f));
  for (const k of Object.keys(f)) assert.equal(completeFacts({ ...f, [k]: undefined }), null, k);
  assert.equal(completeFacts({ ...f, sessions: [{ live: { sessionId: "x" }, running: true }] }), null, "a session without a pid");
  assert.equal(completeFacts({ ...f, alive: ["x"] }), null);
  assert.equal(completeFacts(null), null);
});

test("lock: a second taker gets nothing while the first lives; a released or stale generation is taken as the next number, never reused", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { mkTestTmp, rmTestTmp } = await import("./_tmpbase.ts");
  const { takeLock, lockHeld } = await import("../sessionops.ts");
  const dir = mkTestTmp("pf-lock-");
  try {
    let now = 1_000_000;
    const d = { agentDir: dir, pidAlive: () => true, now: () => now };
    assert.equal(takeLock(d), true);
    assert.equal(lockHeld(d), true);
    assert.equal(takeLock(d), false, "held: no second taker");
    now += 11 * 60 * 1000; // stale
    assert.equal(lockHeld(d), false);
    assert.equal(takeLock(d), true, "stale takeover");
    const gens = fs.readdirSync(path.join(dir, "pi-foreman", "state", "session-ops", "lock.d")).filter((n) => /^\d{12}$/.test(n));
    assert.deepEqual(gens, ["000000000002"], "the newer generation replaces the older; numbers only grow");
    // a taker that read generation 1 as top and tries to make 2: the name exists, link fails
    const lockDir = path.join(dir, "pi-foreman", "state", "session-ops", "lock.d");
    assert.throws(() => fs.linkSync(path.join(lockDir, "000000000002"), path.join(lockDir, "000000000002")));
  } finally {
    rmTestTmp(dir);
  }
});
