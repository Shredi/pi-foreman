// `foreman share` (share-cli.ts): usage, `cert` creates and shows, `cert renew` replaces.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { main } from "../share-cli.ts";
import type { CliDeps } from "../share-cli.ts";
import { certFile, readShareCert, shareStateDir } from "../sharecert.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

let tmp: string;
beforeEach(() => (tmp = mkTestTmp("pf-sharecli-")));
afterEach(() => rmTestTmp(tmp));
const deps = (): CliDeps => ({ agentDir: tmp, host: "plan-box.example", now: Date.now });
const run = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => {
  let out = "";
  let err = "";
  const code = await main(argv, (s) => (out += s), (s) => (err += s), deps);
  return { code, out, err };
};

test("no, unknown or malformed subcommand prints usage and exits 2", async () => {
  for (const argv of [[], ["bogus"], ["cert", "x"], ["cert", "renew", "x"], ["toString"]]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.match(r.err, /usage: foreman share cert/);
    assert.equal(r.out, "");
  }
});

test("cert creates when missing, then shows the same certificate; renew replaces it", async () => {
  const a = await run(["cert"]);
  assert.equal(a.code, 0);
  const first = readShareCert(shareStateDir(tmp))!;
  assert.ok(a.out.includes(certFile(shareStateDir(tmp))));
  assert.ok(a.out.includes(first.fingerprint256));
  assert.match(a.out, /expires: \d{4}-\d\d-\d\dT/);
  assert.match(a.out, /names: plan-box\.example, localhost, 127\.0\.0\.1, ::1/);
  const b = await run(["cert"]);
  assert.ok(b.out.includes(first.fingerprint256));
  assert.match(b.out, /^certificate:/);
  const c = await run(["cert", "renew"]);
  assert.equal(c.code, 0);
  const second = readShareCert(shareStateDir(tmp))!;
  assert.notEqual(second.fingerprint256, first.fingerprint256);
  assert.ok(c.out.includes(second.fingerprint256));
  assert.ok(fs.existsSync(certFile(shareStateDir(tmp))));
});
