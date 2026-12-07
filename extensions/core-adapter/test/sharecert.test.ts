// The share certificate (sharecert.ts, plan-sharing D5, D6): parses, SAN, flags, validity, TLS handshake, files, expiry, IP host.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { sanNamesFor, certCoversHost, certFile, ensureShareCert, keyFile, readShareCert, renewShareCert, shareStateDir } from "../sharecert.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

let tmp: string;
let stateDir: string;
beforeEach(() => {
  tmp = mkTestTmp("pf-sharecert-");
  stateDir = shareStateDir(tmp);
});
afterEach(() => rmTestTmp(tmp));

const DAY = 86_400_000;

test("state dir is <agent>/pi-foreman/state/share", () => {
  assert.equal(stateDir, path.join(tmp, "pi-foreman", "state", "share"));
});

test("the certificate parses, is not a CA, names the host and the local names, valid -1 h .. +730 days", () => {
  const now = Date.now();
  const c = ensureShareCert({ stateDir, host: "plan-box.example", now: () => now });
  assert.equal(c.created, true);
  const x = new X509Certificate(c.certPem);
  assert.equal(x.ca, false);
  assert.equal(x.subject, x.issuer);
  assert.match(x.subject, /^CN=pi-foreman share /);
  assert.deepEqual(c.names, ["plan-box.example", "localhost", "127.0.0.1", "::1"]);
  assert.match(x.subjectAltName ?? "", /DNS:plan-box\.example/);
  assert.match(x.subjectAltName ?? "", /DNS:localhost/);
  assert.match(x.subjectAltName ?? "", /IP Address:127\.0\.0\.1/);
  assert.match(x.subjectAltName ?? "", /IP Address:0:0:0:0:0:0:0:1/);
  assert.deepEqual(x.keyUsage, ["1.3.6.1.5.5.7.3.1"]);
  assert.equal(x.publicKey.asymmetricKeyType, "ec");
  assert.equal(x.publicKey.asymmetricKeyDetails?.namedCurve, "prime256v1");
  assert.ok(x.verify(x.publicKey), "self-signature verifies");
  assert.equal(Math.abs(x.validFromDate.getTime() - (now - 3_600_000)) < 1500, true);
  assert.equal(Math.abs(x.validToDate.getTime() - (now + 730 * DAY)) < 1500, true);
  assert.equal(c.notAfter, x.validToDate.getTime());
  assert.equal(c.fingerprint256, x.fingerprint256);
  const lead = parseInt(x.serialNumber.slice(0, 2), 16);
  assert.ok(x.serialNumber.length === 32 && lead >= 1 && lead <= 0x7f, "16-byte positive serial");
});

test("an IP host gives an IP entry, an IPv6 host too", () => {
  const c = ensureShareCert({ stateDir, host: "192.168.1.20" });
  const x = new X509Certificate(c.certPem);
  assert.match(x.subjectAltName ?? "", /IP Address:192\.168\.1\.20/);
  assert.doesNotMatch(x.subjectAltName ?? "", /DNS:192/);
  assert.ok(certCoversHost(c.certPem, "192.168.1.20"));
  const c6 = renewShareCert({ stateDir, host: "[fd00::1:2]" });
  assert.match(new X509Certificate(c6.certPem).subjectAltName ?? "", /IP Address:FD00:0:0:0:0:0:1:2/i);
  assert.ok(certCoversHost(c6.certPem, "fd00::1:2"));
});

test("a TLS handshake with ca:[cert] succeeds for localhost and 127.0.0.1", async () => {
  const c = ensureShareCert({ stateDir });
  const server = tls.createServer({ cert: c.certPem, key: c.keyPem }, (s) => s.end("hi"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  try {
    for (const host of ["localhost", "127.0.0.1"]) {
      const got = await new Promise<string>((resolve, reject) => {
        const s = tls.connect({ host, port, ca: [c.certPem], ...(host === "localhost" ? { servername: host } : {}) }, () => {
          let d = "";
          s.on("data", (b) => (d += b));
          s.on("end", () => resolve(d));
        });
        s.on("error", reject);
      });
      assert.equal(got, "hi");
    }
    await assert.rejects(new Promise((resolve, reject) => {
      const s = tls.connect({ host: "127.0.0.1", port, ca: [c.certPem], servername: "other.example" }, () => resolve(0));
      s.on("error", reject);
    }));
  } finally {
    server.close();
  }
});

test("files are 0600 and folders 0700", { skip: posixOnly }, () => {
  ensureShareCert({ stateDir });
  assert.equal(fs.statSync(keyFile(stateDir)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(certFile(stateDir)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.dirname(keyFile(stateDir))).mode & 0o777, 0o700);
});

test("a valid certificate is kept, an expired one is recreated, renew always writes a new one", () => {
  const t0 = Date.now();
  const a = ensureShareCert({ stateDir, now: () => t0 });
  const b = ensureShareCert({ stateDir, now: () => t0 + 700 * DAY });
  assert.equal(b.created, false);
  assert.equal(b.fingerprint256, a.fingerprint256);
  const c = ensureShareCert({ stateDir, now: () => t0 + 731 * DAY });
  assert.equal(c.created, true);
  assert.notEqual(c.fingerprint256, a.fingerprint256);
  const d = renewShareCert({ stateDir, now: () => t0 + 731 * DAY });
  assert.notEqual(d.fingerprint256, c.fingerprint256);
  assert.equal(readShareCert(stateDir)?.fingerprint256, d.fingerprint256);
  fs.unlinkSync(keyFile(stateDir));
  assert.equal(readShareCert(stateDir), null);
  assert.equal(ensureShareCert({ stateDir, now: () => t0 + 731 * DAY }).created, true);
});

test("certCoversHost: names in the SAN yes, others no, garbage no", () => {
  const c = ensureShareCert({ stateDir, host: "Plan-Box.example" });
  for (const h of ["plan-box.example", "PLAN-BOX.example", "localhost", "127.0.0.1", "::1", "[::1]"]) assert.equal(certCoversHost(c.certPem, h), true, h);
  for (const h of ["other.example", "10.0.0.1", "box.plan-box.example", ""]) assert.equal(certCoversHost(c.certPem, h), false, h);
  assert.equal(certCoversHost("not a cert", "localhost"), false);
});

test("a non-ASCII host name is written to the DNS SAN as punycode; a name with no ASCII form is refused", () => {
  const c = ensureShareCert({ stateDir, host: "Plän-Box.example", now: () => Date.now() });
  assert.ok(c.names.includes("xn--pln-box-d2a.example") || c.names.some((n) => n.startsWith("xn--")));
  assert.ok(!c.names.some((n) => /[^\x00-\x7f]/.test(n)));
  assert.ok(new X509Certificate(c.certPem).subjectAltName!.includes("DNS:xn--"));
  assert.ok(certCoversHost(c.certPem, "plän-box.example"));
  assert.throws(() => sanNamesFor("bad host"), /not a valid DNS name/);
});
