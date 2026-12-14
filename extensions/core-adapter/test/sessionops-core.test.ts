import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkSession, dialogText, ESC_HINT, isRunning, lastHcCheck, lostWaits, makeQuitEntry, olderCode, orderEntries, parseQuitList, pruneQuit, quitOutcome,
  remoteAddress, remoteTerminalOk, resumeDecision, resumeKeys, roundRestartable, sessionKind, startAgain, verifyStart, WAITS_CAP,
} from "../sessionops-core.ts";
import type { CheckInput, HcGet, LiveRec, QuitEntry, RegEntry, RoundFacts } from "../sessionops-core.ts";

const SID = "01234567-89ab-cdef-0123-456789abcdef";
const NOW = Date.parse("2026-12-13T12:00:00Z");
const alive = () => true;
const live = (o: Partial<LiveRec> = {}): LiveRec => ({ sessionId: SID, pid: 100, cwd: "/w", heartbeatAt: new Date(NOW - 5000).toISOString(), state: "idle", presence: "idle", runs: [], waits: [], hcTerminal: "t1", paneId: null, intercomId: "ic1", pi: { version: "1.10.0" }, editorEmpty: true, scriptJob: false, shareJoined: false, ...o }) as LiveRec;
const hcShell = (o: Partial<HcGet> = {}): HcGet => ({ address: "t1", pid: 50, state: "live", foreground: { pid: 100, cwd: "/w" }, status: { app: "pi", state: "idle" }, records: {}, ...o });
const facts = (o: Partial<RoundFacts> = {}): RoundFacts => ({ status: "open", backend: "hc", restartedEpoch: null, lockFresh: false, parent: "par", handoffParentFile: true, liveJsonSessionId: SID, cwd: "/w", ...o });
const input = (o: Partial<CheckInput> = {}): CheckInput => ({ live: live(), now: NOW, pidAlive: alive, kind: "shell", hc: hcShell(), testRuns: [], shares: [], ...o });
const codes = (i: CheckInput): string[] => checkSession(i).failures.map((f) => f.code);
const installed = { harness: { version: "0.2.0", commit: "abc1234" }, piVersion: "1.10.0" };
const reg: RegEntry = { backend: "hc", hc: { address: "t1" }, child: "ic1", label: "job", parent: "par", status: "open", machine: null, liveJsonSessionId: SID };

test("kind shell: no registry entry, Pi in front of a root shell (pid differs, foreground is Pi)", () => {
  assert.equal(sessionKind({ live: live(), registry: [], hc: hcShell(), defaultAgentDir: true }).kind, "shell");
});
test("kind round: the registry names this child and terminal, even when hc pid equals Pi's pid", () => {
  assert.equal(sessionKind({ live: live(), registry: [reg], hc: hcShell({ pid: 100 }), defaultAgentDir: true }).kind, "round");
  assert.equal(sessionKind({ live: live({ intercomId: "x" }), registry: [reg], hc: hcShell({ pid: 100 }), defaultAgentDir: true }).kind, "round", "live.json names the session");
});
test("kind hand: every other case", () => {
  const k = (l: LiveRec, r: RegEntry[] = [], h: HcGet | null = hcShell(), d = true) => sessionKind({ live: l, registry: r, hc: h, defaultAgentDir: d }).kind;
  assert.equal(k(live({ paneId: "p1" })), "hand");
  assert.equal(k(live({ hcTerminal: null })), "hand");
  assert.equal(k(live(), [], hcShell(), false), "hand");
  assert.equal(k(live({ sessionId: "not-a-uuid" })), "hand");
  assert.equal(k(live(), [], hcShell({ pid: 100 })), "hand", "Pi is the root program, no registry entry");
  assert.equal(k(live(), [{ ...reg, hc: { address: "t1" }, child: "other", liveJsonSessionId: "x" }]), "hand", "registry names another session");
  assert.equal(k(live(), [], null), "hand");
  assert.equal(k(live(), [], hcShell({ foreground: { pid: 7, cwd: "/w" } })), "hand");
});

test("older code: harness differs, Pi stamp missing, Pi stamp differs only when installed is known", () => {
  const cur = live({ harness: { version: "0.2.0", commit: "abc1234" } });
  assert.equal(olderCode(cur, installed).older, false);
  assert.equal(olderCode(live({ harness: { version: "0.1.9", commit: "abc1234" } }), installed).older, true);
  assert.equal(olderCode({ ...cur, pi: undefined }, installed).older, true, "no stamp is always older");
  assert.equal(olderCode({ ...cur, pi: undefined }, { ...installed, piVersion: null }).older, true);
  assert.equal(olderCode({ ...cur, pi: { version: "1.9.0" } }, installed).older, true);
  assert.equal(olderCode({ ...cur, pi: { version: "1.9.0" } }, { ...installed, piVersion: null }).older, false, "unknown installed version: not compared");
  assert.equal(olderCode({ ...cur, harness: undefined }, installed).older, true);
});

test("check: a clean session passes", () => {
  const r = checkSession(input());
  assert.deepEqual(r.failures, []);
  assert.equal(r.ok, true);
  assert.equal(checkSession(input({ live: live({ presence: "waiting-external" }) })).ok, true);
});
test("check: each live-file condition fails alone", () => {
  assert.deepEqual(codes(input({ live: live({ heartbeatAt: new Date(NOW - 91_000).toISOString() }) })), ["heartbeat"]);
  assert.deepEqual(codes(input({ pidAlive: () => false })), ["pid-dead"]);
  assert.deepEqual(codes(input({ live: live({ presence: "working" }) })), ["not-idle"]);
  assert.deepEqual(codes(input({ live: live({ blockedOn: "parent", presence: "idle" }) })), ["blocked"]);
  assert.deepEqual(codes(input({ live: live({ runs: [{ endedAt: null }] as LiveRec["runs"] }) })), ["run-open"]);
  assert.deepEqual(codes(input({ live: live({ tasks: [{}] as LiveRec["tasks"] }) })), ["task-running"]);
});
test("check: an open dialog fails twice (blockedOn and presence)", () => {
  const c = codes(input({ live: live({ blockedOn: "owner", presence: "needs-you" }) }));
  assert.ok(c.includes("blocked") && c.includes("not-idle"));
});
test("check: own test run (owner session:<pid>:) fails; another owner, a dead pid or a finished state does not", () => {
  const run = { state: "running", pid: 900, owner: "session:100:abcd" };
  assert.deepEqual(codes(input({ testRuns: [run] })), ["test-run"]);
  assert.deepEqual(codes(input({ testRuns: [{ ...run, state: "waiting" }] })), ["test-run"]);
  assert.deepEqual(codes(input({ testRuns: [{ ...run, owner: "session:101:abcd" }] })), []);
  assert.deepEqual(codes(input({ testRuns: [{ ...run, owner: "launch:9" }] })), []);
  assert.deepEqual(codes(input({ testRuns: [{ ...run, state: "done" }] })), []);
  assert.deepEqual(codes(input({ testRuns: [run], pidAlive: (p) => p !== 900 })), []);
});
test("check: open share of the session fails; closed, expired or another session's does not", () => {
  const s = { sessionId: SID, expiresAt: NOW + 1000 };
  assert.deepEqual(codes(input({ shares: [s] })), ["share-open"]);
  assert.deepEqual(codes(input({ shares: [{ ...s, closed: true }] })), []);
  assert.deepEqual(codes(input({ shares: [{ ...s, expiresAt: NOW - 1 }] })), []);
  assert.deepEqual(codes(input({ shares: [{ ...s, sessionId: "other" }] })), []);
});
test("check: draft, owner script and joined share fail", () => {
  assert.deepEqual(codes(input({ live: live({ editorEmpty: false }) })), ["draft"]);
  assert.deepEqual(codes(input({ live: live({ scriptJob: true }) })), ["script-job"]);
  assert.deepEqual(codes(input({ live: live({ shareJoined: true }) })), ["share-joined"]);
});
test("check: older code without the new fields passes with three dialog lines; a Pi stamp with a missing boolean fails", () => {
  const old = live({ pi: undefined, editorEmpty: undefined, scriptJob: undefined, shareJoined: undefined });
  const r = checkSession(input({ live: old }));
  assert.equal(r.ok, true);
  assert.equal(r.notes.length, 3);
  assert.match(r.notes.join("|"), /draft/);
  assert.match(r.notes.join("|"), /owner script/);
  assert.match(r.notes.join("|"), /shared plan/);
  assert.deepEqual(codes(input({ live: live({ scriptJob: undefined }) })), ["live-fields"]);
  assert.deepEqual(checkSession(input()).notes, []);
});
test("check: hc conditions fail alone; a missing field is a failed check", () => {
  assert.deepEqual(codes(input({ hc: null })), ["hc-missing"]);
  assert.deepEqual(codes(input({ hc: hcShell({ state: "finished" }) })), ["hc-state"]);
  assert.deepEqual(codes(input({ hc: hcShell({ status: { app: "vim", state: "idle" } }) })), ["hc-app"]);
  assert.deepEqual(codes(input({ hc: hcShell({ status: { app: "pi", state: "working" } }) })), ["hc-working"]);
  assert.deepEqual(codes(input({ hc: hcShell({ status: { app: "pi", state: "blocked" } }) })), ["hc-working"]);
  assert.deepEqual(codes(input({ hc: hcShell({ records: { a: { state: "working" } } }) })), ["hc-record"]);
  assert.deepEqual(codes(input({ hc: hcShell({ address: "t9" }) })), ["hc-terminal"]);
  assert.deepEqual(codes(input({ hc: hcShell({ status: { app: "pi" } }) })), ["hc-field"]);
  assert.deepEqual(codes(input({ hc: hcShell({ foreground: undefined }) })), ["hc-field"]);
  assert.deepEqual(codes(input({ hc: hcShell({ foreground: { pid: 7, cwd: "/w" } }) })), ["kind-shell"]);
});
test("check: the last hc read refuses working and blocked", () => {
  assert.equal(lastHcCheck(hcShell()).length, 0);
  assert.equal(lastHcCheck(hcShell({ status: { app: "pi", state: "working" } }))[0].code, "hc-working");
  assert.equal(lastHcCheck(null)[0].code, "hc-field");
});
test("check: a hand kind never passes", () => {
  assert.ok(codes(input({ kind: "hand" })).includes("hand"));
});

test("round restartable: all facts good, then each missing fact alone", () => {
  const rr = (o: Partial<RoundFacts>) => roundRestartable(facts(o), SID, NOW).map((r) => r.code);
  assert.deepEqual(rr({}), []);
  assert.deepEqual(rr({ status: "closed" }), ["round-not-open"]);
  assert.deepEqual(rr({ backend: "herdr" }), ["round-backend"]);
  assert.deepEqual(rr({ restartedEpoch: NOW / 1000 - 30 }), ["round-starting"]);
  assert.deepEqual(rr({ restartedEpoch: NOW / 1000 - 61 }), []);
  assert.deepEqual(rr({ lockFresh: true }), ["round-locked"]);
  assert.deepEqual(rr({ parent: "abc@host" }), ["round-parent"]);
  assert.deepEqual(rr({ parent: null }), ["round-parent"]);
  assert.deepEqual(rr({ handoffParentFile: false }), ["round-handoff"]);
  assert.deepEqual(rr({ liveJsonSessionId: "other" }), ["round-live-json"]);
  assert.deepEqual(rr({ cwd: "" }), ["round-cwd"]);
  assert.deepEqual(roundRestartable(null, SID, NOW).map((r) => r.code), ["round-facts"]);
  assert.deepEqual(codes(input({ kind: "round", round: facts({ lockFresh: true }) })), ["round-locked"]);
});

test("quit outcome: shell quit, terminal closed, nested shell, did not quit with the Esc hint", () => {
  const q = (o: Partial<Parameters<typeof quitOutcome>[0]>) => quitOutcome({ kind: "shell", rootPid: 50, piPid: 100, hc: hcShell({ foreground: { pid: 50, cwd: "/w" } }), piAlive: false, final: false, ...o });
  assert.equal(q({}).outcome, "quit");
  assert.equal(q({ hc: hcShell({ state: "finished" }), piAlive: false }).outcome, "terminal-closed");
  assert.equal(q({ hc: hcShell({ foreground: { pid: 77, cwd: "/w" } }) }).outcome, "pending");
  assert.equal(q({ hc: hcShell({ foreground: { pid: 77, cwd: "/w" } }), final: true }).outcome, "shell-not-in-front");
  assert.equal(q({ piAlive: true }).outcome, "pending");
  const no = q({ piAlive: true, final: true });
  assert.equal(no.outcome, "did-not-quit");
  assert.equal(no.hint, ESC_HINT);
  assert.equal(q({ hc: null, piAlive: false, final: true }).outcome, "did-not-quit");
});
test("quit outcome round: finished terminal or dead pid is done", () => {
  const q = (o: Partial<Parameters<typeof quitOutcome>[0]>) => quitOutcome({ kind: "round", rootPid: 100, piPid: 100, hc: hcShell(), piAlive: true, final: false, ...o });
  assert.equal(q({ hc: hcShell({ state: "finished" }) }).outcome, "quit");
  assert.equal(q({ piAlive: false }).outcome, "quit");
  assert.equal(q({}).outcome, "pending");
  assert.equal(q({ final: true }).outcome, "did-not-quit");
});

test("resume keys: line-clear keys first (ctrl+e ctrl+u on POSIX, escape on win32), then the fixed command and the id", () => {
  const k = resumeKeys(SID, "darwin")!;
  assert.deepEqual(k.slice(0, 2), ["ctrl+e", "ctrl+u"]);
  assert.equal(k.slice(2).join(" "), ["p", "i", "space", "-", "-", ...Array.from("session"), "space", ...Array.from(SID), "enter"].join(" "));
  assert.deepEqual(resumeKeys(SID, "win32")!.slice(0, 1), ["escape"]);
  assert.ok(resumeKeys(SID, "linux")!.every((x) => !x.includes("_") && !x.includes(":")), "no key hc refuses");
  assert.equal(resumeKeys("not-a-uuid", "linux"), null);
  assert.equal(resumeKeys(SID.toUpperCase(), "linux"), null);
  assert.equal(resumeKeys(`${SID};rm`, "linux"), null, "no field text reaches the keys");
});
test("start again: shell in front in the session's folder gets keys; every other case gets the hand line", () => {
  const sd = (a: string, b: string) => a === b;
  const root = hcShell({ foreground: { pid: 50, cwd: "/w" } });
  const s = (o: Partial<Parameters<typeof startAgain>[0]> = {}) => startAgain({ kind: "shell", sessionId: SID, cwd: "/w", hc: root, sameDir: sd, platform: "darwin", ...o });
  assert.equal(s().action, "keys");
  const code = (d: ReturnType<typeof s>) => (d.action === "hand" ? d.reason.code : d.action);
  assert.equal(code(s({ hc: hcShell({ foreground: { pid: 77, cwd: "/w" } }) })), "shell-not-in-front");
  assert.equal(code(s({ hc: hcShell({ foreground: { pid: 50, cwd: "/other" } }) })), "other-folder");
  assert.equal(code(s({ hc: null })), "hc-field");
  assert.equal(code(s({ hc: hcShell({ state: "finished", foreground: { pid: 50, cwd: "/w" } }) })), "hc-field");
  assert.equal(code(s({ sessionId: "x" })), "session-id");
  assert.equal(code(s({ kind: "hand" })), "hand");
  assert.deepEqual(s({ kind: "round", roundTarget: "job@mac" }), { action: "restart", target: "job@mac" });
  assert.equal(code(s({ kind: "round" })), "round-target");
});

test("verify: new pid, fresh heartbeat, installed stamps; else not verified", () => {
  const cur = live({ pid: 200, harness: installed.harness });
  const v = (l: LiveRec | null, o: Partial<Parameters<typeof verifyStart>[0]> = {}) => verifyStart({ sessionId: SID, oldPid: 100, live: l, now: NOW, pidAlive: alive, installed, stamps: true, ...o });
  assert.equal(v(cur).ok, true);
  assert.equal(v(null).ok, false);
  assert.equal(v(live({ pid: 100, harness: installed.harness })).ok, false);
  assert.equal(v({ ...cur, heartbeatAt: new Date(NOW - 120_000).toISOString() }).ok, false);
  assert.equal(v({ ...cur, harness: { version: "0.1", commit: null } }).ok, false);
  assert.equal(v({ ...cur, harness: { version: "0.1", commit: null } }, { stamps: false }).ok, true);
  assert.equal(v(cur, { pidAlive: () => false }).ok, false);
});

test("lost waits: timers and pr are not listed; the rest is; at the cap the dialog adds 'and possibly more'", () => {
  assert.deepEqual(lostWaits([{ kind: "timer", note: "t" }, { kind: "pr", note: "p" }]), []);
  assert.deepEqual(lostWaits([{ kind: "file", note: "a.txt" }, { kind: "pressure", note: "p" }, { kind: "ci" }]), ["file: a.txt", "pressure: p", "ci"]);
  const many = Array.from({ length: WAITS_CAP }, () => ({ kind: "timer" }));
  assert.deepEqual(lostWaits(many), ["and possibly more"]);
  assert.deepEqual(lostWaits(many.slice(1)), []);
  assert.deepEqual(lostWaits(undefined), []);
});
test("dialog text lists each session with losses and notes, then the skipped with reasons", () => {
  const t = dialogText([{ name: "job", machine: "m1", cwd: "/w", kind: "round", losses: ["file: a"], notes: ["older code"] }], [{ name: "x", reasons: [{ code: "draft", text: "draft" }] }]);
  assert.match(t, /^restart 1 session:/);
  assert.match(t, /job@m1 \(round\) in \/w/);
  assert.match(t, /loses the wait file: a/);
  assert.match(t, /older code/);
  assert.match(t, /skipped:\nx: draft/);
});

test("order: shell first, then rounds whose parent is not in the list or is back, then the rest", () => {
  const e = [
    { n: "child", kind: "round" as const, id: "c", parent: "p" },
    { n: "parent", kind: "round" as const, id: "p", parent: "top" },
    { n: "shell", kind: "shell" as const, id: "s", parent: null },
    { n: "other", kind: "round" as const, id: "o", parent: "gone" },
  ];
  assert.deepEqual(orderEntries(e).map((x) => x.n), ["shell", "parent", "other", "child"]);
  assert.deepEqual(orderEntries(e, new Set(["p"])).map((x) => x.n), ["shell", "child", "parent", "other"]);
});

const qe = (o: Partial<QuitEntry> = {}): QuitEntry => ({ machine: null, terminal: "t1", sessionId: SID, label: "job", child: "ic1", kind: "shell", cwd: "/w", rootPid: 50, quitAt: NOW, ...o });
test("quit list: shape with rootPid, 7-day expiry, malformed entries dropped", () => {
  assert.deepEqual(Object.keys(makeQuitEntry(qe())).sort(), ["child", "cwd", "kind", "label", "machine", "quitAt", "rootPid", "sessionId", "terminal"]);
  const day = 24 * 3600 * 1000;
  assert.equal(pruneQuit([qe({ quitAt: NOW - 7 * day }), qe({ quitAt: NOW - 7 * day - 1 })], NOW).length, 1);
  assert.equal(parseQuitList([qe(), { terminal: "t" }, null, qe({ kind: "hand" as never })]).length, 1);
  assert.equal(parseQuitList({ entries: [qe()] }).length, 1);
  assert.deepEqual(parseQuitList("x"), []);
});
test("resume: already running drops the entry; a reused terminal (root pid differs) gets the hand line; the same root pid resumes", () => {
  const base = { entry: qe(), live: null, now: NOW, pidAlive: alive, hc: hcShell({ pid: 50, foreground: { pid: 50, cwd: "/w" } }), sameDir: (a: string, b: string) => a === b, platform: "darwin" };
  assert.equal(resumeDecision(base).action, "keys");
  const run = resumeDecision({ ...base, live: live({ pid: 300 }) });
  assert.equal(run.action, "drop");
  const reused = resumeDecision({ ...base, hc: hcShell({ pid: 51, foreground: { pid: 51, cwd: "/w" } }) });
  assert.equal(reused.action === "hand" && reused.reason.code, "terminal-reused");
  assert.equal(resumeDecision({ ...base, live: live({ pid: 300 }), pidAlive: () => false }).action, "keys", "a live file with a dead pid is not running");
});
test("resume of a round needs the restartable facts and gives the restart target; a remote one uses label@machine", () => {
  const base = { entry: qe({ kind: "round" }), live: null, now: NOW, pidAlive: alive, hc: null, sameDir: () => true, platform: "darwin", round: facts() };
  assert.deepEqual(resumeDecision(base), { action: "restart", target: "ic1" });
  assert.deepEqual(resumeDecision({ ...base, entry: qe({ kind: "round", machine: "m1" }) }), { action: "restart", target: "job@m1" });
  const bad = resumeDecision({ ...base, round: facts({ lockFresh: true }) });
  assert.equal(bad.action === "hand" && bad.reason.code, "round-locked");
});

test("remote terminal id: only the existing id form reaches hc", () => {
  assert.equal(remoteTerminalOk("t1n4"), true);
  assert.equal(remoteTerminalOk("a.b_c-1"), true);
  for (const bad of ["", "a/b", "a b", "t1;x", "x".repeat(65), "$(x)", 5, null]) assert.equal(remoteTerminalOk(bad), false, String(bad));
  assert.equal(remoteAddress("mac", "t1"), "mac/t1");
  assert.equal(remoteAddress("mac", "t1 x"), null);
  assert.equal(remoteAddress("", "t1"), null);
  const e = resumeDecision({ entry: qe({ machine: "m1", terminal: "t 1" }), live: null, now: NOW, pidAlive: alive, hc: hcShell(), sameDir: () => true, platform: "darwin" });
  assert.equal(e.action === "hand" && e.reason.code, "terminal-id");
});

test("isRunning: fresh heartbeat and living pid only", () => {
  assert.equal(isRunning(live(), NOW, alive), true);
  assert.equal(isRunning(live({ state: "done" }), NOW, alive), false);
  assert.equal(isRunning(live(), NOW, () => false), false);
  assert.equal(isRunning(null, NOW, alive), false);
});

test("checkSession: hasHistory false fails with no-history; true or absent does not", () => {
  assert.ok(codes(input({ hasHistory: false })).includes("no-history"));
  assert.ok(!codes(input({ hasHistory: true })).includes("no-history"));
  assert.ok(!codes(input()).includes("no-history"));
});
