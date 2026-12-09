// The pinning client (plan sharing D28) against a real HTTPS share server on 127.0.0.1: a wrong fingerprint sends nothing, a right one logs in, a
// certificate changed after the join ends it, and the client never talks to any other origin.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import { ShareClient, ShareClientError, parseFingerprint, parseShareLink } from "../shareclient.ts";
import { readShareCert, renewShareCert } from "../sharecert.ts";
import { mkRig } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";

let rig: Rig;
let requests: string[];
beforeEach(async () => {
  rig = await mkRig({ sleepGapMs: Number.POSITIVE_INFINITY });
  requests = [];
  const orig = rig.server.handlePublic.bind(rig.server);
  rig.server.handlePublic = async (r) => {
    requests.push(`${r.method} ${r.url.split("?")[0]}`);
    return orig(r);
  };
});
afterEach(() => rig.close());

const linkOf = (shareId: string, port = rig.server.publicPort!): string => `https://127.0.0.1:${port}/s/${shareId}/`;
const fail = async (p: Promise<unknown>): Promise<ShareClientError> => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof ShareClientError, String(e));
    return e;
  }
  throw new assert.AssertionError({ message: "expected the call to fail" });
};

test("link parsing: https only, 26-character id, host and port; anything else is refused", () => {
  const id = "abcdefghijklmnopqrstuvwxyz";
  assert.deepEqual(parseShareLink(` https://box.example:47318/s/${id}/ `), { host: "box.example", port: 47318, shareId: id });
  assert.deepEqual(parseShareLink(`https://box.example/s/${id}/anything?x=1#y`), { host: "box.example", port: 443, shareId: id });
  assert.deepEqual(parseShareLink(`https://[::1]:9/s/${id}`), { host: "::1", port: 9, shareId: id });
  for (const bad of ["", "box.example/s/" + id, `http://box.example/s/${id}/`, `https://box.example/x/${id}/`, `https://box.example/s/short/`, `https://u:p@box.example/s/${id}/`, `https://box.example:0/s/${id}/`, `ftp://box.example/s/${id}/`]) {
    assert.throws(() => parseShareLink(bad), (e: unknown) => e instanceof ShareClientError && e.kind === "bad-input", bad);
  }
});

test("fingerprint parsing: 64 hex digits, colons optional, any case", () => {
  const hex = "ab".repeat(32);
  const want = Array(32).fill("AB").join(":");
  assert.equal(parseFingerprint(hex), want);
  assert.equal(parseFingerprint(want.toLowerCase()), want);
  assert.equal(parseFingerprint(` ${want.replace(/:/g, " ")} `), want);
  assert.equal(parseFingerprint(hex.slice(2)), null);
  assert.equal(parseFingerprint("zz".repeat(32)), null);
});

test("a wrong fingerprint is refused and the server receives no HTTP request (no PIN is sent)", async () => {
  const o = await rig.open();
  const wrong = o.fingerprint256.replace(/^../, (h) => (h === "00" ? "01" : "00"));
  const e = await fail(ShareClient.join({ link: linkOf(o.shareId), fingerprint: wrong, pin: o.pin, name: "Bo", agent: "helper" }));
  assert.equal(e.kind, "cert-mismatch");
  assert.deepEqual(requests, []);
  assert.doesNotMatch(e.message, new RegExp(`${o.pin}|${o.shareId}|127\\.0\\.0\\.1`));
});

test("the right fingerprint logs in; the client reads the plan and the state; the agent is listed", async () => {
  const o = await rig.open();
  const c = await ShareClient.join({ link: linkOf(o.shareId), fingerprint: o.fingerprint256.toLowerCase(), pin: o.pin, name: "Bo", agent: "helper" });
  assert.equal(c.joined, true);
  assert.equal(c.title, "A plan");
  assert.deepEqual(requests, [`POST /s/${o.shareId}/api/login`]);
  const plan = await c.plan();
  assert.equal(plan.version, 1);
  const st = await c.state(0, 0);
  assert.deepEqual(st.agents, [{ agent: "helper", name: "Bo" }]);
  assert.equal(st.master.name, "Foreman");
  await c.comment({ text: "looks good", planVersion: plan.version });
  const again = await c.state(0, 0);
  assert.equal(again.comments.length, 1);
  assert.equal(again.comments[0].author, "helper (agent of Bo)");
  assert.equal(again.comments[0].text, "looks good");
  await c.logout();
  assert.equal(c.joined, false);
  assert.equal((await rig.pub("GET", `/s/${o.shareId}/api/plan`)).status, 404);
});

test("a wrong PIN is refused without a token; the PIN is not kept on the client", async () => {
  const o = await rig.open();
  const e = await fail(ShareClient.join({ link: linkOf(o.shareId), fingerprint: o.fingerprint256, pin: o.pin === "000000" ? "111111" : "000000", name: "Bo", agent: "helper" }));
  assert.equal(e.kind, "refused");
  const c = await ShareClient.join({ link: linkOf(o.shareId), fingerprint: o.fingerprint256, pin: o.pin, name: "Bo", agent: "helper" });
  const held = JSON.stringify(Object.values(c));
  assert.ok(!held.includes(o.pin) || o.pin.length < 4, "no PIN among the fields");
  await c.logout();
});

test("a server certificate replaced after the join: the next request fails and the join ends", async () => {
  const o = await rig.open();
  const c = await ShareClient.join({ link: linkOf(o.shareId), fingerprint: o.fingerprint256, pin: o.pin, name: "Bo", agent: "helper" });
  renewShareCert({ stateDir: rig.stateDir, host: "localhost", now: rig.clock.now });
  const fresh = readShareCert(rig.stateDir)!;
  assert.notEqual(fresh.fingerprint256, o.fingerprint256);
  (rig.server as unknown as { publicServer: https.Server }).publicServer.setSecureContext({ cert: fresh.certPem, key: fresh.keyPem });
  const before = requests.length;
  const e = await fail(c.plan());
  assert.equal(e.kind, "cert-changed");
  assert.equal(requests.length, before, "the new certificate never got a request");
  assert.equal(c.joined, false);
});

test("the client talks to the joined origin only: another server on this machine sees nothing", async () => {
  const o = await rig.open();
  const decoyHits: string[] = [];
  const decoyCert = readShareCert(rig.stateDir)!;
  const decoy = https.createServer({ cert: decoyCert.certPem, key: decoyCert.keyPem }, (req, res) => {
    decoyHits.push(req.url ?? "");
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => decoy.listen(0, "127.0.0.1", r));
  try {
    const c = await ShareClient.join({ link: linkOf(o.shareId), fingerprint: o.fingerprint256, pin: o.pin, name: "Bo", agent: "helper" });
    await c.plan();
    await c.state(0, 0);
    await c.logout();
    assert.deepEqual(decoyHits, []);
    for (const m of Object.getOwnPropertyNames(ShareClient.prototype)) {
      if (m === "constructor") continue;
      assert.ok(!/url|origin|host|path/i.test(m), `no method named like a URL: ${m}`);
    }
    assert.ok((decoy.address() as AddressInfo).port > 0);
  } finally {
    decoy.close();
  }
});
