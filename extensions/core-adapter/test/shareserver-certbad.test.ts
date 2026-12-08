// A cert/key pair on disk that does not match (a bad `foreman share cert renew`, a half-written file) must not make the open throw:
// the old context stays and the open answers 500 `cert`.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { certFile, keyFile, readShareCert, renewShareCert } from "../sharecert.ts";
import { mkRig } from "./_shareharness.ts";
import type { Rig } from "./_shareharness.ts";

let rig: Rig | undefined;
afterEach(() => {
  rig?.close();
  rig = undefined;
});

test("a mismatched cert/key pair on disk keeps the old certificate and the open answers 500 cert", async () => {
  rig = await mkRig();
  const a = await rig.open({ port: 0, host: "localhost" });
  assert.equal((await rig.ctl("close", { shareId: a.shareId })).status, 200);
  renewShareCert({ stateDir: rig.stateDir, host: "localhost", now: rig.clock.now });
  const certB = fs.readFileSync(certFile(rig.stateDir), "utf8");
  renewShareCert({ stateDir: rig.stateDir, host: "localhost", now: rig.clock.now });
  fs.writeFileSync(certFile(rig.stateDir), certB); // the certificate of one pair with the key of another
  assert.ok(readShareCert(rig.stateDir));
  const bad = await rig.ctl("open", { sessionId: "s1", planFile: rig.planFile, pagesIndex: rig.pagesIndex, title: "t", hours: 1, master: "m", host: "localhost", port: 0 });
  assert.equal(bad.status, 500);
  assert.equal(bad.json.error, "cert");
  // a good pair again: the next open works
  renewShareCert({ stateDir: rig.stateDir, host: "localhost", now: rig.clock.now });
  const ok = await rig.open({ port: 0, host: "localhost" });
  assert.match(ok.shareId, /^[a-z2-7]{26}$/);
  assert.ok(fs.existsSync(keyFile(rig.stateDir)));
});
