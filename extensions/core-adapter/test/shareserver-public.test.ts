// The public API of the share server (plan-sharing D10-D13, D16-D21), at handler level: no sockets, injected clock.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_LIMITS, cleanName } from "../shareserver.ts";
import { mkRig, pagesJson, PLAN_HTML } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";

let rig: Rig;
let id: string;
let pin: string;
const auth = async (over: Record<string, unknown> = {}): Promise<{ token: string; frame: string }> => {
  const r = await rig.login(id, pin, over);
  assert.equal(r.status, 200);
  return r;
};
beforeEach(async () => {
  rig = await mkRig();
  const o = await rig.open();
  id = o.shareId;
  pin = o.pin;
});
afterEach(() => rig.close());

const comment = (token: string, text = "a comment", extra: Record<string, unknown> = {}) => rig.pub("POST", `/s/${id}/api/comments`, { token, body: { anchor: null, text, planVersion: 1, ...extra } });

test("login with the right PIN answers token, expiresAt, frame and share", async () => {
  const r = await rig.login(id, pin);
  assert.equal(r.status, 200);
  assert.match(String(r.json.token), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(typeof r.json.expiresAt, "number");
  assert.match(String(r.json.frame), new RegExp(`^/s/${id}/f/[A-Za-z0-9_-]{32}/plan\\.html$`));
  const share = r.json.share as Record<string, unknown>;
  assert.equal(share.title, "A plan");
  assert.equal(share.commentsOpen, true);
  assert.deepEqual(share.master, { name: "Foreman" });
});

test("a wrong PIN waits 1 s, answers 401, and counts; 20 fails lock the login, old tokens keep working, a new PIN unlocks", async () => {
  const good = await auth();
  const w = await rig.login(id, "000000" === pin ? "000001" : "000000");
  assert.equal(w.status, 401);
  assert.deepEqual(rig.delays, [1000]);
  for (let i = 0; i < 18; i++) assert.equal((await rig.login(id, "x")).status, 401);
  assert.equal((await rig.login(id, "x")).status, 401);
  assert.deepEqual(w.json, { reason: "wrong-pin" });
  // 20 fails in total (the first, 18 more, and this one): locked now, also for the right PIN
  const locked = await rig.login(id, pin);
  assert.equal(locked.status, 403);
  assert.deepEqual(locked.json, { reason: "locked" });
  assert.equal((await rig.pub("GET", `/s/${id}/api/plan`, { token: good.token })).status, 200);
  assert.ok(rig.logs.some((l) => /login locked/.test(l)));
  const np = await rig.ctl("pin", { shareId: id });
  assert.equal(np.status, 200);
  assert.match(String(np.json.pin), /^\d{6}$/);
  assert.equal((await rig.login(id, String(np.json.pin))).status, 200);
});

test("the fail counter is persisted in the record", async () => {
  await rig.login(id, "x");
  await rig.login(id, "x");
  const rec = JSON.parse(fs.readFileSync(path.join(rig.stateDir, "shares", `${id}.json`), "utf8")) as { pinFails: number };
  assert.equal(rec.pinFails, 2);
});

test("a PIN change drops every token and frame token", async () => {
  const a = await auth();
  const b = await auth({ name: "Bo" });
  assert.equal((await rig.pub("GET", a.frame)).status, 200);
  assert.equal((await rig.ctl("pin", { shareId: id })).status, 200);
  for (const x of [a, b]) {
    assert.equal((await rig.pub("GET", `/s/${id}/api/plan`, { token: x.token })).status, 404);
    assert.equal((await rig.pub("GET", x.frame)).status, 404);
  }
});

test("names are trimmed, stripped of control characters and cut at 40; empty, bad kind and a missing agent are refused", async () => {
  assert.equal(cleanName("  Ana\u0007\n Bee ‮ "), "Ana Bee");
  assert.equal(cleanName("x".repeat(60)), "x".repeat(40));
  assert.equal(cleanName(" \u0001\t "), null);
  assert.equal(cleanName(7), null);
  const t = await auth({ name: " Ana\u0000 \u001fBee ", kind: "agent", agent: "  Bot\u0007  " });
  const st = await rig.pub("GET", `/s/${id}/api/state`, { token: t.token });
  assert.deepEqual((st.json as { agents: unknown }).agents, [{ agent: "Bot", name: "Ana Bee" }]);
  assert.equal((await rig.login(id, pin, { name: " \u0001 " })).status, 400);
  assert.equal((await rig.login(id, pin, { kind: "robot" })).status, 400);
  assert.equal((await rig.login(id, pin, { kind: "agent" })).status, 400);
  assert.equal((await rig.login(id, pin, { kind: "agent", agent: " " })).status, 400);
});

test("logout ends the token and its frame token", async () => {
  const t = await auth();
  assert.equal((await rig.pub("GET", t.frame)).status, 200);
  assert.equal((await rig.pub("POST", `/s/${id}/api/logout`, { token: t.token })).status, 200);
  assert.equal((await rig.pub("GET", `/s/${id}/api/plan`, { token: t.token })).status, 404);
  const f = await rig.pub("GET", t.frame);
  assert.equal(f.status, 404);
  assert.equal(f.body, "");
});

test("a token is required on every API path; a wrong token, no token and an unknown share are the same empty 404", async () => {
  const t = await auth();
  for (const [m, p] of [["GET", "plan"], ["GET", "state"], ["POST", "comments"], ["POST", "logout"], ["GET", "nothing"]] as const) {
    const r = await rig.pub(m, `/s/${id}/api/${p}`);
    assert.equal(r.status, 404, p);
  }
  await rig.ctl("close", { shareId: id });
  const closed = await rig.pub("GET", `/s/${id}/api/plan`, { token: t.token });
  const unknown = await rig.pub("GET", `/s/${"a".repeat(26)}/api/plan`, { token: t.token });
  const wrong = await rig.pub("GET", `/s/${id}/api/plan`, { token: "A".repeat(43) });
  for (const r of [closed, unknown, wrong]) {
    assert.equal(r.status, 404);
    assert.equal(r.body, "");
    assert.deepEqual(r.headers, closed.headers);
  }
  // a closed share's shell and login are the same 404 too
  for (const r of [await rig.pub("GET", `/s/${id}/`), await rig.pub("POST", `/s/${id}/api/login`, { body: { name: "a", pin, kind: "human" } }), await rig.pub("GET", "/nothing")]) {
    assert.equal(r.status, 404);
    assert.equal(r.body, "");
    assert.deepEqual(r.headers, closed.headers);
  }
});

test("comments: stored with the plan version, states follow delivery and answer, closed comments refuse writes but reads work", async () => {
  const t = await auth();
  const c = await comment(t.token, "first", { anchor: { quote: "one", occurrence: 0 }, planVersion: 1 });
  assert.equal(c.status, 200);
  const cid = String(c.json?.id);
  let st = (await rig.pub("GET", `/s/${id}/api/state`, { token: t.token })).json as { seq: number; comments: Record<string, unknown>[]; planVersion: number };
  assert.equal(st.comments.length, 1);
  assert.equal(st.comments[0].state, "sent");
  assert.deepEqual(st.comments[0].anchor, { quote: "one", occurrence: 0 });
  assert.equal(st.comments[0].planVersion, 1);
  assert.equal(st.comments[0].name, "Ana");
  assert.equal((await rig.ctl("delivered", { shareId: id, ids: [cid] })).json.marked, 1);
  assert.equal((await rig.ctl("delivered", { shareId: id, ids: [cid] })).json.marked, 0);
  st = (await rig.pub("GET", `/s/${id}/api/state?after=1`, { token: t.token })).json as typeof st;
  assert.equal(st.comments[0].state, "picked-up");
  assert.equal((await rig.ctl("reply", { shareId: id, id: cid, outcome: "accepted", text: "done" })).status, 200);
  st = (await rig.pub("GET", `/s/${id}/api/state?after=${st.seq}`, { token: t.token })).json as typeof st;
  assert.equal(st.comments[0].state, "answered");
  assert.equal(st.comments[0].outcome, "accepted");
  assert.deepEqual((st.comments[0].answer as { text: string }).text, "done");
  // after the newest seq: nothing new
  const none = (await rig.pub("GET", `/s/${id}/api/state?after=${st.seq}`, { token: t.token })).json as typeof st;
  assert.equal(none.comments.length, 0);
  assert.equal((await rig.ctl("closeComments", { shareId: id })).status, 200);
  const refused = await comment(t.token, "late");
  assert.equal(refused.status, 403);
  assert.deepEqual(refused.json, { reason: "comments-closed" });
  const s2 = (await rig.pub("GET", `/s/${id}/api/state`, { token: t.token })).json as { share: { commentsOpen: boolean }; comments: unknown[] };
  assert.equal(s2.share.commentsOpen, false);
  assert.equal(s2.comments.length, 1);
  assert.equal((await rig.pub("GET", `/s/${id}/api/plan`, { token: t.token })).status, 200);
});

test("comment validation and limits: 1-2000 characters, 10 a minute per token, body 16 KiB", async () => {
  assert.equal(DEFAULT_LIMITS.commentChars, 2000);
  assert.equal(DEFAULT_LIMITS.commentsPerMinute, 10);
  assert.equal(DEFAULT_LIMITS.commentsPerShare, 500);
  assert.equal(DEFAULT_LIMITS.tokensPerShare, 50);
  assert.equal(DEFAULT_LIMITS.pollsPerToken, 2);
  assert.equal(DEFAULT_LIMITS.connections, 200);
  assert.equal(DEFAULT_LIMITS.requestMs, 10_000);
  assert.equal(DEFAULT_LIMITS.bodyBytes, 16 * 1024);
  const t = await auth();
  assert.equal((await comment(t.token, "")).status, 400);
  assert.equal((await comment(t.token, " \u0001 ")).status, 400);
  assert.equal((await comment(t.token, "x".repeat(2001))).status, 429);
  assert.deepEqual((await comment(t.token, "x".repeat(2001))).json, { reason: "text-too-long" });
  assert.equal((await comment(t.token, "x".repeat(2000))).status, 200);
  assert.equal((await rig.pub("POST", `/s/${id}/api/comments`, { token: t.token, body: { text: "a", planVersion: "1" } })).status, 400);
  assert.equal((await rig.pub("POST", `/s/${id}/api/comments`, { token: t.token, body: { text: "a", planVersion: 1, anchor: { quote: 1 } } })).status, 400);
  assert.equal((await rig.pub("POST", `/s/${id}/api/comments`, { token: t.token, raw: Buffer.from("not json") })).status, 400);
  for (let i = 0; i < 9; i++) assert.equal((await comment(t.token, `n${i}`)).status, 200);
  const r = await comment(t.token, "eleventh");
  assert.equal(r.status, 429);
  assert.deepEqual(r.json, { reason: "rate" });
  // another token is not affected; a minute later this one may write again
  const other = await auth({ name: "Bo" });
  assert.equal((await comment(other.token, "mine")).status, 200);
  rig.clock.advance(60_001);
  assert.equal((await comment(t.token, "again")).status, 200);
  const big = await rig.pub("POST", `/s/${id}/api/comments`, { token: t.token, raw: Buffer.alloc(16 * 1024 + 1, 0x20) });
  assert.equal(big.status, 429);
  assert.deepEqual(big.json, { reason: "body-too-large" });
});

test("a share holds 500 comments and 50 tokens at most", async () => {
  await rig.close();
  rig = await mkRig({ limits: { commentsPerShare: 3, tokensPerShare: 2, commentsPerMinute: 100 } });
  const o = await rig.open();
  id = o.shareId;
  pin = o.pin;
  const a = await auth();
  await auth({ name: "Bo" });
  const third = await rig.login(id, pin);
  assert.equal(third.status, 429);
  assert.deepEqual(third.json, { reason: "too-many-logins" });
  for (let i = 0; i < 3; i++) assert.equal((await comment(a.token, `c${i}`)).status, 200);
  const r = await comment(a.token, "one more");
  assert.equal(r.status, 429);
  assert.deepEqual(r.json, { reason: "share-full" });
});

test("GET plan answers the text the session sent (cap 512 KiB), the version and the page state", async () => {
  const t = await auth();
  const before = (await rig.pub("GET", `/s/${id}/api/plan`, { token: t.token })).json;
  assert.deepEqual(before, { version: 1, state: "draft", format: "markdown", text: "" });
  assert.equal((await rig.ctl("plan", { shareId: id, version: 1, text: "# Plan\n- one" })).status, 200);
  assert.deepEqual((await rig.pub("GET", `/s/${id}/api/plan`, { token: t.token })).json, { version: 1, state: "draft", format: "markdown", text: "# Plan\n- one" });
  const big = await rig.ctl("plan", { shareId: id, version: 2, text: "x".repeat(512 * 1024 + 1) });
  assert.equal(big.status, 413);
  assert.equal((await rig.ctl("plan", { shareId: id, version: 2, text: "x".repeat(512 * 1024) })).status, 200);
});

test("the plan version in state follows pages.json (cached by stat)", async () => {
  const t = await auth();
  const v = async (): Promise<unknown> => ((await rig.pub("GET", `/s/${id}/api/state`, { token: t.token })).json as { planVersion: number }).planVersion;
  assert.equal(await v(), 1);
  fs.writeFileSync(rig.pagesIndex, pagesJson(2, "approved"));
  fs.utimesSync(rig.pagesIndex, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.equal(await v(), 2);
  assert.equal(((await rig.pub("GET", `/s/${id}/api/plan`, { token: t.token })).json as { state: string }).state, "approved");
  fs.writeFileSync(rig.pagesIndex, "garbage");
  assert.equal(await v(), 2);
});

test("a long poll returns when a new event arrives", async () => {
  const a = await auth();
  const b = await auth({ name: "Bo" });
  const t0 = Date.now();
  const poll = rig.pub("GET", `/s/${id}/api/state?after=0&wait=10`, { token: a.token });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await comment(b.token, "wakes you")).status, 200);
  const r = await poll;
  assert.equal(r.status, 200);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal((r.json as { comments: unknown[] }).comments.length, 1);
});

test("a long poll ends with the empty 404 when the share closes", async () => {
  const a = await auth();
  const poll = rig.pub("GET", `/s/${id}/api/state?after=0&wait=10`, { token: a.token });
  await new Promise((r) => setTimeout(r, 30));
  await rig.ctl("close", { shareId: id });
  const r = await poll;
  assert.equal(r.status, 404);
  assert.equal(r.body, "");
});

test("the third open long poll of one token is refused with 429; wait is limited to 0..25", async () => {
  const a = await auth();
  const p1 = rig.pub("GET", `/s/${id}/api/state?after=0&wait=20`, { token: a.token });
  const p2 = rig.pub("GET", `/s/${id}/api/state?after=0&wait=20`, { token: a.token });
  await new Promise((r) => setTimeout(r, 30));
  const p3 = await rig.pub("GET", `/s/${id}/api/state?after=0&wait=20`, { token: a.token });
  assert.equal(p3.status, 429);
  assert.deepEqual(p3.json, { reason: "too-many-polls" });
  assert.equal((await rig.pub("GET", `/s/${id}/api/state?after=0&wait=26`, { token: a.token })).status, 400);
  assert.equal((await rig.pub("GET", `/s/${id}/api/state?after=-1`, { token: a.token })).status, 400);
  await rig.ctl("pin", { shareId: id });
  assert.equal((await p1).status, 404);
  assert.equal((await p2).status, 404);
});

test("presence: a token is connected 45 s after its last request, agents lists only agent tokens, master.connected follows the control polls", async () => {
  const human = await auth({ name: "Hu" });
  const agent = await auth({ name: "Ana", kind: "agent", agent: "Bot" });
  const st = async (t: string): Promise<{ agents: { agent: string; name: string }[]; master: { name: string; connected: boolean } }> => (await rig.pub("GET", `/s/${id}/api/state`, { token: t })).json as never;
  let s = await st(human.token);
  assert.deepEqual(s.agents, [{ agent: "Bot", name: "Ana" }]);
  assert.deepEqual(s.master, { name: "Foreman", connected: true });
  rig.clock.advance(44_000);
  assert.equal((await st(human.token)).agents.length, 1);
  rig.clock.advance(2000);
  s = await st(human.token);
  assert.deepEqual(s.agents, []);
  assert.equal(s.master.connected, false);
  await rig.ctl("pending", { shareId: id });
  assert.equal((await st(human.token)).master.connected, true);
  // the agent comes back with a request
  await rig.pub("GET", `/s/${id}/api/plan`, { token: agent.token });
  assert.equal((await st(human.token)).agents.length, 1);
});

test("an open long poll keeps a token connected beyond 45 s", async () => {
  const human = await auth();
  const agent = await auth({ kind: "agent", agent: "Bot" });
  const poll = rig.pub("GET", `/s/${id}/api/state?after=0&wait=20`, { token: agent.token });
  await new Promise((r) => setTimeout(r, 30));
  rig.clock.advance(120_000);
  const s = (await rig.pub("GET", `/s/${id}/api/state`, { token: human.token })).json as { agents: unknown[] };
  assert.equal(s.agents.length, 1);
  await rig.ctl("close", { shareId: id });
  await poll;
});

const FRAME_CSP = "sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'";
const SHELL_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'";

test("the frame serves plan.html with the page server headers and the D13 directives; stored bytes stay, zoom is injected", async () => {
  const t = await auth();
  const r = await rig.pub("GET", t.frame);
  assert.equal(r.status, 200);
  assert.deepEqual(
    { ...r.headers, "Content-Length": undefined },
    { "Content-Security-Policy": FRAME_CSP, "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8", "Content-Length": undefined },
  );
  assert.ok(r.body.includes("<h1>Plan</h1>"));
  assert.ok(r.body.includes("<script>") && r.body.indexOf("<script>") < r.body.lastIndexOf("</body"));
  assert.equal(fs.readFileSync(rig.planFile, "utf8"), PLAN_HTML);
});

test("the serve-time hook of the frame is replaceable and sees the stored HTML", async () => {
  await rig.close();
  rig = await mkRig({ transformFrame: (h) => h.replace("</body", "<!--hook--></body") });
  const o = await rig.open();
  id = o.shareId;
  const t = await rig.login(id, o.pin);
  const r = await rig.pub("GET", t.frame);
  assert.ok(r.body.includes("<!--hook--></body"));
  assert.ok(!r.body.includes("<script>"));
});

test("below a frame token only plan.html is served: any other path, a wrong token and other methods are 404", async () => {
  const t = await auth();
  fs.writeFileSync(path.join(path.dirname(rig.planFile), "note-1.html"), "<p>secret note</p>");
  const base = t.frame.replace(/plan\.html$/, "");
  for (const p of ["note-1.html", "pages.json", "plan.html/x", "../plan.html", "..%2Fplan.html", "PLAN.HTML", "", "plan.md"]) {
    const r = await rig.pub("GET", base + p);
    assert.equal(r.status, 404, p);
    assert.equal(r.body, "", p);
  }
  assert.equal((await rig.pub("GET", `/s/${id}/f/${"A".repeat(32)}/plan.html`)).status, 404);
  assert.equal((await rig.pub("POST", t.frame)).status, 404);
  assert.equal((await rig.pub("GET", `/s/${id}/f/plan.html`)).status, 404);
  // a frame token of another share does not open this one
  const o2 = await rig.open({ sessionId: "s2", ...mkSecond(rig) });
  const t2 = await rig.login(o2.shareId, o2.pin);
  assert.equal((await rig.pub("GET", t2.frame.replace(o2.shareId, id))).status, 404);
});

function mkSecond(r: Rig): { planFile: string; pagesIndex: string } {
  const dir = path.join(r.tmp, "show", "s2", "pages");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plan.html"), "<html><body>second plan</body></html>");
  fs.writeFileSync(path.join(dir, "pages.json"), pagesJson(5));
  return { planFile: path.join(dir, "plan.html"), pagesIndex: path.join(dir, "pages.json") };
}

test("a second share on the running server is reachable with its own PIN and plan", async () => {
  const o2 = await rig.open({ sessionId: "s2", ...mkSecond(rig) });
  assert.notEqual(o2.shareId, id);
  assert.equal((await rig.login(o2.shareId, pin)).status, o2.pin === pin ? 200 : 401);
  const t2 = await rig.login(o2.shareId, o2.pin);
  assert.equal(t2.status, 200);
  assert.ok((await rig.pub("GET", t2.frame)).body.includes("second plan"));
  const t1 = await auth();
  assert.ok((await rig.pub("GET", t1.frame)).body.includes("<h1>Plan</h1>"));
  // a token of one share does not work on the other
  assert.equal((await rig.pub("GET", `/s/${o2.shareId}/api/plan`, { token: t1.token })).status, 404);
});

test("the shell page and /cert.pem are public; the shell carries the D14 headers", async () => {
  const r = await rig.pub("GET", `/s/${id}/`);
  assert.equal(r.status, 200);
  assert.deepEqual(
    { ...r.headers, "Content-Length": undefined },
    { "Content-Security-Policy": SHELL_CSP, "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8", "Content-Length": undefined },
  );
  assert.equal(r.body, fs.readFileSync(path.join(import.meta.dirname, "..", "share-app", "index.html"), "utf8"));
  assert.equal((await rig.pub("GET", `/s/${id}/app.js`)).status, 404);
  assert.equal((await rig.pub("GET", `/s/${id}/../index.html`)).status, 404);
  assert.equal((await rig.pub("POST", `/s/${id}/`)).status, 404);
  const c = await rig.pub("GET", "/cert.pem");
  assert.equal(c.status, 200);
  assert.match(c.body, /^-----BEGIN CERTIFICATE-----/);
});
