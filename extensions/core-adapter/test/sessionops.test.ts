// foreman_session_restart (sessionops.ts) with injected hc, facts, dialog and restart deps: the sequencing, the dialog, the lock, the quit list, the scope.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { CHILD_REFUSAL } from "../session.ts";
import { LOCK_HELD, NO_UI_REFUSAL, parseParams, remoteFacts } from "../sessionops.ts";
import { NOW, RESUME_KEYS, UUID_A, UUID_B, lockFile, quitFile, rig } from "./_sessionops-rig.ts";

const shell = { id: UUID_A, pid: 4242, term: "t1", rootPid: 100, label: "alpha" };
const round = { id: UUID_B, pid: 5252, term: "t2", rootPid: 5252, label: "beta", round: true };
const readQuit = (agentDir: string): unknown[] => {
  try {
    return (JSON.parse(fs.readFileSync(quitFile(agentDir), "utf8")) as { entries: unknown[] }).entries;
  } catch {
    return [];
  }
};

test("shell session: one dialog, Ctrl+D, the fixed resume keys, verified, quit entry removed, trace record without screen text", async (t) => {
  const r = rig(t, [shell]);
  const res = await r.call({ sessions: ["alpha"] });
  assert.equal(r.dialogs.length, 1);
  assert.match(r.dialogs[0]!.spec.detail!.join("\n"), /alpha \(shell\)/);
  assert.deepEqual(r.keys.map((k) => k.replace("t1 ", "")), ["ctrl+d", ...RESUME_KEYS]);
  assert.match(res.text, /alpha \(shell\): restarted/);
  assert.deepEqual(readQuit(r.agentDir), []);
  assert.deepEqual(r.traces.map((x) => [x.event, x.mode, x.kind, x.outcome]), [["session_ops", "restart", "shell", "restarted"]]);
  assert.equal(fs.existsSync(lockFile(r.agentDir)), false, "the lock is released");
});

test("round: the restart command starts it (target is the child id); no resume keys typed", async (t) => {
  const r = rig(t, [round]);
  const res = await r.call({ all: true });
  assert.deepEqual(r.keys, ["t2 ctrl+d"]);
  assert.deepEqual(r.restarts, ["child-beta"]);
  assert.match(res.text, /beta \(round\): restarted/);
});

test("a dry run shows the steps, no dialog and no key; it works without a UI", async (t) => {
  const r = rig(t, [shell, round], { confirm: "none" });
  const res = await r.call({ all: true, dryRun: true }, null);
  assert.equal(res.decision, "dry-run");
  assert.match(res.text, /alpha .*would check again, quit with Ctrl\+D, then type the resume command/);
  assert.match(res.text, /beta .*restart command/);
  assert.deepEqual(r.keys, []);
});

test("no UI: a real run is refused with its own text and presses no key", async (t) => {
  const r = rig(t, [shell], { confirm: "none" });
  const res = await r.call({ sessions: ["alpha"] }, null);
  assert.equal(res.text, NO_UI_REFUSAL);
  assert.deepEqual(r.keys, []);
});

test("a subagent child is refused", async (t) => {
  const r = rig(t, [shell], { isChild: true });
  assert.equal((await r.call({ all: true })).text, CHILD_REFUSAL);
  assert.deepEqual(r.keys, []);
});

test("parent scope: a session with a parent may target only the sessions it opened", async (t) => {
  const r = rig(t, [shell, round], { hasParent: true });
  r.registry[0]!.parent = "someone-else";
  const named = await r.call({ sessions: ["alpha", "beta"] }, null);
  assert.match(named.text, /alpha: skipped: this session did not open it/);
  assert.match(named.text, /beta: skipped: this session did not open it/);
  assert.deepEqual(r.keys, []);
  const r2 = rig(t, [round], { hasParent: true });
  await r2.call({ sessions: ["beta"] });
  assert.deepEqual(r2.keys, ["t2 ctrl+d"]);
});

test("your own session is never restarted: it gets its command", async (t) => {
  const r = rig(t, [shell], { self: UUID_A });
  const res = await r.call({ all: true }, null);
  assert.match(res.text, new RegExp(`^alpha: not touched; quit it \\(/quit\\), then in the folder "[^"]+": pi --session ${UUID_A} \\(this is your own session \\(it cannot restart itself\\)\\)$`));
  assert.deepEqual(r.keys, []);
  assert.equal(r.dialogs.length, 0);
});

test("an abort withdraws the dialog and presses no key", async (t) => {
  const r = rig(t, [shell]);
  const ac = new AbortController();
  const p = r.call({ sessions: ["alpha"] }, null, ac.signal);
  for (let i = 0; i < 50 && r.dialogs.length === 0; i++) await new Promise((x) => setImmediate(x));
  assert.equal(r.dialogs.length, 1);
  ac.abort();
  const res = await p;
  assert.equal(res.decision, "cancelled");
  assert.deepEqual(r.keys, []);
  assert.equal(fs.existsSync(lockFile(r.agentDir)), false);
});

test("No does nothing", async (t) => {
  const r = rig(t, [shell]);
  const res = await r.call({ sessions: ["alpha"] }, false);
  assert.equal(res.decision, "declined");
  assert.deepEqual(r.keys, []);
});

test("lock held: no dialog, nothing acted on; a lock of a dead pid or older than 10 minutes is stale", async (t) => {
  const r = rig(t, [shell]);
  fs.mkdirSync(path.dirname(lockFile(r.agentDir)), { recursive: true });
  r.alive.add(777);
  fs.writeFileSync(lockFile(r.agentDir), JSON.stringify({ pid: 777, started: NOW, refreshed: NOW - 1000 }));
  const held = await r.call({ sessions: ["alpha"] }, null);
  assert.equal(held.text, LOCK_HELD);
  assert.equal(r.dialogs.length, 0, "the peek comes before the dialog");
  fs.writeFileSync(lockFile(r.agentDir), JSON.stringify({ pid: 777, started: NOW, refreshed: NOW - 11 * 60_000 }));
  assert.match((await r.call({ sessions: ["alpha"] })).text, /restarted/);
  const r2 = rig(t, [shell]);
  fs.mkdirSync(path.dirname(lockFile(r2.agentDir)), { recursive: true });
  fs.writeFileSync(lockFile(r2.agentDir), JSON.stringify({ pid: 888, started: NOW, refreshed: NOW }));
  assert.match((await r2.call({ sessions: ["alpha"] })).text, /restarted/, "dead holder pid: stale");
});

test("the lock is taken after the Yes: one that appears while the dialog is open stops the call with no key", async (t) => {
  const r = rig(t, [shell]);
  const p = r.call({ sessions: ["alpha"] }, null);
  for (let i = 0; i < 50 && r.dialogs.length === 0; i++) await new Promise((x) => setImmediate(x));
  r.alive.add(777);
  fs.mkdirSync(path.dirname(lockFile(r.agentDir)), { recursive: true });
  fs.writeFileSync(lockFile(r.agentDir), JSON.stringify({ pid: 777, started: NOW, refreshed: NOW }));
  r.dialogs[0]!.answer(true);
  assert.equal((await p).text, LOCK_HELD);
  assert.deepEqual(r.keys, []);
});

test("state changed after the Yes: the session is skipped with its reason and no key is pressed", async (t) => {
  const r = rig(t, [shell]);
  const p = r.call({ sessions: ["alpha"] }, null);
  for (let i = 0; i < 50 && r.dialogs.length === 0; i++) await new Promise((x) => setImmediate(x));
  r.st.get(UUID_A)!.presence = "working";
  r.dialogs[0]!.answer(true);
  const res = await p;
  assert.match(res.text, /alpha \(shell\): skipped: it is not idle \(working\)/);
  assert.deepEqual(r.keys, []);
  assert.deepEqual(readQuit(r.agentDir), []);
});

test("the last hc read says working: skipped, no key, no entry left", async (t) => {
  const r = rig(t, [shell]);
  let gets = 0;
  const base = r.d.hc;
  r.d.hc = async (a, ms, s, i) => {
    const res = await base(a, ms, s, i);
    if (a[0] === "get" && ++gets === 2) r.st.get(UUID_A)!.hcStatus = "working"; // after the re-check's get: the pre-key get reads working
    return res;
  };
  const res = await r.call({ sessions: ["alpha"] });
  assert.match(res.text, /skipped: the terminal reads working/);
  assert.deepEqual(r.keys, []);
  assert.deepEqual(readQuit(r.agentDir), []);
});

test("an unsent draft, a missing hc field and an unknown name are skipped with their reasons", async (t) => {
  const r = rig(t, [{ ...shell, editorEmpty: false }]);
  const res = await r.call({ sessions: ["alpha", "nobody"] }, null);
  assert.match(res.text, /alpha: skipped: the input line holds an unsent draft/);
  assert.match(res.text, /nobody: skipped: no running session of that name/);
  assert.deepEqual(r.keys, []);
});

test("did not quit: reported with the Esc hint, nothing more pressed, entry removed", async (t) => {
  const r = rig(t, [{ ...shell, ignoreQuit: true }]);
  const res = await r.call({ sessions: ["alpha"] });
  assert.match(res.text, /did not quit; press Esc in that terminal/);
  assert.deepEqual(r.keys, ["t1 ctrl+d"]);
  assert.deepEqual(readQuit(r.agentDir), []);
});

test("an abort after the exit key lets that session's start finish and leaves the next session alone", async (t) => {
  const ac = new AbortController();
  const second = { id: "99999999-7777-8888-9999-000000000000", pid: 6262, term: "t3", rootPid: 300, label: "gamma" };
  const r = rig(t, [{ ...shell, afterQuit: () => ac.abort() }, second]);
  const res = await r.call({ all: true }, true, ac.signal);
  assert.match(res.text, /alpha \(shell\): restarted/);
  assert.equal(r.keys.some((k) => k.startsWith("t3")), false, "the next session is not touched");
  assert.match(res.text, /cancelled/);
});

test("mode quit records the session; mode resume starts it again and removes the entry; a running one is dropped", async (t) => {
  const r = rig(t, [shell]);
  const q = await r.call({ sessions: ["alpha"], mode: "quit" });
  assert.match(q.text, /alpha \(shell\): quit; start it again with mode resume/);
  assert.deepEqual(r.keys, ["t1 ctrl+d"]);
  const entries = readQuit(r.agentDir) as { sessionId: string; rootPid: number; terminal: string }[];
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0]!.sessionId, entries[0]!.rootPid, entries[0]!.terminal], [UUID_A, 100, "t1"]);
  r.dialogs.length = 0;
  const res = await r.call({ sessions: ["alpha"], mode: "resume" });
  assert.match(res.text, /alpha \(shell\): resumed/);
  assert.deepEqual(readQuit(r.agentDir), []);
  assert.equal(r.keys.slice(1).map((k) => k.replace("t1 ", "")).join(" "), RESUME_KEYS.join(" "));
  // an entry for a session that runs: dropped
  fs.writeFileSync(quitFile(r.agentDir), JSON.stringify({ v: 1, entries: [{ ...entries[0], quitAt: NOW }] }));
  r.dialogs.length = 0;
  const again = await r.call({ all: true, mode: "resume" });
  assert.match(again.text, /already running; removed from the quit list/);
  assert.deepEqual(readQuit(r.agentDir), []);
});

test("resume of a reused terminal (another root pid) types nothing and gives the hand line", async (t) => {
  const r = rig(t, [{ ...shell, ignoreQuit: false }]);
  await r.call({ sessions: ["alpha"], mode: "quit" });
  r.st.get(UUID_A)!.rootPid = 999;
  r.dialogs.length = 0;
  const before = r.keys.length;
  const res = await r.call({ sessions: ["alpha"], mode: "resume" });
  assert.match(res.text, /the terminal id was reused by another shell\); in the folder/);
  assert.equal(r.keys.length, before);
});

test("quit entry exists before the exit key in restart mode (a call that dies between quit and start leaves it)", async (t) => {
  let seen: unknown[] = [];
  const r = rig(t, [shell]);
  r.st.get(UUID_A)!.afterQuit = () => {
    seen = readQuit(r.agentDir);
  };
  await r.call({ sessions: ["alpha"] });
  assert.equal(seen.length, 1);
  assert.deepEqual(readQuit(r.agentDir), []);
});

test("hc absent: every session gets its command, no dialog, no key", async (t) => {
  const r = rig(t, [shell, round], { hcPresent: false });
  const res = await r.call({ all: true }, null);
  assert.equal(r.dialogs.length, 0);
  assert.deepEqual(r.keys, []);
  assert.match(res.text, new RegExp(`alpha: hc is not available, nothing was typed; quit it \\(/quit\\), then in the folder "[^"]+": pi --session ${UUID_A} \\(the terminal cannot be read\\)`));
  assert.match(res.text, /beta: hc is not available, nothing was typed; foreman session restart beta/);
});

test("a custom settings folder and an unusual session id are printed, never restarted", async (t) => {
  const r = rig(t, [{ ...shell, id: "not-a-uuid-at-all" }]);
  const res = await r.call({ sessions: ["alpha"] }, null);
  assert.match(res.text, /not touched; resume it from its own terminal \(its session id is not a valid UUID, so no command is printed\) \(the session id is not a UUID\)/);
  assert.doesNotMatch(res.text, /pi --session/);
  const f0 = rig(t, [shell]).facts();
  const r2 = rig(t, [shell], { facts: async () => ({ ok: true, facts: { ...f0, defaultAgentDir: false } }) });
  const t2 = (await r2.call({ sessions: ["alpha"] }, null)).text;
  assert.ok(t2.includes(`pi --session ${UUID_A} --agent-dir '${r2.agentDir}' (a custom settings folder)`), t2);
  assert.deepEqual(r2.keys, []);
});

test("params: exactly one of sessions and all, a known mode and machine", () => {
  const bad = (p: Record<string, unknown>): string => (parseParams(p, ["box"]) as { text?: string }).text ?? "ok";
  assert.match(bad({}), /exactly one of sessions and all/);
  assert.match(bad({ sessions: ["a"], all: true }), /exactly one/);
  assert.match(bad({ all: true, mode: "kill" }), /mode is restart, quit or resume/);
  assert.match(bad({ all: true, machine: "nope" }), /machine is one of sessions.machines/);
  assert.equal(bad({ all: true, machine: "box" }), "ok");
});

test("remote: a machine without the subcommand answers 'update pi-foreman on <machine>'", async () => {
  const env = (code: number, stderr: string) => ({ code: 0, stdout: Buffer.from(JSON.stringify({ code, stdout: "", stderr: Buffer.from(stderr).toString("base64"), timed_out: false })), stderr: "", timedOut: false, overflow: false });
  const seen: string[][] = [];
  const r = await remoteFacts(async (a) => (seen.push(a), env(2, "usage: foreman a|b|c")), "box", ["foreman"]);
  assert.deepEqual(r, { ok: false, why: "update pi-foreman on box (it has no `session-ops state` command)" });
  assert.deepEqual(seen[0]!.slice(0, 4), ["exec", "--on", "box", "--timeout"]);
  assert.deepEqual(seen[0]!.slice(-4), ["foreman", "session-ops", "state", "--json"]);
});

test("remote: keys go to <machine>/<terminal>; a terminal id of the wrong form is skipped with no key", async (t) => {
  const base = rig(t, [shell]);
  const f = base.facts();
  const r = rig(t, [shell], { facts: async (m) => (m ? { ok: true, facts: f } : { ok: true, facts: { ...f, sessions: [], registry: [] } }) });
  const res = await r.call({ sessions: ["alpha@box"] });
  assert.equal(r.keys[0], "box/t1 ctrl+d");
  assert.match(res.text, /alpha@box \(shell\)/);
  const f2 = rig(t, [{ ...shell, term: "t1 x" }]).facts();
  const bad2 = rig(t, [shell], { facts: async (m) => (m ? { ok: true, facts: f2 } : { ok: true, facts: { ...f2, sessions: [] } }) });
  const out = await bad2.call({ sessions: ["alpha@box"] }, null);
  assert.match(out.text, /the terminal id has the wrong form/);
  assert.deepEqual(bad2.keys, []);
});

test("a session with no session file yet is skipped before any key, with the no-history reason", async (t) => {
  const r = rig(t, [{ ...shell, noHistory: true }]);
  const res = await r.call({ sessions: ["alpha"] }, null);
  assert.match(res.text, /alpha: skipped: it has no saved history yet \(no message sent\), so it cannot be resumed/);
  assert.deepEqual(r.keys, []);
  assert.equal(r.dialogs.length, 0);
  assert.deepEqual(readQuit(r.agentDir), []);
});

test("a session whose session file path is unknown keeps the current behaviour (no history field: restarted)", async (t) => {
  const r = rig(t, [shell]);
  const res = await r.call({ sessions: ["alpha"] });
  assert.match(res.text, /alpha \(shell\): restarted/);
});

test("a shell start that is not verified tells the owner to look at the terminal (Pi may wait at a question); no extra key is typed", async (t) => {
  const r = rig(t, [{ ...shell, noRestartLive: true }]);
  const res = await r.call({ sessions: ["alpha"] });
  assert.match(res.text, /alpha \(shell\): started, not verified/);
  assert.match(res.text, /look at that terminal: Pi may wait at a question \(for example the folder trust question\)/);
  assert.deepEqual(r.keys.map((k) => k.replace("t1 ", "")), ["ctrl+d", ...RESUME_KEYS]);
});

test("mode resume reports resumed, mode restart reports restarted", async (t) => {
  const r = rig(t, [shell]);
  await r.call({ sessions: ["alpha"], mode: "quit" });
  r.dialogs.length = 0;
  const res = await r.call({ sessions: ["alpha"], mode: "resume" });
  assert.match(res.text, /alpha \(shell\): resumed: running on a new process/);
  assert.doesNotMatch(res.text, /restarted/);
});

test("a dry run lists per session the waits that would be lost and the older-code warning, as the dialog does", async (t) => {
  const r = rig(t, [{ ...shell, waits: [{ kind: "file", note: "x.txt" }, { kind: "timer", note: "t" }] }], { confirm: "none" });
  const res = await r.call({ all: true, dryRun: true }, null);
  assert.equal(res.decision, "dry-run");
  assert.match(res.text, /alpha .*would check again[^\n]*\n  loses the wait file: x\.txt/);
  assert.doesNotMatch(res.text, /timer/);
  assert.deepEqual(r.keys, []);
});
