// The owner's share tool (sharesession.ts, plan-sharing D18, D22-D26): refusals, the dialog, control error texts, the poller, restart,
// resume, plan text and the rule that no secret reaches the model. A fake share server answers the control commands; no sockets.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ShareSession, controlErrorText, displayNameOf, PLAN_TEXT_MAX_BYTES } from "../sharesession.ts";
import type { ShareDeps, ShareIo } from "../sharesession.ts";
import { MESSAGE_GAP_MS } from "../sharedelivery.ts";
import type { PendingComment } from "../sharedelivery.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SECRET = { shareId: "abcdefghijklmnopqrstuvwxyz", pin: "482913", key: "CONTROL-KEY-SECRET-xyz", url: "https://box.example:47318/s/abcdefghijklmnopqrstuvwxyz/", fp: "AA:BB:CC:DD:EE:FF:00:11" };
const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

type Handler = (body: Record<string, unknown>) => { status?: number; json: Record<string, unknown> } | null;

interface Fx {
  root: string;
  showDir: string;
  agentDir: string;
  clock: { t: number };
  server: { up: boolean; handlers: Record<string, Handler>; calls: { cmd: string; body: Record<string, unknown> }[]; spawned: number; unverified: number };
  io: ShareIo;
  sent: { customType: string; content: string; details: { ids: string[] } }[];
  notes: { text: string; level: string }[];
  confirms: { title: string; message: string }[];
  ctx: { hasUI: boolean; ui: { notify(t: string, l: string): void; confirm(t: string, m: string): Promise<boolean> }; isIdle(): boolean };
  idle: { value: boolean };
  answer: { confirm: boolean };
  cert: { notAfter: number; names: string[] } | null;
  /** Session ids with an unclosed, unexpired share record in the state folder (the fake of ShareIo.openShare). */
  recordFor: Set<string>;
  timers: { fn: (() => void)[]; stopped: number };
  mk(over?: Partial<ShareDeps>): ShareSession;
}

function okOpen(over: Record<string, unknown> = {}): Handler {
  return () => ({ json: { ok: true, shareId: SECRET.shareId, pin: SECRET.pin, expiresAt: NOW + 8 * 3_600_000, fingerprint256: SECRET.fp, url: SECRET.url, ...over } });
}

function fixture(t: { after(fn: () => void): void }, opts: { plan?: boolean; markdown?: string } = {}): Fx {
  const root = fs.realpathSync(mkTestTmp("pf-share-"));
  t.after(() => rmTestTmp(root));
  const agentDir = path.join(root, "agent");
  const showDir = path.join(root, "show", "sid");
  fs.mkdirSync(path.join(showDir, "pages"), { recursive: true });
  fs.mkdirSync(path.join(agentDir, "pi-foreman", "state", "approvals"), { recursive: true });
  if (opts.plan !== false) {
    fs.writeFileSync(path.join(showDir, "pages", "plan.html"), "<html><body><h1>My plan</h1><ul><li>Step one</li></ul></body></html>");
    fs.writeFileSync(path.join(showDir, "pages", "pages.json"), JSON.stringify({ v: 1, pages: [{ id: "plan", kind: "plan", title: "My plan", state: "draft", version: 1, at: "2026-01-01T00:00:00Z", file: "plan.html" }], events: [] }));
    fs.writeFileSync(path.join(root, "plan-x.md"), opts.markdown ?? "# My plan\n\n- Step one\n");
  }
  const clock = { t: NOW };
  const server: Fx["server"] = { up: true, handlers: { open: okOpen(), plan: () => ({ json: { ok: true } }), pending: () => ({ json: { ok: true, seq: 0, comments: [] } }), delivered: () => ({ json: { ok: true, marked: 1 } }) }, calls: [], spawned: 0, unverified: 0 };
  const rec = { v: 1 as const, pid: 1, controlPort: 1234, controlKey: SECRET.key, publicPort: 47318, version: "1", startedAt: 1 };
  const cert: Fx["cert"] = { notAfter: NOW + 400 * DAY, names: ["box.example"] };
  const fx: Fx = {
    root, showDir, agentDir, clock, server,
    sent: [], notes: [], confirms: [], idle: { value: true }, answer: { confirm: true }, cert, recordFor: new Set(),
    timers: { fn: [], stopped: 0 },
    io: {
      now: () => clock.t,
      readServer: () => (server.up ? rec : null),
      openShare: (sid) => fx.recordFor.has(sid),
      health: async () => (server.up ? { pid: 1, version: "1", controlPort: 1234 } : null),
      control: async (r, cmd, body) => {
        // the real shareControl proves the listener by its health answer before the key goes out
        if (!(await fx.io.health(r))) return null;
        server.calls.push({ cmd, body });
        const h = server.handlers[cmd];
        if (!h) return { status: 400, json: { ok: false, error: "unknown-command", message: "unknown command" } };
        const a = h(body);
        return a === null ? null : { status: a.status ?? 200, json: a.json };
      },
      spawn: () => {
        server.spawned += 1;
        server.up = true;
      },
      readCert: () => (fx.cert ? { certPem: "", keyPem: "", fingerprint256: SECRET.fp, notAfter: fx.cert.notAfter, names: fx.cert.names } : null),
      hostname: () => "thishost",
      sleep: async () => undefined,
    },
    ctx: undefined as never,
    mk: () => undefined as never,
  };
  fx.ctx = {
    hasUI: true,
    ui: { notify: (text, level) => void fx.notes.push({ text, level }), confirm: async (title, message) => (fx.confirms.push({ title, message }), fx.answer.confirm) },
    isIdle: () => fx.idle.value,
  };
  fx.mk = (over = {}) => new ShareSession({
    io: fx.io,
    isChild: false,
    sessionId: "sid",
    showDir: () => (opts.plan === false ? null : showDir),
    planSource: () => (opts.plan === false ? null : path.join(root, "plan-x.md")),
    config: async () => ({ pages: { share: { masterName: "", port: 47318, host: "box.example" } }, displayNames: "classic", displayPresets: { classic: { foreman: "Picard" } } }),
    send: (m) => void fx.sent.push(m),
    every: (_ms, fn) => (fx.timers.fn.push(fn), () => void (fx.timers.stopped += 1)),
    spawnWait: { tries: 3, pauseMs: 0 },
    ...over,
  });
  return fx;
}

const ctxOf = (fx: Fx) => fx.ctx as never;
const open = (s: ShareSession, fx: Fx, params: Record<string, unknown> = {}) => s.run({ action: "open", ...params }, ctxOf(fx));
const modelVisible = (r: { content: { text: string }[] }): string => r.content.map((c) => c.text).join("\n");
const noSecret = (text: string, what: string): void => {
  for (const v of [SECRET.shareId, SECRET.pin, SECRET.key, SECRET.url, SECRET.fp, "/s/"]) assert.ok(!text.includes(v), `${what} holds ${v}`);
};

// ------------------------------------------------------------------ refusals

test("open is refused without UI: no dialog, no server call", async (t) => {
  const fx = fixture(t);
  fx.ctx.hasUI = false;
  const r = await open(fx.mk(), fx);
  assert.equal(r.details.ok, false);
  assert.match(modelVisible(r), /no UI/);
  assert.equal(fx.confirms.length, 0);
  assert.equal(fx.server.calls.length, 0);
});

test("the tool is for the foreman only: a child is refused for every action", async (t) => {
  const fx = fixture(t);
  const s = fx.mk({ isChild: true });
  for (const action of ["open", "status", "reply", "close", "closeComments", "pin"]) {
    const r = await s.run({ action }, ctxOf(fx));
    assert.equal(r.details.ok, false, action);
    assert.match(modelVisible(r), /foreman only/);
  }
  assert.equal(fx.server.calls.length, 0);
  assert.equal(fx.server.spawned, 0);
});

test("open is refused with a reason when the session has no plan page", async (t) => {
  const fx = fixture(t, { plan: false });
  const r = await open(fx.mk(), fx);
  assert.equal(r.details.ok, false);
  assert.match(modelVisible(r), /no plan page/);
  assert.equal(fx.confirms.length, 0);
  // a show folder without pages/plan.html is the same
  const fx2 = fixture(t);
  fs.rmSync(path.join(fx2.showDir, "pages", "plan.html"));
  assert.match(modelVisible(await open(fx2.mk(), fx2)), /no plan page/);
});

test("open: the owner declines in the dialog, nothing starts", async (t) => {
  const fx = fixture(t);
  fx.answer.confirm = false;
  const r = await open(fx.mk(), fx);
  assert.equal(r.details.ok, false);
  assert.equal(fx.server.calls.length, 0);
});

test("open: the port is taken (control answers port-in-use): the owner sees why, no share state", async (t) => {
  const fx = fixture(t);
  fx.server.handlers.open = () => ({ status: 409, json: { ok: false, error: "port-in-use", message: "m" } });
  const s = fx.mk();
  const r = await open(s, fx);
  assert.equal(r.details.ok, false);
  assert.match(modelVisible(r), /port 47318 is in use/);
  assert.ok(fx.notes.some((n) => n.level === "warning" && /port 47318 is in use/.test(n.text)));
  assert.equal(s.isOpen, false);
  assert.equal(fx.timers.fn.length, 0, "no poller");
});

test("open: the host is not in the certificate: the fix is named", async (t) => {
  const fx = fixture(t);
  fx.server.handlers.open = () => ({ status: 409, json: { ok: false, error: "cert-host", message: "m" } });
  const r = await open(fx.mk(), fx);
  assert.match(modelVisible(r), /box\.example/);
  assert.match(modelVisible(r), /foreman share cert renew/);
});

test("control error texts: unknown command names the older server, others are clear and secret-free", () => {
  const info = { host: "h.example", port: 5 };
  assert.match(controlErrorText("unknown-command", info), /an older share server runs until its shares end/);
  assert.match(controlErrorText("no-plan-page", info), /plan page/);
  assert.match(controlErrorText("already-open", info), /already open/);
  assert.match(controlErrorText("bad-host", info), /h\.example/);
  assert.match(controlErrorText("whatever <script>", info), /refused the command \(whateverscript\)/);
});

test("an older share server (unknown command) is explained to the owner", async (t) => {
  const fx = fixture(t);
  delete fx.server.handlers.open;
  const r = await open(fx.mk(), fx);
  assert.match(modelVisible(r), /an older share server runs until its shares end/);
  assert.ok(fx.notes.some((n) => /an older share server runs until its shares end/.test(n.text)));
});

// -------------------------------------------------------------------- dialog

test("the dialog shows title, hours (default 8), port and host; hours above 72 are cut to 72", async (t) => {
  const fx = fixture(t);
  await open(fx.mk(), fx);
  const m = fx.confirms[0].message;
  assert.match(m, /My plan/);
  assert.match(m, /8 hours/);
  assert.match(m, /box\.example:47318/);
  assert.match(m, /all network addresses on port 47318/);
  const fx2 = fixture(t);
  await open(fx2.mk(), fx2, { hours: 500 });
  assert.match(fx2.confirms[0].message, /72 hours/);
  assert.equal(fx2.server.calls.find((c) => c.cmd === "open")!.body.hours, 72);
  const fx3 = fixture(t);
  assert.equal((await open(fx3.mk(), fx3, { hours: -1 })).details.ok, false);
  assert.equal(fx3.confirms.length, 0);
});

test("the dialog warns when the certificate expires within 30 days, and only then", async (t) => {
  const near = fixture(t);
  near.cert = { notAfter: NOW + 10 * DAY, names: [] };
  await open(near.mk(), near);
  assert.match(near.confirms[0].message, /certificate expires in 10 days/);
  assert.match(near.confirms[0].message, /foreman share cert renew/);
  const far = fixture(t);
  await open(far.mk(), far);
  assert.doesNotMatch(far.confirms[0].message, /certificate/);
  const edge = fixture(t);
  edge.cert = { notAfter: NOW + 30 * DAY, names: [] };
  await open(edge.mk(), edge);
  assert.doesNotMatch(edge.confirms[0].message, /certificate expires/);
});

test("config values go into the control open body: master name, host, port, session id, plan paths", async (t) => {
  const fx = fixture(t);
  await open(fx.mk(), fx);
  const body = fx.server.calls.find((c) => c.cmd === "open")!.body;
  assert.equal(body.master, "Picard", "empty masterName: the foreman role's display name");
  assert.equal(body.host, "box.example");
  assert.equal(body.port, 47318);
  assert.equal(body.sessionId, "sid");
  assert.equal(body.planFile, path.join(fx.showDir, "pages", "plan.html"));
  assert.equal(body.pagesIndex, path.join(fx.showDir, "pages", "pages.json"));
  assert.equal(body.title, "My plan");
  const named = fixture(t);
  await open(named.mk({ config: async () => ({ pages: { share: { masterName: "Ada", port: 50000, host: "" } } }) }), named);
  const b2 = named.server.calls.find((c) => c.cmd === "open")!.body;
  assert.deepEqual([b2.master, b2.host, b2.port], ["Ada", "thishost", 50000]);
  assert.equal(displayNameOf({ displayNames: { foreman: "Zed" } }, "foreman"), "Zed");
  assert.equal(displayNameOf({}, "foreman"), "foreman");
});

// ------------------------------------------------------------------- secrets

test("tool results and the delivery message never hold link, PIN, share id, fingerprint or control key; the owner gets them by notify", async (t) => {
  const fx = fixture(t);
  fx.server.handlers.status = () => ({ json: { ok: true, share: { shareId: SECRET.shareId, pin: SECRET.pin, expiresAt: NOW + 3_600_000, fingerprint256: SECRET.fp, url: SECRET.url, commentsOpen: true, locked: false, comments: 2 } } });
  fx.server.handlers.reply = () => ({ json: { ok: true } });
  fx.server.handlers.close = () => ({ json: { ok: true } });
  fx.server.handlers.closeComments = () => ({ json: { ok: true } });
  fx.server.handlers.pin = () => ({ json: { ok: true, pin: "999111" } });
  const comment: PendingComment = { id: "c1", name: "Ana", kind: "human", anchor: null, text: "hello", planVersion: 1 };
  fx.server.handlers.pending = () => ({ json: { ok: true, seq: 1, comments: [comment] } });
  const s = fx.mk();
  const seen: string[] = [];
  const r0 = await open(s, fx);
  seen.push(modelVisible(r0));
  await s.pollOnce();
  for (const p of [{ action: "status" }, { action: "reply", id: "c1", outcome: "accepted", text: "done" }, { action: "closeComments" }, { action: "pin" }, { action: "close" }]) {
    const r = await s.run(p, ctxOf(fx));
    assert.equal(r.details.ok, true, JSON.stringify(p));
    seen.push(modelVisible(r), JSON.stringify(r.details));
  }
  const ownerText = fx.notes.map((n) => n.text).join("\n");
  assert.ok(ownerText.includes(SECRET.url) && ownerText.includes(SECRET.pin) && ownerText.includes(SECRET.fp), "the owner sees link, PIN and fingerprint");
  assert.ok(ownerText.includes("999111"), "and the new PIN");
  assert.equal(fx.sent.length, 1);
  seen.push(fx.sent[0].content, JSON.stringify(fx.sent[0].details));
  for (const [i, text] of seen.entries()) noSecret(text, `model-visible text #${i}`);
  noSecret(JSON.stringify(fx.sent), "the sent message");
  // a refusal after a server error also names no secret
  fx.server.handlers.open = () => ({ status: 409, json: { ok: false, error: "weird", message: SECRET.pin } });
  const s2 = fx.mk();
  noSecret(modelVisible(await open(s2, fx)), "an error result");
});

// -------------------------------------------------------------------- actions

test("status, reply, close, closeComments, pin need an open share", async (t) => {
  const fx = fixture(t);
  const s = fx.mk();
  for (const action of ["status", "close", "closeComments", "pin"]) assert.match(modelVisible(await s.run({ action }, ctxOf(fx))), /no plan share is open/);
  assert.match(modelVisible(await s.run({ action: "reply", id: "c1", outcome: "noted", text: "x" }, ctxOf(fx))), /no plan share is open/);
  assert.match(modelVisible(await s.run({ action: "bogus" }, ctxOf(fx))), /action must be one of/);
});

test("reply validates id, outcome and length, sends the share id the model never sees, and maps server errors", async (t) => {
  const fx = fixture(t);
  const s = fx.mk();
  await open(s, fx);
  assert.equal((await s.run({ action: "reply", outcome: "noted", text: "x" }, ctxOf(fx))).details.ok, false);
  assert.equal((await s.run({ action: "reply", id: "c1", outcome: "maybe", text: "x" }, ctxOf(fx))).details.ok, false);
  assert.equal((await s.run({ action: "reply", id: "c1", outcome: "noted", text: "x".repeat(1001) }, ctxOf(fx))).details.ok, false);
  fx.server.handlers.reply = (b) => (b.id === "c9" ? { status: 404, json: { ok: false, error: "unknown-comment" } } : { json: { ok: true } });
  const bad = await s.run({ action: "reply", id: "c9", outcome: "declined", text: "no" }, ctxOf(fx));
  assert.match(modelVisible(bad), /no comment with that id/);
  const ok = await s.run({ action: "reply", id: "c1", outcome: "declined", text: "no" }, ctxOf(fx));
  assert.equal(ok.details.ok, true);
  const sent = fx.server.calls.filter((c) => c.cmd === "reply").at(-1)!.body;
  assert.deepEqual(sent, { shareId: SECRET.shareId, id: "c1", outcome: "declined", text: "no" });
});

test("close ends the share and the poller; closeComments keeps it open", async (t) => {
  const fx = fixture(t);
  fx.server.handlers.close = () => ({ json: { ok: true } });
  fx.server.handlers.closeComments = () => ({ json: { ok: true } });
  const s = fx.mk();
  await open(s, fx);
  assert.equal((await s.run({ action: "closeComments" }, ctxOf(fx))).details.ok, true);
  assert.equal(s.isOpen, true);
  assert.equal((await s.run({ action: "close" }, ctxOf(fx))).details.ok, true);
  assert.equal(s.isOpen, false);
  assert.equal(fx.timers.stopped, 1);
});

test("pin asks the owner first; without UI or on a no it changes nothing", async (t) => {
  const fx = fixture(t);
  fx.server.handlers.pin = () => ({ json: { ok: true, pin: "111222" } });
  const s = fx.mk();
  await open(s, fx);
  fx.answer.confirm = false;
  assert.equal((await s.run({ action: "pin" }, ctxOf(fx))).details.ok, false);
  assert.equal(fx.server.calls.filter((c) => c.cmd === "pin").length, 0);
  fx.answer.confirm = true;
  fx.ctx.hasUI = false;
  assert.match(modelVisible(await s.run({ action: "pin" }, ctxOf(fx))), /no UI/);
  assert.equal(fx.server.calls.filter((c) => c.cmd === "pin").length, 0);
});

// ----------------------------------------------------------------- lifecycle

test("open spawns the server when none answers, waits a bounded time, then opens; the control key goes to a verified server only", async (t) => {
  const fx = fixture(t);
  fx.server.up = false;
  const s = fx.mk();
  const r = await open(s, fx);
  assert.equal(r.details.ok, true);
  assert.equal(fx.server.spawned, 1);
  // a listener that never proves itself: bounded wait, no control call at all
  const dead = fixture(t);
  dead.server.up = false;
  dead.io.spawn = () => void (dead.server.spawned += 1);
  const r2 = await open(dead.mk(), dead);
  assert.equal(r2.details.ok, false);
  assert.match(modelVisible(r2), /could not be started/);
  assert.equal(dead.server.calls.length, 0, "the control key reaches no unverified listener");
});

test("an unverified listener (record without health proof) gets no control call", async (t) => {
  const fx = fixture(t);
  fx.io.health = async () => null;
  fx.io.spawn = () => void (fx.server.spawned += 1);
  await open(fx.mk(), fx);
  assert.equal(fx.server.calls.length, 0);
});

test("every poll proves the server first: a listener that stops proving itself gets no control key", async (t) => {
  const fx = fixture(t);
  const s = fx.mk();
  await open(s, fx);
  const n = fx.server.calls.length;
  fx.io.health = async () => null;
  fx.io.spawn = () => void (fx.server.spawned += 1);
  await s.pollOnce();
  assert.equal(fx.server.calls.length, n);
});

test("the poller restarts the server with the same spawn after 3 failed polls in a row, then resumes (tokens gone, events kept)", async (t) => {
  const fx = fixture(t);
  const s = fx.mk();
  await open(s, fx);
  fx.server.up = false;
  fx.io.spawn = () => {
    fx.server.spawned += 1;
    fx.server.up = true;
    // a spawned server is a new process: the record changes
    Object.assign(fx.io.readServer()!, { pid: 99, startedAt: 99 });
  };
  fx.server.handlers.status = () => ({ json: { ok: true, share: { shareId: SECRET.shareId, pin: SECRET.pin, expiresAt: NOW + 8 * 3_600_000, fingerprint256: SECRET.fp, url: SECRET.url, commentsOpen: true, locked: false, comments: 0 } } });
  const planCalls = () => fx.server.calls.filter((c) => c.cmd === "plan").length;
  const before = planCalls();
  fx.server.up = false;
  await s.pollOnce();
  await s.pollOnce();
  assert.equal(fx.server.spawned, 0, "two failed polls do not restart");
  await s.pollOnce();
  assert.equal(fx.server.spawned, 1, "the third does");
  assert.ok(fx.server.calls.some((c) => c.cmd === "status"), "then the share is found again");
  assert.ok(planCalls() > before, "and the plan text is sent again");
  assert.equal(s.isOpen, true);
  assert.ok(fx.notes.some((n) => /server was restarted/.test(n.text)));
  // a success in between resets the count
  fx.server.up = true;
  await s.pollOnce();
  fx.server.up = false;
  fx.io.spawn = () => void (fx.server.spawned += 1);
  await s.pollOnce();
  await s.pollOnce();
  assert.equal(fx.server.spawned, 1);
});

test("no restart once the share's time is over: the share ends", async (t) => {
  const fx = fixture(t);
  const s = fx.mk();
  await open(s, fx);
  fx.server.up = false;
  fx.clock.t = NOW + 9 * 3_600_000;
  for (let i = 0; i < 3; i++) await s.pollOnce();
  assert.equal(fx.server.spawned, 0);
  assert.equal(s.isOpen, false);
});

test("shutdown: a deliberate close closes the share, a reload does not (and both stop the poller)", async (t) => {
  const closed = fixture(t);
  closed.server.handlers.close = () => ({ json: { ok: true } });
  const a = closed.mk();
  await open(a, closed);
  await a.shutdown(true);
  assert.equal(closed.server.calls.filter((c) => c.cmd === "close").length, 1);
  assert.equal(closed.timers.stopped, 1);
  const reload = fixture(t);
  reload.server.handlers.close = () => ({ json: { ok: true } });
  const b = reload.mk();
  await open(b, reload);
  await b.shutdown(false);
  assert.equal(reload.server.calls.filter((c) => c.cmd === "close").length, 0);
  assert.equal(reload.timers.stopped, 1);
});

test("resume after a reload: status {sessionId} finds the share, polling restarts, the plan text goes again", async (t) => {
  const fx = fixture(t);
  fx.server.handlers.status = (b) => (b.sessionId === "sid" ? { json: { ok: true, share: { shareId: SECRET.shareId, pin: SECRET.pin, expiresAt: NOW + 3_600_000, fingerprint256: SECRET.fp, url: SECRET.url, commentsOpen: true, locked: false, comments: 3 } } } : { json: { ok: true, share: null } });
  const s = fx.mk();
  await s.resume(ctxOf(fx));
  assert.equal(s.isOpen, true);
  assert.equal(fx.timers.fn.length, 1);
  assert.equal(fx.server.calls.find((c) => c.cmd === "status")!.body.sessionId, "sid");
  const plan = fx.server.calls.find((c) => c.cmd === "plan")!.body;
  assert.equal(plan.shareId, SECRET.shareId);
  assert.equal(plan.version, 1);
  assert.equal(plan.text, "# My plan\n\n- Step one\n");
  // nothing answers or no share: nothing resumes
  const none = fixture(t);
  none.server.handlers.status = () => ({ json: { ok: true, share: null } });
  const s2 = none.mk();
  await s2.resume(ctxOf(none));
  assert.equal(s2.isOpen, false);
  const down = fixture(t);
  down.server.up = false;
  await down.mk().resume(ctxOf(down));
  assert.equal(down.server.spawned, 0, "resume never starts a server");
  const child = fixture(t);
  await child.mk({ isChild: true }).resume(ctxOf(child));
  assert.equal(child.server.calls.length, 0);
});

// -------------------------------------------------------------------- delivery

test("poll: comments go out as one message when idle; busy sends nothing and no delivered ack; the 60 s rule holds", async (t) => {
  const fx = fixture(t);
  const c1: PendingComment = { id: "c1", name: "Ana", kind: "human", anchor: { quote: "Step one", occurrence: 0 }, text: "why?", planVersion: 1 };
  const c2: PendingComment = { ...c1, id: "c2", text: "and this?" };
  let pending = [c1];
  fx.server.handlers.pending = () => ({ json: { ok: true, seq: 1, comments: pending } });
  const s = fx.mk();
  await open(s, fx);
  fx.idle.value = false;
  await s.pollOnce();
  assert.equal(fx.sent.length, 0);
  assert.equal(fx.server.calls.filter((c) => c.cmd === "delivered").length, 0);
  fx.idle.value = true;
  await s.pollOnce();
  assert.equal(fx.sent.length, 1);
  assert.deepEqual(fx.server.calls.filter((c) => c.cmd === "delivered").at(-1)!.body, { shareId: SECRET.shareId, ids: ["c1"] });
  pending = [c2];
  fx.clock.t += 5000;
  await s.pollOnce();
  assert.equal(fx.sent.length, 1, "inside 60 s");
  fx.clock.t += MESSAGE_GAP_MS;
  await s.pollOnce();
  assert.equal(fx.sent.length, 2);
});

test("a lost delivered ack repeats the comment next time", async (t) => {
  const fx = fixture(t);
  const c1: PendingComment = { id: "c1", name: "Ana", kind: "human", anchor: null, text: "x", planVersion: 1 };
  fx.server.handlers.pending = () => ({ json: { ok: true, seq: 1, comments: [c1] } });
  fx.server.handlers.delivered = () => null;
  const s = fx.mk();
  await open(s, fx);
  await s.pollOnce();
  fx.clock.t += MESSAGE_GAP_MS;
  await s.pollOnce();
  assert.equal(fx.sent.length, 2);
  assert.deepEqual(fx.sent.map((m) => m.details.ids), [["c1"], ["c1"]]);
});

test("plan text: sent at open, again only when pages.json shows a new version; an HTML source is converted to markdown", async (t) => {
  const fx = fixture(t);
  const s = fx.mk();
  await open(s, fx);
  const plans = () => fx.server.calls.filter((c) => c.cmd === "plan");
  assert.equal(plans().length, 1);
  assert.equal(plans()[0].body.version, 1);
  await s.pollOnce();
  assert.equal(plans().length, 1, "same version: not again");
  const idx = path.join(fx.showDir, "pages", "pages.json");
  const j = JSON.parse(fs.readFileSync(idx, "utf8"));
  j.pages[0].version = 2;
  fs.writeFileSync(idx, JSON.stringify(j));
  await s.pollOnce();
  assert.equal(plans().length, 2);
  assert.equal(plans()[1].body.version, 2);
  // an HTML source plan
  const h = fixture(t);
  const htmlSrc = path.join(h.root, "plan-x.html");
  fs.writeFileSync(htmlSrc, "<html><body><h1>Title</h1><ul><li>alpha</li><li>beta</li></ul></body></html>");
  const hs = h.mk({ planSource: () => htmlSrc });
  await open(hs, h);
  const text = String(h.server.calls.find((c) => c.cmd === "plan")!.body.text);
  assert.match(text, /Title/);
  assert.match(text, /alpha/);
  assert.doesNotMatch(text, /<li>/);
});

test("plan text over 512 KiB is cut", async (t) => {
  const fx = fixture(t, { markdown: "é".repeat(PLAN_TEXT_MAX_BYTES) });
  const s = fx.mk();
  await open(s, fx);
  const text = String(fx.server.calls.find((c) => c.cmd === "plan")!.body.text);
  assert.ok(Buffer.byteLength(text, "utf8") <= PLAN_TEXT_MAX_BYTES);
  assert.ok(text.length > 1000);
});

test("plan.html, pages.json, the plan source and an approval record stay byte-identical across open, comments, replies and close", async (t) => {
  const fx = fixture(t);
  const hash = crypto.createHash("sha256").update("plan").digest("hex");
  const approval = path.join(fx.agentDir, "pi-foreman", "state", "approvals", `${hash}.json`);
  fs.writeFileSync(approval, JSON.stringify({ hash, topic: "x", approval: { at: "2026-01-01T00:00:00Z", by: "user" }, review: null }));
  const files = [path.join(fx.showDir, "pages", "plan.html"), path.join(fx.showDir, "pages", "pages.json"), path.join(fx.root, "plan-x.md"), approval];
  const digest = () => files.map((f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex"));
  const before = digest();
  const c1: PendingComment = { id: "c1", name: "Ana", kind: "human", anchor: null, text: "x", planVersion: 1 };
  fx.server.handlers.pending = () => ({ json: { ok: true, seq: 1, comments: [c1] } });
  fx.server.handlers.reply = () => ({ json: { ok: true } });
  fx.server.handlers.close = () => ({ json: { ok: true } });
  const s = fx.mk();
  await open(s, fx);
  await s.pollOnce();
  await s.run({ action: "reply", id: "c1", outcome: "accepted", text: "ok" }, ctxOf(fx));
  await s.run({ action: "close" }, ctxOf(fx));
  assert.deepEqual(digest(), before);
});

test("/foreman share: shows link, PIN, fingerprint, expiry and counts by notify; close and pin work without the model", async (t) => {
  const fx = fixture(t);
  fx.server.handlers.status = () => ({ json: { ok: true, share: { shareId: SECRET.shareId, pin: SECRET.pin, expiresAt: NOW + 3_600_000, fingerprint256: SECRET.fp, url: SECRET.url, commentsOpen: true, locked: false, comments: 4 } } });
  fx.server.handlers.close = () => ({ json: { ok: true } });
  fx.server.handlers.pin = () => ({ json: { ok: true, pin: "777888" } });
  const s = fx.mk();
  await s.command("", ctxOf(fx));
  const shown = fx.notes.at(-1)!.text;
  for (const v of [SECRET.url, SECRET.pin, SECRET.fp, "Comments: 4", "Open until"]) assert.ok(shown.includes(v), v);
  fx.answer.confirm = false;
  await s.command("pin", ctxOf(fx));
  assert.equal(fx.server.calls.filter((c) => c.cmd === "pin").length, 0, "pin asks first");
  assert.equal(fx.confirms.length, 1);
  fx.answer.confirm = true;
  await s.command("pin", ctxOf(fx));
  assert.ok(fx.notes.at(-1)!.text.includes("777888"));
  await s.command("close", ctxOf(fx));
  assert.equal(s.isOpen, false);
  fx.server.handlers.status = () => ({ json: { ok: true, share: null } });
  await s.command("", ctxOf(fx));
  assert.match(fx.notes.at(-1)!.text, /no plan share is open|does not answer/);
  await s.command("bogus", ctxOf(fx));
  assert.match(fx.notes.at(-1)!.text, /Usage: \/foreman share/);
});
