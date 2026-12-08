// `foreman share cert` round 2: the host comes from pages.share.host, and `cert renew` is refused while a share is open (plan-sharing ledger item 6).
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { countOpenShares, main } from "../share-cli.ts";
import type { CliDeps } from "../share-cli.ts";
import { readShareCert, shareStateDir } from "../sharecert.ts";
import { ShareStore, newPin, newShareId } from "../sharestore.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

let tmp: string;
beforeEach(() => (tmp = mkTestTmp("pf-sharecli2-")));
afterEach(() => rmTestTmp(tmp));

const run = async (argv: string[], over: Partial<CliDeps>): Promise<{ code: number; out: string; err: string }> => {
  let out = "";
  let err = "";
  const code = await main(argv, (s) => (out += s), (s) => (err += s), () => ({ agentDir: tmp, host: "", now: Date.now, ...over }));
  return { code, out, err };
};

const addShare = (now: number, expiresAt: number, close = false): string => {
  const store = new ShareStore(shareStateDir(tmp), () => now);
  const rec = { v: 1 as const, shareId: newShareId(), sessionId: "s", planFile: "/p/pages/plan.html", pagesIndex: "/p/pages/pages.json", title: "t", pin: newPin(), pinFails: 0, createdAt: now, expiresAt, commentsOpen: true, master: "M", host: "localhost", port: 1 };
  const s = store.create(rec);
  if (close) store.append(s, "closed", { reason: "closed" });
  return rec.shareId;
};

test("cert uses the host the config names (loadHost) when no host is given", async () => {
  const r = await run(["cert"], { loadHost: async () => "plan-box.example" });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /names: plan-box\.example, localhost/);
  assert.ok(readShareCert(shareStateDir(tmp))!.names.includes("plan-box.example"));
});

test("cert renew uses the configured host too; an unset key keeps the machine's names", async () => {
  const a = await run(["cert", "renew"], { loadHost: async () => "other.example", openShares: async () => 0 });
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /names: other\.example, localhost/);
  const b = await run(["cert", "renew"], { loadHost: async () => "", openShares: async () => 0 });
  assert.equal(b.code, 0, b.err);
  assert.doesNotMatch(b.out, /other\.example/);
});

test("cert: a host that is not a plain DNS name or IP is refused, nothing is written; a failed config read is an error", async () => {
  const a = await run(["cert"], { loadHost: async () => "a/b" });
  assert.equal(a.code, 1);
  assert.match(a.err, /not a plain DNS name/);
  assert.equal(readShareCert(shareStateDir(tmp)), null);
  const b = await run(["cert"], { loadHost: async () => { throw new Error("cannot read pages.share.host: no Python"); } });
  assert.equal(b.code, 1);
  assert.match(b.err, /cannot read pages\.share\.host/);
});

test("cert renew is refused while a share is open, and says to close the shares first", async () => {
  const first = await run(["cert"], { host: "plan-box.example" });
  const before = readShareCert(shareStateDir(tmp))!.fingerprint256;
  assert.ok(first.out.includes(before));
  const r = await run(["cert", "renew"], { host: "plan-box.example", openShares: async () => 1 });
  assert.equal(r.code, 1);
  assert.match(r.err, /Close the shares first/);
  assert.equal(r.out, "");
  assert.equal(readShareCert(shareStateDir(tmp))!.fingerprint256, before, "the certificate is unchanged");
  // plain `cert` is not affected
  assert.equal((await run(["cert"], { host: "plan-box.example", openShares: async () => 1 })).code, 0);
});

test("countOpenShares counts unclosed, unexpired records only", () => {
  const now = Date.now();
  assert.equal(countOpenShares(tmp, () => now), 0);
  addShare(now, now + 3_600_000);
  addShare(now, now + 3_600_000, true);
  addShare(now, now - 1);
  assert.equal(countOpenShares(tmp, () => now), 1);
});

test("the real cert renew reads open records from the agent dir", async () => {
  const now = Date.now();
  addShare(now, now + 3_600_000);
  const r = await run(["cert", "renew"], { host: "plan-box.example", openShares: async () => countOpenShares(tmp) });
  assert.equal(r.code, 1);
  assert.match(r.err, /1 share is open|a share is open/);
});
