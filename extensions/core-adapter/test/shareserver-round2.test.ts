// Round 2 hardening of the share server (plan-sharing ledger item 6): the control key goes only to a proven listener, host check, serialised open,
// PIN change order, logout wakes long polls, token cap; and the shell files with their D14 headers (ledger item 5).
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { plainHost, shareControl, SHELL_CSP } from "../shareserver.ts";
import type { ShareServerRecord } from "../shareserver.ts";
import { mkRig, mkShow, readShellFile } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";

let rig: Rig | undefined;
afterEach(() => {
  rig?.close();
  rig = undefined;
});

/** Two `open` commands handed to the handler in the same tick (sockets would spread them over event loop turns and hide the race). */
async function openTogether(r: Rig, bodies: Record<string, unknown>[]): Promise<{ status: number; json: Record<string, unknown> }[]> {
  const peer = { address: "127.0.0.1" };
  const replies = await Promise.all(bodies.map((b) => r.server.handleControl({ method: "POST", url: "/control/open", headers: { "x-share-control-key": r.server.record.controlKey }, body: Buffer.from(JSON.stringify(b)) }, peer)));
  return replies.map((x) => ({ status: x.status, json: JSON.parse(x.body.toString("utf8")) as Record<string, unknown> }));
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen({ port: 0, host: "127.0.0.1" }, () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });

test("shareControl sends no control key to a listener that does not prove itself", async () => {
  const seen: Array<string | string[] | undefined> = [];
  const fake = http.createServer((req, res) => {
    seen.push(req.headers["x-share-control-key"]);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((r) => fake.listen({ port: 0, host: "127.0.0.1" }, r));
  try {
    const rec: ShareServerRecord = { v: 1, pid: process.pid, controlPort: (fake.address() as net.AddressInfo).port, controlKey: "secret-key-secret-key-secret-key-1234", publicPort: null, version: "1", startedAt: 1 };
    assert.equal(await shareControl(rec, "status", { sessionId: "x" }), null);
    assert.ok(seen.length >= 1, "the fake listener was asked (the health probe)");
    assert.deepEqual(seen.filter((k) => k !== undefined), []);
  } finally {
    fake.close();
    fake.closeAllConnections();
  }
});

test("shareControl still reaches the real server (health first, then the command)", async () => {
  rig = await mkRig();
  const a = await shareControl(rig.server.record, "status", { sessionId: "none" });
  assert.equal(a?.status, 200);
});

test("plainHost: names that survive domainToASCII, IPs, nothing else", () => {
  for (const h of ["localhost", "Plan-Box.example", "plan.example.", "127.0.0.1", "::1", "[::1]", "fe80::1%eth0"]) assert.equal(plainHost(h), true, h);
  for (const h of ["a/b", "1.2.3", "a b", "münchen.de", "", "[1.2.3.4]", "a@b", "x:80", "a?b"]) assert.equal(plainHost(h), false, h);
});

test("open: a host that does not round-trip is refused with bad-host; IPs and plain names pass", async () => {
  rig = await mkRig();
  for (const host of ["a/b", "1.2.3", "münchen.de"]) {
    const r = await rig.ctl("open", { sessionId: "s1", planFile: rig.planFile, pagesIndex: rig.pagesIndex, title: "t", master: "M", host, port: 0 });
    assert.equal(r.status, 400, host);
    assert.equal(r.json.error, "bad-host");
    assert.match(String(r.json.message), /pages\.share\.host/);
  }
  const v6 = await rig.open({ host: "::1" });
  assert.match(v6.url, /^https:\/\/\[::1\]:\d+\/s\//);
});

test("two opens at the same moment on one port: both succeed, one listener", async () => {
  rig = await mkRig();
  const port = await freePort();
  const s2 = mkShow(rig.tmp, "s2");
  const body = (sid: string, f: { planFile: string; pagesIndex: string }) => ({ sessionId: sid, planFile: f.planFile, pagesIndex: f.pagesIndex, title: "t", master: "M", host: "localhost", port });
  const [a, b] = await openTogether(rig, [body("s1", rig), body("s2", s2)]);
  assert.equal(a.status, 200, JSON.stringify(a.json));
  assert.equal(b.status, 200, JSON.stringify(b.json));
  assert.equal(rig.server.publicPort, port);
  assert.equal(rig.logs.filter((l) => l.startsWith("bind public port")).length, 1);
});

test("two opens at the same moment on port 0: one listener, no orphan", async () => {
  rig = await mkRig();
  const s2 = mkShow(rig.tmp, "s2");
  const body = (sid: string, f: { planFile: string; pagesIndex: string }) => ({ sessionId: sid, planFile: f.planFile, pagesIndex: f.pagesIndex, title: "t", master: "M", host: "localhost", port: 0 });
  const [a, b] = await openTogether(rig, [body("s1", rig), body("s2", s2)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(new URL(String(a.json.url)).port, new URL(String(b.json.url)).port);
  assert.equal(rig.logs.filter((l) => l.startsWith("bind public port")).length, 1);
});

test("PIN change: a store error leaves the PIN in memory and on disk as it was", async () => {
  rig = await mkRig();
  const o = await rig.open();
  // the event log cannot be written: a directory sits where the file goes
  fs.mkdirSync(rig.server.store.eventsFile(o.shareId), { recursive: true });
  const r = await rig.ctl("pin", { shareId: o.shareId });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, "store");
  assert.equal((await rig.login(o.shareId, o.pin)).status, 200, "the old PIN still works");
  const disk = JSON.parse(fs.readFileSync(rig.server.store.recordFile(o.shareId), "utf8")) as { pin: string };
  assert.equal(disk.pin, o.pin);
});

test("logout ends that token's open long poll at once with the empty 404", async () => {
  rig = await mkRig();
  const o = await rig.open();
  const t = await rig.login(o.shareId, o.pin);
  const other = await rig.login(o.shareId, o.pin);
  const seq = (await rig.pub("GET", `/s/${o.shareId}/api/state?wait=0`, { token: t.token })).json!.seq as number;
  const poll = rig.pub("GET", `/s/${o.shareId}/api/state?after=${seq}&wait=25`, { token: t.token });
  const otherPoll = rig.pub("GET", `/s/${o.shareId}/api/state?after=${seq}&wait=1`, { token: other.token });
  await new Promise((r) => setTimeout(r, 50));
  await rig.pub("POST", `/s/${o.shareId}/api/logout`, { token: t.token });
  const timeout = new Promise<string>((r) => setTimeout(() => r("timeout"), 3000));
  const got = await Promise.race([poll, timeout]);
  assert.notEqual(got, "timeout", "the poll did not end at logout");
  const r = got as { status: number; body: string };
  assert.equal(r.status, 404);
  assert.equal(r.body, "");
  // the other token's poll is not touched by it (it ends by its own timeout with a state)
  assert.equal((await otherPoll).status, 200);
});

test("the token cap counts live tokens: a logout frees a slot", async () => {
  rig = await mkRig({ limits: { tokensPerShare: 2 } });
  const o = await rig.open();
  const a = await rig.login(o.shareId, o.pin);
  await rig.login(o.shareId, o.pin);
  assert.equal((await rig.login(o.shareId, o.pin)).status, 429);
  await rig.pub("POST", `/s/${o.shareId}/api/logout`, { token: a.token });
  assert.equal((await rig.login(o.shareId, o.pin)).status, 200);
  assert.equal((await rig.login(o.shareId, o.pin)).status, 429);
});

test("the shell serves app.js and app.css with the D14 headers", async () => {
  rig = await mkRig();
  const o = await rig.open();
  const dir = path.join(import.meta.dirname, "..", "share-app");
  for (const [name, type] of [["app.js", "text/javascript; charset=utf-8"], ["app.css", "text/css; charset=utf-8"]] as const) {
    const r = await rig.pub("GET", `/s/${o.shareId}/${name}`);
    assert.equal(r.status, 200, name);
    assert.equal(r.headers["Content-Type"], type);
    assert.equal(r.headers["Content-Security-Policy"], SHELL_CSP);
    assert.equal(r.headers["Referrer-Policy"], "no-referrer");
    assert.equal(r.headers["X-Content-Type-Options"], "nosniff");
    assert.equal(r.headers["Cache-Control"], "no-store");
    assert.equal(r.body, readShellFile(path.join(dir, name)));
  }
  assert.equal((await rig.pub("GET", `/s/${o.shareId}/app.js.map`)).status, 404);
});

test("the HTTPS server's own request timeout stays above the body timer, so Node never cuts the socket right after our request-too-slow answer", async () => {
  rig = await mkRig({ limits: { requestMs: 300 } });
  await rig.open();
  const https = (rig.server as unknown as { publicServer: { requestTimeout: number; headersTimeout: number } }).publicServer;
  assert.ok(https.requestTimeout > 300, `requestTimeout ${https.requestTimeout}`);
  assert.equal(https.headersTimeout, 300);
});

test("an open after the last close and a cert renew serves and reports the renewed certificate", async () => {
  const { renewShareCert, readShareCert } = await import("../sharecert.ts");
  const tls = await import("node:tls");
  rig = await mkRig();
  const a = await rig.open({ port: 0, host: "localhost" });
  assert.equal((await rig.ctl("close", { shareId: a.shareId })).status, 200);
  renewShareCert({ stateDir: rig.stateDir, host: "localhost", now: rig.clock.now });
  const disk = readShareCert(rig.stateDir)!;
  assert.notEqual(disk.fingerprint256, a.fingerprint256);
  const b = await rig.open({ port: 0, host: "localhost" });
  assert.equal(b.fingerprint256, disk.fingerprint256);
  const port = Number(new URL(String(b.url)).port);
  const seen = await new Promise<string>((resolve, reject) => {
    const sock = tls.connect({ port, host: "127.0.0.1", rejectUnauthorized: false }, () => {
      const f = sock.getPeerCertificate().fingerprint256;
      sock.destroy();
      resolve(f);
    });
    sock.on("error", reject);
  });
  assert.equal(seen, disk.fingerprint256);
});
