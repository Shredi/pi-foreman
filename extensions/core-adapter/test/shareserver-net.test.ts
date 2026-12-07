// The share server on real sockets (127.0.0.1, port 0): TLS with the stored certificate, the connection cap, slow requests, the spawned process.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";
import { spawnShareServe, httpShareHealth, readShareServer, shareControl } from "../shareserver.ts";
import { readShareCert, shareStateDir } from "../sharecert.ts";
import { mkRig } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import * as path from "node:path";

let rig: Rig | undefined;
afterEach(() => rig?.close());

const get = (rg: Rig, p: string, ca: string): Promise<{ status: number; headers: http_headers; body: string }> =>
  new Promise((resolve, reject) => {
    https
      .get({ host: "127.0.0.1", port: rg.server.publicPort!, path: p, ca, servername: "localhost" }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers as http_headers, body }));
      })
      .on("error", reject);
  });
type http_headers = Record<string, string | string[] | undefined>;

test("the public listener speaks TLS with the stored certificate: cert.pem, the shell, and a login over the wire", async () => {
  rig = await mkRig();
  const o = await rig.open();
  const ca = readShareCert(rig.stateDir)!.certPem;
  const c = await get(rig, "/cert.pem", ca);
  assert.equal(c.status, 200);
  assert.equal(c.body, ca);
  const shell = await get(rig, `/s/${o.shareId}/`, ca);
  assert.equal(shell.status, 200);
  assert.match(String(shell.headers["content-security-policy"]), /^default-src 'none'; script-src 'self'/);
  const login = await new Promise<{ status: number; json: { token: string } }>((resolve, reject) => {
    const body = JSON.stringify({ name: "Ana", pin: o.pin, kind: "human" });
    const req = https.request({ host: "127.0.0.1", port: rig!.server.publicPort!, path: `/s/${o.shareId}/api/login`, method: "POST", ca, servername: "localhost", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      let t = "";
      res.on("data", (d) => (t += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(t) as { token: string } }));
    });
    req.on("error", reject);
    req.end(body);
  });
  assert.equal(login.status, 200);
  assert.ok(login.json.token);
  const unknown = await get(rig, `/s/${"a".repeat(26)}/`, ca);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body, "");
});

test("connection number limit+1 is dropped", async () => {
  rig = await mkRig({ limits: { connections: 3 } });
  await rig.open();
  const port = rig.server.publicPort!;
  const held: net.Socket[] = [];
  for (let i = 0; i < 3; i++) {
    const s = net.connect(port, "127.0.0.1");
    await new Promise<void>((r) => s.once("connect", () => r()));
    held.push(s);
  }
  const extra = net.connect(port, "127.0.0.1");
  extra.on("error", () => undefined);
  const dropped = await new Promise<boolean>((resolve) => {
    extra.once("close", () => resolve(true));
    setTimeout(() => resolve(false), 3000);
  });
  assert.equal(dropped, true);
  for (const s of held) s.destroy();
});

test("a request whose body is slower than the limit gets 429 request-too-slow; a head that never ends is dropped", async () => {
  rig = await mkRig({ limits: { requestMs: 300 } });
  const o = await rig.open();
  const ca = readShareCert(rig.stateDir)!.certPem;
  const port = rig.server.publicPort!;
  const slow = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path: `/s/${o.shareId}/api/login`, method: "POST", ca, servername: "localhost", headers: { "content-type": "application/json", "content-length": "100" } }, (res) => {
      let t = "";
      res.on("data", (d) => (t += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: t }));
    });
    req.on("error", reject);
    req.write("{");
  });
  assert.equal(slow.status, 429);
  assert.deepEqual(JSON.parse(slow.body), { reason: "request-too-slow" });
  const head = await new Promise<string>((resolve) => {
    const s = tls.connect({ host: "127.0.0.1", port, ca, servername: "localhost" }, () => s.write("GET /s/x HTTP/1.1\r\nHost: x\r\n"));
    let got = "";
    s.on("data", (d) => (got += d));
    s.on("error", () => resolve(got));
    s.on("close", () => resolve(got));
    setTimeout(() => {
      s.destroy();
      resolve("TIMEOUT");
    }, 5000);
  });
  assert.notEqual(head, "TIMEOUT");
});

test("a body over 16 KiB is refused with 429 on the wire without being read to the end", async () => {
  rig = await mkRig();
  const o = await rig.open();
  const ca = readShareCert(rig.stateDir)!.certPem;
  const r = await new Promise<{ status: number; body: string }>((resolve) => {
    const req = https.request({ host: "127.0.0.1", port: rig!.server.publicPort!, path: `/s/${o.shareId}/api/login`, method: "POST", ca, servername: "localhost", headers: { "content-length": String(20 * 1024) } }, (res) => {
      let t = "";
      res.on("data", (d) => (t += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: t }));
    });
    req.on("error", () => resolve({ status: 0, body: "" }));
    req.end(Buffer.alloc(20 * 1024, 0x20));
  });
  assert.equal(r.status, 429);
  assert.deepEqual(JSON.parse(r.body), { reason: "body-too-large" });
});

test("spawnShareServe starts `foreman share serve`: server.json with build and pid, health answers, SIGTERM ends it", async () => {
  const tmp = mkTestTmp("pf-sharespawn-");
  const agentDir = path.join(tmp, "agent");
  const pkgRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  let pid = 0;
  try {
    spawnShareServe(pkgRoot, agentDir, { ...process.env, PI_CODING_AGENT_DIR: agentDir });
    const stateDir = shareStateDir(agentDir);
    let rec = readShareServer(stateDir);
    for (let i = 0; i < 100 && !rec; i++) {
      await new Promise((r) => setTimeout(r, 100));
      rec = readShareServer(stateDir);
    }
    assert.ok(rec, "server.json was written");
    pid = rec.pid;
    assert.notEqual(pid, process.pid);
    assert.match(rec.build ?? "", /^[0-9a-f]{16}$/);
    assert.equal((await httpShareHealth(rec))?.pid, pid);
    const st = await shareControl(rec, "status", { sessionId: "none" });
    assert.deepEqual(st?.json, { ok: true, share: null });
    assert.equal(fs.existsSync(path.join(stateDir, "server.log")), true);
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 50 && (await httpShareHealth(rec)); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(await httpShareHealth(rec), null);
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    rmTestTmp(tmp);
  }
});

beforeEach(() => {
  rig = undefined;
});

test("a raw TCP connect that never sends a TLS hello is closed within the request limit", async () => {
  rig = await mkRig({ limits: { requestMs: 300 } });
  await rig.open();
  const port = rig.server.publicPort!;
  const t0 = Date.now();
  const closed = await new Promise<boolean>((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.on("error", () => undefined);
    s.on("close", () => resolve(true));
    setTimeout(() => {
      s.destroy();
      resolve(false);
    }, 3000);
  });
  assert.equal(closed, true);
  assert.ok(Date.now() - t0 < 2500);
});
