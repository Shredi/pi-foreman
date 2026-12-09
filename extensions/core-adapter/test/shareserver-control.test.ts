// The control API and the lifecycle of the share server (plan-sharing D1-D3, D8, D9, D26 timers, D30): key, loopback peer, commands, timers, log, rebuild.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { X509Certificate } from "node:crypto";
import { httpShareHealth, isLoopbackPeer, readShareServer, realShareDeps, SESSION_GONE_MS, shareHealthProof, startShareServer } from "../shareserver.ts";
import { SHARE_KEEP_MS } from "../sharestore.ts";
import { mkRig } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";
import { posixOnly } from "./_platform.ts";

let rig: Rig;
beforeEach(async () => {
  rig = await mkRig();
});
afterEach(() => rig.close());

const HOUR = 3_600_000;

test("server.json holds the control port, a 32-byte key, build and pid (0600); the log names the start", { skip: posixOnly }, () => {
  const rec = readShareServer(rig.stateDir)!;
  assert.equal(rec.pid, process.pid);
  assert.equal(rec.build, "testbuild");
  assert.equal(rec.controlPort, rig.server.controlPort);
  assert.equal(Buffer.from(rec.controlKey, "base64url").length, 32);
  assert.equal(fs.statSync(path.join(rig.stateDir, "server.json")).mode & 0o777, 0o600);
  assert.ok(rig.logs[0].startsWith("start pid"));
});

test("control: a missing or wrong key is refused, also for an unknown command", async () => {
  const s = rig.server;
  const req = (headers: Record<string, string>, url = "/control/status") => s.handleControl({ method: "POST", url, headers, body: Buffer.from('{"sessionId":"x"}') }, { address: "127.0.0.1" });
  assert.equal((await req({})).status, 401);
  assert.equal((await req({ "x-share-control-key": "wrong" })).status, 401);
  assert.equal((await req({}, "/control/whatever")).status, 401);
  assert.equal((await req({ "x-share-control-key": s.record.controlKey })).status, 200);
  const viaSocket = await rig.ctl("status", { sessionId: "none" }, "wrong");
  assert.equal(viaSocket.status, 401);
  assert.equal(viaSocket.json.ok, false);
});

test("control: a non-loopback peer is refused even with the right key", async () => {
  const s = rig.server;
  const headers = { "x-share-control-key": s.record.controlKey };
  for (const address of ["192.0.2.7", "::2", "fe80::1", "10.1.2.3", "", "::ffff:192.0.2.7"]) {
    const r = await s.handleControl({ method: "POST", url: "/control/status", headers, body: Buffer.from('{"sessionId":"x"}') }, { address });
    assert.equal(r.status, 403, address);
  }
  for (const address of ["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1"]) assert.equal(isLoopbackPeer(address), true, address);
  assert.equal(isLoopbackPeer("fe80::1%lo0"), false);
  assert.equal((await s.handleControl({ method: "POST", url: "/control/status", headers, body: Buffer.from('{"sessionId":"x"}') }, { address: "::1" })).status, 200);
  const h = await s.handleControl({ method: "GET", url: `/control/health/${"a".repeat(22)}`, headers: {}, body: Buffer.alloc(0) }, { address: "10.0.0.5" });
  assert.equal(h.status, 403);
});

test("control: an unknown command, a bad body and a GET answer a clear error", async () => {
  const r = await rig.ctl("frobnicate", {});
  assert.equal(r.status, 400);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error, "unknown-command");
  assert.match(String(r.json.message), /unknown command/);
  assert.equal(r.json.command, "frobnicate");
  const bad = await rig.server.handleControl({ method: "POST", url: "/control/status", headers: { "x-share-control-key": rig.server.record.controlKey }, body: Buffer.from("[1]") }, { address: "127.0.0.1" });
  assert.equal(bad.status, 400);
  assert.equal((JSON.parse(bad.body.toString()) as { error: string }).error, "bad-json");
  const unknownShare = await rig.ctl("pending", { shareId: "a".repeat(26) });
  assert.equal(unknownShare.status, 404);
  assert.equal(unknownShare.json.error, "unknown-share");
});

test("health: the proof verifies under the control key and not under another", async () => {
  const rec = readShareServer(rig.stateDir)!;
  const h = await httpShareHealth(rec);
  assert.deepEqual(h, { pid: process.pid, version: "0.0.0-test", build: "testbuild", controlPort: rec.controlPort });
  assert.equal(await httpShareHealth({ ...rec, controlKey: "x".repeat(43) }), null);
  assert.equal(await httpShareHealth({ ...rec, pid: process.pid + 1 }), null);
  assert.notEqual(shareHealthProof("a", "n".repeat(22), h!, { address: "127.0.0.1", port: 1 }), shareHealthProof("b", "n".repeat(22), h!, { address: "127.0.0.1", port: 1 }));
  assert.equal(shareHealthProof("a", "n".repeat(22), h!, { address: "::ffff:127.0.0.1", port: 1 }), shareHealthProof("a", "n".repeat(22), h!, { address: "127.0.0.1", port: 1 }));
});

test("open: answers id, PIN, expiry, fingerprint and URL; hours default 8, at most 72; the certificate names the host", async () => {
  const a = await rig.open({ hours: undefined });
  assert.match(a.shareId, /^[a-z2-7]{26}$/);
  assert.match(a.pin, /^\d{6}$/);
  assert.equal(a.expiresAt - rig.clock.now(), 8 * HOUR);
  assert.equal(new X509Certificate(fs.readFileSync(path.join(rig.stateDir, "tls", "cert.pem"))).fingerprint256, a.fingerprint256);
  const port = rig.server.publicPort!;
  assert.equal(a.url, `https://localhost:${port}/s/${a.shareId}/`);
  const b = await rig.open({ sessionId: "s2", hours: 100 });
  assert.equal(b.expiresAt - rig.clock.now(), 72 * HOUR);
  assert.equal((await rig.ctl("open", { sessionId: "s3", planFile: rig.planFile, pagesIndex: rig.pagesIndex, host: "localhost", port: 0, hours: 0 })).status, 400);
});

test("open: one share per session, bad plan paths refused, a host the certificate does not name refused with the fix", async () => {
  await rig.open();
  const again = await rig.ctl("open", { sessionId: "s1", planFile: rig.planFile, pagesIndex: rig.pagesIndex, host: "localhost", port: 0 });
  assert.equal(again.status, 409);
  assert.equal(again.json.error, "already-open");
  const other = path.join(rig.tmp, "other.html");
  fs.writeFileSync(other, "x");
  const badPlan = await rig.ctl("open", { sessionId: "s2", planFile: other, pagesIndex: rig.pagesIndex, host: "localhost", port: 0 });
  assert.equal(badPlan.json.error, "bad-plan");
  const missing = await rig.ctl("open", { sessionId: "s2", planFile: path.join(rig.tmp, "show", "zz", "pages", "plan.html"), pagesIndex: rig.pagesIndex, host: "localhost", port: 0 });
  assert.equal(missing.json.error, "no-plan-page");
  const host = await rig.ctl("open", { sessionId: "s2", planFile: rig.planFile, pagesIndex: rig.pagesIndex, host: "elsewhere.example", port: 0 });
  assert.equal(host.status, 409);
  assert.equal(host.json.error, "cert-host");
  assert.match(String(host.json.message), /foreman share cert renew/);
  assert.equal((await rig.ctl("open", { sessionId: "s2" })).json.error, "bad-request");
  assert.equal((await rig.ctl("open", { sessionId: "s2", planFile: rig.planFile, pagesIndex: rig.pagesIndex, host: "localhost", port: 70000 })).status, 400);
});

test("open: a port in use answers a clear error and opens no share; a different port while shares are open is refused", async () => {
  const blocker = net.createServer();
  await new Promise<void>((r) => blocker.listen(0, r));
  const taken = (blocker.address() as net.AddressInfo).port;
  try {
    const r = await rig.ctl("open", { sessionId: "s1", planFile: rig.planFile, pagesIndex: rig.pagesIndex, host: "localhost", port: taken });
    assert.equal(r.status, 409);
    assert.equal(r.json.error, "port-in-use");
    assert.match(String(r.json.message), new RegExp(String(taken)));
    assert.equal(rig.server.openShares().length, 0);
    assert.equal(rig.server.publicPort, null);
  } finally {
    await new Promise<void>((r) => blocker.close(() => r()));
  }
  await rig.open();
  const bound = rig.server.publicPort!;
  const free = bound === 50000 ? 50001 : 50000;
  const mm = await rig.ctl("open", { sessionId: "s2", planFile: rig.planFile, pagesIndex: rig.pagesIndex, host: "localhost", port: free });
  assert.equal(mm.json.error, "port-mismatch");
});

test("pending lists undelivered comments, delivered removes them, reply validates outcome and length, status finds the share after a reload", async () => {
  const o = await rig.open();
  const t = await rig.login(o.shareId, o.pin);
  const post = (text: string) => rig.pub("POST", `/s/${o.shareId}/api/comments`, { token: t.token, body: { anchor: { quote: "q", occurrence: 0 }, text, planVersion: 1 } });
  const c1 = String((await post("one")).json?.id);
  const c2 = String((await post("two")).json?.id);
  let p = await rig.ctl("pending", { shareId: o.shareId });
  const list = p.json.comments as { id: string; text: string; name: string; kind: string; planVersion: number }[];
  assert.deepEqual(list.map((c) => [c.id, c.text, c.name, c.kind, c.planVersion]), [[c1, "one", "Ana", "human", 1], [c2, "two", "Ana", "human", 1]]);
  await rig.ctl("delivered", { shareId: o.shareId, ids: [c1, "unknown"] });
  p = await rig.ctl("pending", { shareId: o.shareId });
  assert.deepEqual((p.json.comments as { id: string }[]).map((c) => c.id), [c2]);
  assert.equal((await rig.ctl("reply", { shareId: o.shareId, id: c2, outcome: "maybe", text: "x" })).json.error, "bad-request");
  assert.equal((await rig.ctl("reply", { shareId: o.shareId, id: c2, outcome: "noted", text: "x".repeat(1001) })).json.error, "text-too-long");
  assert.equal((await rig.ctl("reply", { shareId: o.shareId, id: "nope", outcome: "noted", text: "x" })).json.error, "unknown-comment");
  assert.equal((await rig.ctl("reply", { shareId: o.shareId, id: c2, outcome: "noted", text: "x".repeat(1000) })).status, 200);
  const st = await rig.ctl("status", { sessionId: "s1" });
  const share = st.json.share as Record<string, unknown>;
  assert.equal(share.shareId, o.shareId);
  assert.equal(share.pin, o.pin);
  assert.equal(share.url, o.url);
  assert.equal(share.fingerprint256, o.fingerprint256);
  assert.equal(share.commentsOpen, true);
  assert.equal(share.locked, false);
  assert.equal((await rig.ctl("status", { sessionId: "nobody" })).json.share, null);
  await rig.ctl("close", { shareId: o.shareId });
  assert.equal((await rig.ctl("status", { sessionId: "s1" })).json.share, null);
  assert.equal((await rig.ctl("pending", { shareId: o.shareId })).status, 404);
});

test("a share closes when its session did not poll for 15 minutes; a poll in between keeps it", async () => {
  const o = await rig.open();
  const t = await rig.login(o.shareId, o.pin);
  rig.clock.advance(SESSION_GONE_MS - 1000);
  rig.server.tick();
  assert.equal((await rig.pub("GET", `/s/${o.shareId}/api/plan`, { token: t.token })).status, 200);
  await rig.ctl("pending", { shareId: o.shareId });
  rig.clock.advance(SESSION_GONE_MS - 1000);
  rig.server.tick();
  assert.equal((await rig.pub("GET", `/s/${o.shareId}/api/plan`, { token: t.token })).status, 200);
  rig.clock.advance(1000);
  rig.server.tick();
  assert.equal((await rig.pub("GET", `/s/${o.shareId}/api/plan`, { token: t.token })).status, 404);
  assert.equal(rig.server.store.get(o.shareId)!.closed!.reason, "session-gone");
});

test("a share closes at expiresAt and the process exits 60 s after the last share", async () => {
  const o = await rig.open({ hours: 1 });
  const t = await rig.login(o.shareId, o.pin);
  rig.clock.advance(HOUR - 1);
  await rig.ctl("pending", { shareId: o.shareId });
  rig.server.tick();
  assert.equal((await rig.pub("GET", `/s/${o.shareId}/api/plan`, { token: t.token })).status, 200);
  rig.clock.advance(1);
  rig.server.tick();
  assert.equal((await rig.pub("GET", `/s/${o.shareId}/api/plan`, { token: t.token })).status, 404);
  assert.equal(rig.server.store.get(o.shareId)!.closed!.reason, "expired");
  assert.ok(rig.logs.some((l) => /share expired/.test(l)));
  rig.clock.advance(59_000);
  rig.server.tick();
  assert.deepEqual(rig.exits, []);
  rig.clock.advance(1000);
  rig.server.tick();
  assert.deepEqual(rig.exits, [0]);
  assert.equal(readShareServer(rig.stateDir), null);
  assert.ok(rig.logs.some((l) => l.startsWith("exit ")));
});

test("a server that never gets a share exits 60 s after its start; an open share holds it", async () => {
  rig.clock.advance(59_000);
  rig.server.tick();
  assert.deepEqual(rig.exits, []);
  const o = await rig.open();
  rig.clock.advance(HOUR);
  await rig.ctl("pending", { shareId: o.shareId });
  rig.server.tick();
  assert.deepEqual(rig.exits, []);
  await rig.ctl("close", { shareId: o.shareId });
  rig.clock.advance(59_000);
  rig.server.tick();
  assert.deepEqual(rig.exits, []);
  rig.clock.advance(1000);
  rig.server.tick();
  assert.deepEqual(rig.exits, [0]);
});

test("a closed share's folder is deleted after 7 days", async () => {
  const o = await rig.open();
  await rig.ctl("close", { shareId: o.shareId });
  const rec = path.join(rig.stateDir, "shares", `${o.shareId}.json`);
  const dir = path.join(rig.stateDir, "shares", o.shareId);
  assert.ok(fs.existsSync(rec) && fs.existsSync(dir));
  const o2 = await rig.open({ sessionId: "s2" });
  rig.clock.advance(SHARE_KEEP_MS - 5000);
  await rig.ctl("pending", { shareId: o2.shareId });
  rig.server.tick();
  assert.ok(fs.existsSync(rec));
  rig.clock.advance(5000 + 60_000);
  await rig.ctl("pending", { shareId: o2.shareId });
  rig.server.tick();
  assert.equal(fs.existsSync(rec), false);
  assert.equal(fs.existsSync(dir), false);
});

test("the log holds start, bind, open, close, expiry and lock lines and no PIN, token, name, share id or path", async () => {
  const o = await rig.open();
  const t = await rig.login(o.shareId, o.pin, { name: "Zelda Fitzgerald" });
  await rig.pub("POST", `/s/${o.shareId}/api/comments`, { token: t.token, body: { anchor: { quote: "secretquote", occurrence: 0 }, text: "secretcomment", planVersion: 1 } });
  for (let i = 0; i < 20; i++) await rig.login(o.shareId, "987xyz");
  await rig.ctl("pin", { shareId: o.shareId });
  await rig.ctl("close", { shareId: o.shareId });
  const text = rig.logs.join("\n");
  for (const s of ["start pid", "bind public port", "share opened", "share closed", "login locked"]) assert.ok(text.includes(s), s);
  const rec = readShareServer(rig.stateDir);
  const secrets = [o.pin, t.token, "Zelda", "secretquote", "secretcomment", o.shareId, t.frame, rig.planFile, rig.tmp, "/s/", "987xyz"];
  for (const s of secrets) assert.ok(!text.includes(s), `log leaks ${s}`);
  assert.ok(!text.includes(rec?.controlKey ?? "nokey"));
});

test("the real log file is appended under state/share/server.log with mode 0600", { skip: posixOnly }, () => {
  const d = realShareDeps({ PI_CODING_AGENT_DIR: rig.agentDir } as NodeJS.ProcessEnv);
  d.log("hello");
  const f = path.join(rig.stateDir, "server.log");
  assert.match(fs.readFileSync(f, "utf8"), / hello\n$/);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test("a new server rebuilds from events.jsonl: shares open again, comments and answers kept, old tokens gone", async () => {
  const o = await rig.open();
  const t = await rig.login(o.shareId, o.pin);
  const c = String((await rig.pub("POST", `/s/${o.shareId}/api/comments`, { token: t.token, body: { anchor: null, text: "kept", planVersion: 1 } })).json?.id);
  await rig.ctl("delivered", { shareId: o.shareId, ids: [c] });
  await rig.ctl("reply", { shareId: o.shareId, id: c, outcome: "accepted", text: "yes" });
  await rig.ctl("closeComments", { shareId: o.shareId });
  rig.server.shutdown(0, "restart");
  const second = await mkRigOn(rig);
  try {
    const st = await second.ctl("status", { sessionId: "s1" });
    const share = st.json.share as { shareId: string; pin: string; commentsOpen: boolean };
    assert.equal(share.shareId, o.shareId);
    assert.equal(share.pin, o.pin);
    assert.equal(share.commentsOpen, false);
    assert.equal((await second.pub("GET", `/s/${o.shareId}/api/plan`, { token: t.token })).status, 404);
    const t2 = await second.login(o.shareId, o.pin);
    assert.equal(t2.status, 200);
    const s = (await second.pub("GET", `/s/${o.shareId}/api/state`, { token: t2.token })).json as { comments: { id: string; state: string; outcome: string; text: string }[]; seq: number };
    assert.deepEqual(s.comments.map((x) => [x.id, x.state, x.outcome, x.text]), [[c, "answered", "accepted", "kept"]]);
    assert.equal(s.seq, 4);
    assert.equal(second.server.publicPort !== null, true);
  } finally {
    second.server.shutdown(0, "test end");
  }
});

test("a restart after the share's end closes it instead of reopening it", async () => {
  const o = await rig.open({ hours: 1 });
  rig.server.shutdown(0, "restart");
  rig.clock.advance(2 * HOUR);
  const second = await mkRigOn(rig);
  try {
    assert.equal((await second.ctl("status", { sessionId: "s1" })).json.share, null);
    assert.equal(second.server.store.get(o.shareId)!.closed!.reason, "expired");
  } finally {
    second.server.shutdown(0, "test end");
  }
});

/** A second server on the agent dir of `r` (the first one has shut down). */
async function mkRigOn(r: Rig): Promise<Rig> {
  const { mkRig: make } = await import("./_shareharness.ts");
  return make({ agentDir: r.agentDir, clock: r.clock });
}

test("a second server refuses to start while one answers", async () => {
  const exits: number[] = [];
  const logs: string[] = [];
  const s = await startShareServer({ agentDir: rig.agentDir, version: "x", now: rig.clock.now, log: (l) => logs.push(l), exit: (c) => exits.push(c), pid: process.pid + 1 });
  assert.equal(s, null);
  assert.deepEqual(exits, [0]);
  assert.ok(logs.some((l) => /already runs/.test(l)));
});

test("two parallel opens for one session give one share and one already-open", async () => {
  const args = { sessionId: "sp", planFile: rig.planFile, pagesIndex: rig.pagesIndex, host: "localhost", port: 0 };
  const [a, b] = await Promise.all([rig.ctl("open", args), rig.ctl("open", args)]);
  const codes = [a.status, b.status].sort((x, y) => x - y);
  assert.deepEqual(codes, [200, 409]);
  assert.equal([a, b].find((r) => r.status === 409)!.json.error, "already-open");
  const st = await rig.ctl("status", { sessionId: "sp" });
  assert.ok(st.json.share);
});

test("status: while an open for the session is in progress the answer says `opening: true`; after it, the share; an unknown session has no `opening`", async () => {
  const args = { sessionId: "s-open", planFile: rig.planFile, pagesIndex: rig.pagesIndex, host: "localhost", port: 0 };
  // straight into the handler (no health check between the two calls): the status is handled while the open waits for its listener
  const raw = (cmd: string, body: Record<string, unknown>) =>
    rig.server.handleControl({ method: "POST", url: `/control/${cmd}`, headers: { "x-share-control-key": rig.server.record.controlKey }, body: Buffer.from(JSON.stringify(body)) }, { address: "127.0.0.1" });
  const openP = raw("open", args);
  const during = JSON.parse((await raw("status", { sessionId: "s-open" })).body.toString("utf8")) as Record<string, unknown>;
  assert.equal((await openP).status, 200);
  assert.equal(during.share, null);
  assert.equal(during.opening, true);
  const after = await rig.ctl("status", { sessionId: "s-open" });
  assert.ok(after.json.share);
  assert.equal(after.json.opening, undefined);
  assert.equal((await rig.ctl("status", { sessionId: "nobody" })).json.opening, undefined);
});
