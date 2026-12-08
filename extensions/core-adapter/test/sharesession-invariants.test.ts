// Invariants of the session poller: never rejects, stops after shutdown, honest restart notice, one warning per outage.
// I1: after shutdown() the poller never runs again (comment at sharesession.ts:448 "polling always stops").
// I2: the timer callback `void this.pollOnce()` never yields a rejected promise (an unhandled rejection ends the Pi process).
// I3: the owner is told "the share server was restarted" only when a server was started.
// I4: httpShareHealth resolves null for a record nothing can answer (contract: "Null when nothing answers").
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ShareSession } from "../sharesession.ts";
import type { ShareIo } from "../sharesession.ts";
import { httpShareHealth, readShareServer } from "../shareserver.ts";

const NOW = 1_800_000_000_000;

function fixture(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sharesession-inv-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const showDir = path.join(root, "show", "sid");
  fs.mkdirSync(path.join(showDir, "pages"), { recursive: true });
  fs.writeFileSync(path.join(showDir, "pages", "plan.html"), "<html><body><h1>My plan</h1></body></html>");
  fs.writeFileSync(path.join(showDir, "pages", "pages.json"), JSON.stringify({ v: 1, pages: [{ id: "plan", kind: "plan", title: "My plan", state: "draft", version: 1, at: "2026-01-01T00:00:00Z", file: "plan.html" }], events: [] }));
  fs.writeFileSync(path.join(root, "plan-x.md"), "# My plan\n");
  const rec = { v: 1 as const, pid: 1, controlPort: 1234, controlKey: "k", publicPort: 47318, version: "1", startedAt: 1 };
  const share = { shareId: "abcdefghijklmnopqrstuvwxyz", pin: "111111", expiresAt: NOW + 8 * 3_600_000, fingerprint256: "AA", url: "https://h/s/x/" };
  const st = {
    up: true,
    rec,
    newServerOnSpawn: false,
    pendingAnswer: (): { status: number; json: Record<string, unknown> } | null => ({ status: 200, json: { ok: true, seq: 0, comments: [] } }),
    calls: [] as string[],
    spawned: 0,
    spawnThrows: false,
    sleeps: [] as (() => void)[],
    manualSleep: false,
    confirmGate: null as null | Promise<void>,
    healthThrows: false,
    timers: [] as (() => void)[],
    stopped: 0,
    notes: [] as string[],
    statusAnswer: null as null | (() => { status: number; json: Record<string, unknown> } | null | Promise<{ status: number; json: Record<string, unknown> } | null>),
    pendingHook: null as null | (() => Promise<{ status: number; json: Record<string, unknown> } | null>),
    closed: 0,
    sent: 0,
    closeGate: null as null | Promise<void>,
    openGate: null as null | Promise<void>,
  };
  const io: ShareIo = {
    now: () => NOW,
    readServer: () => (st.up ? st.rec : null),
    openShare: () => false,
    health: async () => (st.healthThrows ? Promise.reject(Object.assign(new RangeError("port"), { code: "ERR_SOCKET_BAD_PORT" })) : st.up ? { pid: 1, version: "1", controlPort: 1234 } : null),
    control: async (_r, cmd) => {
      if (!st.up) return null;
      st.calls.push(cmd);
      if (cmd === "open") return (await st.openGate, { status: 200, json: { ok: true, ...share } });
      if (cmd === "close") {
        st.closed += 1;
        await st.closeGate;
      }
      if (cmd === "status" && st.statusAnswer) return st.statusAnswer();
      if (cmd === "pending" && st.pendingHook) return st.pendingHook();
      if (cmd === "status") return { status: 200, json: { ok: true, share: { ...share, commentsOpen: true, locked: false, comments: 0 } } };
      if (cmd === "pending") return st.pendingAnswer();
      return { status: 200, json: { ok: true } };
    },
    spawn: () => {
      if (st.spawnThrows) throw new Error("spawn ENOMEM");
      st.spawned += 1;
      if (st.newServerOnSpawn) st.rec = { ...rec, pid: 2, startedAt: 2 };
    },
    readCert: () => null,
    hostname: () => "h",
    sleep: () => (st.manualSleep ? new Promise<void>((r) => st.sleeps.push(r)) : Promise.resolve()),
  };
  const ctx = { hasUI: true, ui: { notify: (text: string) => void st.notes.push(text), confirm: async () => (await st.confirmGate, true) }, isIdle: () => true };
  const s = new ShareSession({
    io,
    isChild: false,
    sessionId: "sid",
    showDir: () => showDir,
    planSource: () => path.join(root, "plan-x.md"),
    config: async () => ({ pages: { share: { port: 47318, host: "h" } } }),
    send: () => void (st.sent += 1),
    every: (_ms, fn) => (st.timers.push(fn), () => void (st.stopped += 1)),
    spawnWait: { tries: 3, pauseMs: 0 },
  });
  return { s, st, ctx: ctx as never, showDir, planFile: path.join(root, "plan-x.md") };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

test("I1: a restart in flight at shutdown(false) does not start the poller again", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  assert.equal(st.timers.length, 1);
  // the server dies: three failed polls, the third starts restart() and waits in ensureServer
  st.up = false;
  st.manualSleep = true;
  await s.pollOnce();
  await s.pollOnce();
  const third = s.pollOnce();
  await tick();
  assert.equal(st.spawned, 1, "restart spawned");
  assert.equal(st.sleeps.length, 1, "restart waits for the server");
  // the session reloads (or is replaced) now
  await s.shutdown(false);
  assert.equal(s.isOpen, false);
  assert.equal(st.stopped, 1);
  // the spawned server comes up; the old restart finishes
  st.up = true;
  st.sleeps.shift()?.();
  await third;
  assert.equal(st.timers.length, 1, "the poller was started again after shutdown");
  assert.equal(s.isOpen, false, "the share was taken over again after shutdown");
});

test("I2: pollOnce does not reject when the restart's spawn throws", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.up = false;
  st.spawnThrows = true;
  await s.pollOnce();
  await s.pollOnce();
  await assert.doesNotReject(s.pollOnce());
});

test("I3: three unanswered polls of a server that still runs give no 'was restarted' message", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.pendingAnswer = () => null; // the control call times out; the health answer still proves the server
  await s.pollOnce();
  await s.pollOnce();
  await s.pollOnce();
  assert.equal(st.spawned, 0, "no server was started");
  assert.deepEqual(st.notes.filter((n) => /was restarted/.test(n)), []);
});

test("I4: a poll whose health or control call rejects (ERR_SOCKET_BAD_PORT) does not reject", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.pendingAnswer = () => null;
  st.healthThrows = true;
  for (let i = 0; i < 5; i++) await assert.doesNotReject(s.pollOnce());
  assert.deepEqual(st.notes.filter((n) => /ERR_|RangeError|port/.test(n)), []);
});

test("I4b: the timer callback swallows a rejected poll", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.up = false;
  st.spawnThrows = true;
  const seen: unknown[] = [];
  const onRej = (e: unknown): void => void seen.push(e);
  process.on("unhandledRejection", onRej);
  t.after(() => process.off("unhandledRejection", onRej));
  for (let i = 0; i < 4; i++) st.timers[0]();
  await tick();
  await tick();
  assert.deepEqual(seen, []);
});

test("I4c: readShareServer takes a record with a control port outside 1-65535 as a bad record", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sharesession-inv-rec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rec = { v: 1, pid: 1, controlPort: 70000, controlKey: "k", publicPort: null, version: "1", startedAt: 1 };
  for (const port of [70000, 0, -1]) {
    fs.writeFileSync(path.join(dir, "server.json"), JSON.stringify({ ...rec, controlPort: port }));
    assert.equal(readShareServer(dir), null, `port ${port}`);
  }
  fs.writeFileSync(path.join(dir, "server.json"), JSON.stringify({ ...rec, controlPort: 65535 }));
  assert.equal(readShareServer(dir)?.controlPort, 65535);
});

test("I5: an open() in flight at shutdown does not adopt the share or start polling", async (t) => {
  const { s, st, ctx } = fixture(t);
  let release: () => void = () => undefined;
  st.confirmGate = new Promise<void>((r) => (release = r));
  const opening = s.run({ action: "open" }, ctx);
  await tick();
  await s.shutdown(false);
  release();
  const r = await opening;
  assert.equal(r.details.ok, false);
  assert.equal(s.isOpen, false);
  assert.equal(st.timers.length, 0, "no poller after shutdown");
  assert.equal(st.calls.includes("open"), false, "the server was never asked to open");
});

test("I5b: an open() waiting for a spawned server at shutdown does not adopt the share", async (t) => {
  const { s, st, ctx } = fixture(t);
  st.manualSleep = true;
  st.up = false;
  const opening = s.run({ action: "open" }, ctx);
  await tick();
  assert.equal(st.sleeps.length, 1, "waiting for the spawned server");
  await s.shutdown(false);
  st.up = true;
  st.sleeps.shift()?.();
  const r = await opening;
  assert.equal(r.details.ok, false);
  assert.equal(s.isOpen, false);
  assert.equal(st.timers.length, 0);
});

test("I6: a server that cannot be restarted gives the 'trying again' warning once; recovery resets it", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.up = false;
  for (let i = 0; i < 12; i++) await s.pollOnce();
  assert.ok(st.spawned >= 3, "restart was tried several times");
  assert.equal(st.notes.filter((n) => /trying again/.test(n)).length, 1);
  // the server comes back through a spawn: a restart notice, and the next outage warns again
  st.up = true;
  await s.pollOnce();
  st.up = false;
  for (let i = 0; i < 6; i++) await s.pollOnce();
  assert.equal(st.notes.filter((n) => /trying again/.test(n)).length, 2);
});

test("I7: a spawned server that comes up gives the 'was restarted' message", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.up = false;
  st.newServerOnSpawn = true;
  st.manualSleep = true;
  await s.pollOnce();
  await s.pollOnce();
  const third = s.pollOnce();
  await tick();
  st.up = true;
  st.sleeps.shift()?.();
  await third;
  assert.equal(st.spawned, 1);
  assert.equal(st.notes.filter((n) => /was restarted/.test(n)).length, 1);
});

const comment = { id: "c1", seq: 1, name: "Ann", text: "hi", at: NOW, anchor: null };

test("R2: a running but slow server (status unanswered) keeps the share and polling, no 'gone' notice", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.pendingAnswer = () => null;
  st.statusAnswer = () => null;
  for (let i = 0; i < 6; i++) await s.pollOnce();
  assert.equal(st.spawned, 0);
  assert.deepEqual(st.notes.filter((n) => /gone after the server restart/.test(n)), []);
  assert.equal(s.isOpen, true);
  assert.equal(st.stopped, 0, "polling kept");
});

test("R2b: an explicit `share: null` answer means gone: notice and clear", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.pendingAnswer = () => null;
  st.statusAnswer = () => ({ status: 200, json: { ok: true, share: null } });
  for (let i = 0; i < 3; i++) await s.pollOnce();
  assert.equal(st.notes.filter((n) => /gone after the server restart/.test(n)).length, 1);
  assert.equal(s.isOpen, false);
});

test("R1: a poll whose pending is in flight at shutdown(true) does not restart polling", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.pendingAnswer = () => null;
  await s.pollOnce();
  await s.pollOnce();
  let rel: (a: null) => void = () => undefined;
  st.pendingHook = () => new Promise((r) => (rel = r));
  const third = s.pollOnce();
  await tick();
  let relClose: () => void = () => undefined;
  st.closeGate = new Promise<void>((r) => (relClose = r));
  const shut = s.shutdown(true); // awaits the close, state still set
  await tick();
  st.manualSleep = true;
  st.up = false;
  rel(null); // would be the third failure -> restart
  await tick();
  relClose();
  await shut;
  st.up = true;
  st.sleeps.shift()?.();
  await third;
  assert.equal(st.timers.length, 1, "poller started again after shutdown");
  assert.equal(s.isOpen, false);
  assert.equal(st.spawned, 0, "no restart attempt after shutdown");
});

test("R3: a poll in flight at shutdown(false) delivers nothing", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  let rel: (a: { status: number; json: Record<string, unknown> }) => void = () => undefined;
  st.pendingHook = () => new Promise((r) => (rel = r as never));
  const p = s.pollOnce();
  await tick();
  await s.shutdown(false);
  rel({ status: 200, json: { ok: true, seq: 1, comments: [comment] } });
  await p;
  assert.equal(st.sent, 0);
});

test("S1: httpShareHealth returns null on a bad port instead of throwing", async () => {
  const rec = { v: 1 as const, pid: 1, controlPort: 70000, controlKey: "k", publicPort: 1, version: "1", startedAt: 1 };
  assert.equal(await httpShareHealth(rec), null);
  assert.equal(await httpShareHealth({ ...rec, controlPort: Number.NaN }), null);
});

test("S2: a shutdown while an open completes leaves the confirmed share open on the server and starts no polling", async (t) => {
  const { s, st, ctx } = fixture(t);
  let release: () => void = () => undefined;
  st.openGate = new Promise<void>((r) => (release = r));
  const opening = s.run({ action: "open" }, ctx);
  await tick();
  assert.equal(st.calls.includes("open"), true, "the server was asked to open");
  await s.shutdown(false);
  release();
  const r = await opening;
  assert.equal(r.details.ok, false);
  assert.equal(st.closed, 0, "the confirmed share must stay open for the next start");
  assert.equal(st.timers.length, 0);
  assert.equal(s.isOpen, false);
});

// ---- no answer is never "share gone" (P1-P3 of the third review, adapted)

function startWorld(t: { after(fn: () => void): void }) {
  const f = fixture(t);
  const { st } = f;
  const x = { exists: true, drops: true, openingAnswer: false, spawned: 0 };
  const rec = { v: 1 as const, pid: 1, controlPort: 1234, controlKey: "k", publicPort: 47318, version: "1", startedAt: 1 };
  const share = { shareId: "abcdefghijklmnopqrstuvwxyz", pin: "111111", expiresAt: NOW + 8 * 3_600_000, fingerprint256: "AA", url: "https://h/s/x/" };
  const io: ShareIo = {
    now: () => NOW,
    readServer: () => (st.up ? rec : null),
    openShare: () => x.exists,
    health: async () => (st.up ? { pid: 1, version: "1", controlPort: 1234 } : null),
    control: async (_r, cmd) => {
      if (!st.up) return null;
      if (cmd === "status") {
        if (x.drops) return null;
        if (x.openingAnswer) return { status: 200, json: { ok: true, share: null, opening: true } };
        return { status: 200, json: { ok: true, share: x.exists ? { ...share, commentsOpen: true, locked: false, comments: 0 } : null } };
      }
      if (cmd === "pending") return { status: 200, json: { ok: true, seq: 0, comments: [] } };
      return { status: 200, json: { ok: true } };
    },
    spawn: () => {
      x.spawned += 1;
      st.up = true;
    },
    readCert: () => null,
    hostname: () => "h",
    sleep: () => Promise.resolve(),
  };
  const s = new ShareSession({
    io,
    isChild: false,
    sessionId: "sid",
    showDir: () => f.showDir,
    planSource: () => f.planFile,
    config: async () => ({ pages: { share: { port: 47318, host: "h" } } }),
    send: () => undefined,
    every: (_ms, fn) => (st.timers.push(fn), () => void (st.stopped += 1)),
    spawnWait: { tries: 3, pauseMs: 0 },
  });
  return { s, st, x, ctx: f.ctx };
}

test("N1 (P1): at start, a running server that does not answer status keeps a resume pending; the next tick resumes, nothing is dropped or said", async (t) => {
  const { s, st, x, ctx } = startWorld(t);
  await s.resume(ctx);
  assert.equal(s.isOpen, false);
  assert.equal(st.timers.length, 1, "polling started to retry");
  assert.deepEqual(st.notes, [], "nothing 'gone' or 'reopen' said");
  x.drops = false;
  st.timers[0]();
  await tick();
  assert.equal(s.isOpen, true, "resumed on the next tick");
  assert.equal(st.notes.filter((n) => /still open/.test(n)).length, 1);
});

test("N2 (P2): at start after a spawn, an unanswered status says no 'reopen'; the later resume gives the restart notice once", async (t) => {
  const { s, st, x, ctx } = startWorld(t);
  st.up = false;
  await s.resume(ctx);
  assert.equal(x.spawned, 1);
  assert.deepEqual(st.notes.filter((n) => /could not be resumed|Reopen it|gone/.test(n)), []);
  x.drops = false;
  st.timers[0]();
  await tick();
  assert.equal(s.isOpen, true);
  assert.equal(st.notes.filter((n) => /was restarted/.test(n)).length, 1);
});

test("N3: at start, an explicit `share: null` ends the pending resume without polling", async (t) => {
  const { s, st, x, ctx } = startWorld(t);
  await s.resume(ctx);
  x.drops = false;
  x.exists = false;
  st.timers[0]();
  await tick();
  assert.equal(s.isOpen, false);
  assert.equal(st.stopped, 1, "polling stopped");
});

test("N4 (P3): a status answer of an open still in progress (`opening`) is retried, not taken as gone", async (t) => {
  const { s, st, x, ctx } = startWorld(t);
  x.drops = false;
  x.openingAnswer = true;
  await s.resume(ctx);
  assert.equal(s.isOpen, false);
  assert.equal(st.timers.length, 1, "retry pending");
  x.openingAnswer = false;
  st.timers[0]();
  await tick();
  assert.equal(s.isOpen, true);
});

test("N5: restart that spawned a server whose status gets no answer gives the restart notice once and keeps polling", async (t) => {
  const { s, st, ctx } = fixture(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.up = false;
  st.newServerOnSpawn = true;
  st.statusAnswer = () => null;
  st.manualSleep = true;
  await s.pollOnce();
  await s.pollOnce();
  const third = s.pollOnce();
  await tick();
  st.up = true;
  st.sleeps.shift()?.();
  await third;
  assert.equal(s.isOpen, true);
  assert.equal(st.notes.filter((n) => /was restarted/.test(n)).length, 1);
  assert.equal(st.stopped, 0);
});

test("N6: the /foreman share command with a pending resume does not say 'no plan share is open'", async (t) => {
  const { s, st, ctx } = startWorld(t);
  await s.resume(ctx);
  await s.command("", ctx);
  assert.deepEqual(st.notes.filter((n) => /no plan share is open/.test(n)), []);
});

// ---- review 2 (H1-H3): the restart notice follows the server record's identity; a close wins over a status call in flight

function identityWorld(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sharesession-id-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const showDir = path.join(root, "show", "sid");
  fs.mkdirSync(path.join(showDir, "pages"), { recursive: true });
  fs.writeFileSync(path.join(showDir, "pages", "plan.html"), "<html><body><h1>My plan</h1></body></html>");
  fs.writeFileSync(path.join(showDir, "pages", "pages.json"), JSON.stringify({ v: 1, pages: [{ id: "plan", kind: "plan", title: "My plan", state: "draft", version: 1, at: "2026-01-01T00:00:00Z", file: "plan.html" }], events: [] }));
  fs.writeFileSync(path.join(root, "plan-x.md"), "# My plan\n");
  const share = { shareId: "abcdefghijklmnopqrstuvwxyz", pin: "111111", expiresAt: NOW + 8 * 3_600_000, fingerprint256: "AA", url: "https://h/s/x/" };
  const st = {
    rec: { v: 1 as const, pid: 1, controlPort: 1234, controlKey: "k", publicPort: 47318, version: "1", startedAt: 1 },
    healthy: true,
    onSpawn: (): void => undefined,
    spawned: 0,
    stopped: 0,
    notes: [] as string[],
    statusGate: null as null | Promise<void>,
    closedOnServer: false,
  };
  type Ans = { status: number; json: Record<string, unknown> } | null;
  const io: ShareIo = {
    now: () => NOW,
    readServer: () => st.rec,
    openShare: () => false,
    health: async () => (st.healthy ? { pid: st.rec.pid, version: "1", controlPort: 1234 } : null),
    control: async (_r, cmd): Promise<Ans> => {
      if (!st.healthy) return null;
      if (cmd === "open") return { status: 200, json: { ok: true, ...share } };
      if (cmd === "close") {
        st.closedOnServer = true;
        return { status: 200, json: { ok: true } };
      }
      if (cmd === "status") {
        const answer: Ans = { status: 200, json: { ok: true, share: st.closedOnServer ? null : { ...share, commentsOpen: true, locked: false, comments: 0 } } };
        await st.statusGate;
        return answer;
      }
      if (cmd === "pending") return st.closedOnServer ? null : { status: 200, json: { ok: true, seq: 0, comments: [] } };
      return { status: 200, json: { ok: true } };
    },
    spawn: () => {
      st.spawned += 1;
      st.onSpawn();
    },
    readCert: () => null,
    hostname: () => "h",
    sleep: () => Promise.resolve(),
  };
  const ctx = { hasUI: true, ui: { notify: (text: string) => void st.notes.push(text), confirm: async () => true }, isIdle: () => true };
  const s = new ShareSession({
    io,
    isChild: false,
    sessionId: "sid",
    showDir: () => showDir,
    planSource: () => path.join(root, "plan-x.md"),
    config: async () => ({}),
    send: () => undefined,
    every: () => {
      let on = true;
      return () => {
        if (on) st.stopped += 1;
        on = false;
      };
    },
    spawnWait: { tries: 3, pauseMs: 1 },
  });
  return { s, st, ctx: ctx as never };
}

test("H1: a slow server that answers again with the same pid and startedAt (the extra spawn exits) gives no 'was restarted' message", async (t) => {
  const { s, st, ctx } = identityWorld(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.notes.length = 0;
  st.healthy = false;
  st.onSpawn = () => {
    st.healthy = true;
  };
  await s.pollOnce();
  await s.pollOnce();
  await s.pollOnce();
  assert.equal(st.spawned, 1);
  assert.equal(s.isOpen, true);
  assert.deepEqual(st.notes.filter((n) => /was restarted/.test(n)), []);
});

test("H2: a server another session restarted (new pid and startedAt) is announced once to this share's owner", async (t) => {
  const { s, st, ctx } = identityWorld(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.notes.length = 0;
  st.healthy = false;
  await s.pollOnce();
  await s.pollOnce();
  st.rec = { ...st.rec, pid: 2, startedAt: 2 };
  st.healthy = true;
  await s.pollOnce();
  await s.pollOnce();
  assert.equal(st.spawned, 0);
  assert.equal(st.notes.filter((n) => /was restarted/.test(n)).length, 1);
});

test("H3: a status call in flight while the owner closes the share does not bring the closed share back", async (t) => {
  const { s, st, ctx } = identityWorld(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  let release = (): void => undefined;
  st.statusGate = new Promise<void>((r) => (release = r));
  const status = s.run({ action: "status" }, ctx);
  await tick();
  st.statusGate = null;
  await s.command("close", ctx);
  assert.equal(s.isOpen, false);
  release();
  await status;
  assert.equal(st.stopped, 1);
  assert.equal(s.isOpen, false);
});

// ---- review 3: restart notice during a pending resume; no notice on a failed record read; a share the new server lacks gets only "gone"

test("R1 (adapted): resume pending at start, another session restarts the server: the owner hears of the restart", async (t) => {
  const { s, st, ctx } = identityWorld(t);
  const timers: (() => void)[] = [];
  let drops = true;
  const io = (s as unknown as { deps: { io: ShareIo; every: unknown } }).deps;
  const origControl = io.io.control.bind(io.io);
  io.io.control = async (r, cmd, body) => (cmd === "status" && drops ? null : origControl(r, cmd, body));
  io.io.openShare = () => true;
  io.every = (_ms: number, fn: () => void) => (timers.push(fn), () => undefined);
  await s.resume(ctx);
  assert.equal(s.isOpen, false);
  assert.equal(timers.length, 1);
  st.rec = { ...st.rec, pid: 2, startedAt: 2 };
  drops = false;
  timers[0]();
  await tick();
  await tick();
  assert.equal(s.isOpen, true);
  assert.equal(st.notes.filter((n) => /was restarted/.test(n)).length, 1, JSON.stringify(st.notes));
});

test("R2 (adapted): one failed read of the server record gives no restart notice", async (t) => {
  const { s, st, ctx } = identityWorld(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.notes.length = 0;
  const io = (s as unknown as { deps: { io: ShareIo } }).deps.io;
  const read = io.readServer.bind(io);
  let once = true;
  io.readServer = () => (once ? ((once = false), null) : read());
  await s.pollOnce();
  await s.pollOnce();
  assert.equal(s.isOpen, true);
  assert.deepEqual(st.notes.filter((n) => /was restarted/.test(n)), []);
});

test("N7: a new server that answers share null gives only the 'gone' text, not 'was restarted'", async (t) => {
  const { s, st, ctx } = identityWorld(t);
  assert.equal((await s.run({ action: "open" }, ctx)).details.ok, true);
  st.notes.length = 0;
  st.healthy = false;
  await s.pollOnce();
  await s.pollOnce();
  st.rec = { ...st.rec, pid: 2, startedAt: 2 };
  st.healthy = true;
  st.closedOnServer = true;
  await s.pollOnce();
  await s.pollOnce();
  assert.equal(st.notes.filter((n) => /was restarted/.test(n)).length, 0, JSON.stringify(st.notes));
  assert.equal(st.notes.filter((n) => /plan share is gone after the server restart/.test(n)).length, 1);
  assert.equal(s.isOpen, false);
});

// ---- one source of truth for the restart notice: the command, the retry tick and the poll share one rule

function cmdWorld(t: { after(fn: () => void): void }) {
  const f = fixture(t);
  const { st } = f;
  const x = { healthy: true, drops: false, gone: false, spawnNew: false, spawned: 0, rec: { v: 1 as const, pid: 1, controlPort: 1234, controlKey: "k", publicPort: 47318, version: "1", startedAt: 1 } };
  const share = { shareId: "abcdefghijklmnopqrstuvwxyz", pin: "111111", expiresAt: NOW + 8 * 3_600_000, fingerprint256: "AA", url: "https://h/s/x/" };
  const io: ShareIo = {
    now: () => NOW,
    readServer: () => x.rec,
    openShare: () => true,
    health: async () => (x.healthy ? { pid: x.rec.pid, version: "1", controlPort: 1234 } : null),
    control: async (_r, cmd) => {
      if (!x.healthy) return null;
      if (cmd === "status") {
        if (x.drops) return null;
        return { status: 200, json: { ok: true, share: x.gone ? null : { ...share, commentsOpen: true, locked: false, comments: 0 } } };
      }
      if (cmd === "pending") return { status: 200, json: { ok: true, seq: 0, comments: [] } };
      return { status: 200, json: { ok: true } };
    },
    spawn: () => {
      x.spawned += 1;
      if (x.spawnNew) x.rec = { ...x.rec, pid: 2, startedAt: 2 };
      x.healthy = true;
    },
    readCert: () => null,
    hostname: () => "h",
    sleep: () => Promise.resolve(),
  };
  const s = new ShareSession({
    io,
    isChild: false,
    sessionId: "sid",
    showDir: () => f.showDir,
    planSource: () => f.planFile,
    config: async () => ({ pages: { share: { port: 47318, host: "h" } } }),
    send: () => undefined,
    every: (_ms, fn) => (st.timers.push(fn), () => void (st.stopped += 1)),
    spawnWait: { tries: 3, pauseMs: 0 },
  });
  return { s, st, x, ctx: f.ctx };
}

const restarted = (notes: string[]) => notes.filter((n) => /was restarted/.test(n));

test("C1 (adapted): start spawned a new server (status unanswered), the command while still pending: the later pickup says 'restarted' once", async (t) => {
  const { s, st, x, ctx } = cmdWorld(t);
  x.healthy = false;
  x.spawnNew = true;
  x.drops = true;
  await s.resume(ctx);
  assert.equal(s.isOpen, false);
  await s.command("", ctx);
  assert.equal(s.isOpen, false);
  x.drops = false;
  st.timers[0]();
  await tick();
  await tick();
  assert.equal(s.isOpen, true);
  assert.equal(restarted(st.notes).length, 1, JSON.stringify(st.notes));
});

test("C2 (adapted): resume pending at start, another session restarts the server, then the command: the restart is announced once", async (t) => {
  const { s, st, x, ctx } = cmdWorld(t);
  x.drops = true;
  await s.resume(ctx);
  x.rec = { ...x.rec, pid: 2, startedAt: 2 };
  x.drops = false;
  await s.command("", ctx);
  assert.equal(s.isOpen, true);
  assert.equal(restarted(st.notes).length, 1, JSON.stringify(st.notes));
  await s.pollOnce();
  assert.equal(restarted(st.notes).length, 1, "once");
});

test("part 2: the command while a resume tick is in flight does not run a second resume", async (t) => {
  const { s, st, x, ctx } = cmdWorld(t);
  x.drops = true;
  await s.resume(ctx);
  x.drops = false;
  let release: () => void = () => undefined;
  const io = (s as unknown as { deps: { io: ShareIo } }).deps.io;
  const control = io.control.bind(io);
  let statusCalls = 0;
  io.control = async (r, cmd, body) => {
    if (cmd === "status") {
      statusCalls += 1;
      await new Promise<void>((res) => (release = res));
    }
    return control(r, cmd, body);
  };
  st.timers[0]();
  await tick();
  assert.equal(statusCalls, 1);
  await s.command("", ctx);
  assert.equal(statusCalls, 1, "the command did not start a second status resume");
  release();
  await tick();
  await tick();
  assert.equal(s.isOpen, true);
  assert.equal(st.notes.filter((n) => /still open/.test(n)).length, 1);
});

test("part 3: a pending resume that later gets an explicit `share: null` tells the owner once that the share is gone", async (t) => {
  const { s, st, x, ctx } = cmdWorld(t);
  x.drops = true;
  await s.resume(ctx);
  assert.deepEqual(st.notes, []);
  x.drops = false;
  x.gone = true;
  st.timers[0]();
  await tick();
  await tick();
  assert.equal(s.isOpen, false);
  assert.equal(st.notes.filter((n) => /plan share (is gone|has ended)/.test(n)).length, 1, JSON.stringify(st.notes));
  assert.equal(st.stopped, 1);
  for (const n of st.notes) assert.ok(!/111111|abcdefghijklmnopqrstuvwxyz/.test(n));
});

// Pending resume only for a recorded share; one restart is announced once (pre-PR review of e7c19221).
type Ans = { status: number; json: Record<string, unknown> } | null;

function pWorld(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sharesession-pending-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const showDir = path.join(root, "show", "sid");
  fs.mkdirSync(path.join(showDir, "pages"), { recursive: true });
  fs.writeFileSync(path.join(showDir, "pages", "plan.html"), "<html><body><h1>My plan</h1></body></html>");
  fs.writeFileSync(path.join(showDir, "pages", "pages.json"), JSON.stringify({ v: 1, pages: [{ id: "plan", kind: "plan", title: "My plan", state: "draft", version: 1, at: "2026-01-01T00:00:00Z", file: "plan.html" }], events: [] }));
  fs.writeFileSync(path.join(root, "plan-x.md"), "# My plan\n");
  const share = { shareId: "abcdefghijklmnopqrstuvwxyz", pin: "111111", expiresAt: NOW + 8 * 3_600_000, fingerprint256: "AA", url: "https://h/s/x/", commentsOpen: true, locked: false, comments: 0 };
  const st = {
    rec: { v: 1 as const, pid: 1, controlPort: 1234, controlKey: "k", publicPort: 47318, version: "1", startedAt: 1 },
    openShareRecord: false,
    status: (): Ans | Promise<Ans> => ({ status: 200, json: { ok: true, share } }),
    planGate: null as null | Promise<void>,
    planCalls: 0,
    timers: [] as (() => void)[],
    notes: [] as string[],
  };
  const io: ShareIo = {
    now: () => NOW,
    readServer: () => st.rec,
    openShare: () => st.openShareRecord,
    health: async () => ({ pid: st.rec.pid, version: "1", controlPort: 1234 }),
    control: async (_r, cmd) => {
      if (cmd === "status") return st.status();
      if (cmd === "plan") {
        st.planCalls += 1;
        await st.planGate;
      }
      if (cmd === "pending") return { status: 200, json: { ok: true, seq: 0, comments: [] } };
      return { status: 200, json: { ok: true } };
    },
    spawn: () => undefined,
    readCert: () => null,
    hostname: () => "h",
    sleep: () => Promise.resolve(),
  };
  const ctx = { hasUI: true, ui: { notify: (text: string) => void st.notes.push(text), confirm: async () => true }, isIdle: () => true };
  const s = new ShareSession({
    io,
    isChild: false,
    sessionId: "sid",
    showDir: () => showDir,
    planSource: () => path.join(root, "plan-x.md"),
    config: async () => ({ pages: { share: { port: 47318, host: "h" } } }),
    send: () => undefined,
    every: (_ms, fn) => (st.timers.push(fn), () => undefined),
    spawnWait: { tries: 3, pauseMs: 0 },
  });
  return { s, st, ctx: ctx as never };
}


test("pending P1: a session without a share whose start-up status got no answer is not told later that 'the plan share has ended'", async (t) => {
  const { s, st, ctx } = pWorld(t);
  st.status = () => ({ status: 500, json: { ok: false, error: "busy" } }); // one transient error answer at start
  await s.resume(ctx);
  assert.equal(s.isOpen, false);
  st.status = () => ({ status: 200, json: { ok: true, share: null } }); // this session never had a share
  st.timers[0]?.();
  await tick();
  await tick();
  assert.deepEqual(st.notes, [], "no share existed, so nothing ended");
});

test("pending P1b: same, while another session restarts the server: no 'gone after the server restart' notice", async (t) => {
  const { s, st, ctx } = pWorld(t);
  st.status = () => null;
  await s.resume(ctx);
  st.rec = { ...st.rec, pid: 2, startedAt: 2 };
  st.status = () => ({ status: 200, json: { ok: true, share: null } });
  st.timers[0]?.();
  await tick();
  await tick();
  assert.deepEqual(st.notes, [], "no share existed, so nothing is gone");
});

test("pending P2: a restart found by a pending resume is announced once even when the owner asks for the status while the plan text is sent", async (t) => {
  const { s, st, ctx } = pWorld(t);
  st.openShareRecord = true;
  st.status = () => null;
  await s.resume(ctx);
  assert.equal(s.isOpen, false);
  st.rec = { ...st.rec, pid: 2, startedAt: 2 }; // another session restarted the server
  st.status = () => ({ status: 200, json: { ok: true, share: { shareId: "abcdefghijklmnopqrstuvwxyz", pin: "111111", expiresAt: NOW + 3_600_000, url: "https://h/s/x/" } } });
  let release: () => void = () => undefined;
  st.planGate = new Promise<void>((r) => (release = r));
  st.timers[0]();
  await tick();
  await tick();
  assert.equal(st.planCalls, 1, "the resume waits on the plan text");
  assert.equal((await s.run({ action: "status" }, ctx)).details.ok, true);
  release();
  await tick();
  await tick();
  const restarted = st.notes.filter((n) => /was restarted/.test(n));
  assert.equal(restarted.length, 1, JSON.stringify(st.notes));
});

test("N4b: a reload with no state record while the server reports an open in progress keeps the resume pending", async (t) => {
  const { s, st, x, ctx } = startWorld(t);
  x.exists = false;
  x.drops = false;
  x.openingAnswer = true;
  await s.resume(ctx);
  assert.equal(s.isOpen, false);
  assert.equal(st.timers.length, 1, "retry pending although no record exists yet");
  // the open finished: the record and the share exist now
  x.exists = true;
  x.openingAnswer = false;
  st.timers[0]();
  await tick();
  assert.equal(s.isOpen, true, "the share is resumed by sessionId on the next tick");
});
