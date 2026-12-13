// Revision round of foreman_session_restart: resume scope, full-address re-check, lock takeover race.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { UUID_A, lockFile, rig } from "./_sessionops-rig.ts";
import { trackedTmp } from "./_tmpbase.ts";

const shell = { id: UUID_A, pid: 101, term: "t1", rootPid: 50, label: "alpha" };

test("a session with a parent starts again only the sessions it opened; resume of another entry is skipped", async (t) => {
  const r = rig(t, [shell]);
  const q = await r.call({ sessions: ["alpha"], mode: "quit" });
  assert.match(q.text, /quit; start it again/);
  r.dialogs.length = 0;
  r.d.hasParent = true;
  const n = r.keys.length;
  const res = await r.call({ all: true, mode: "resume" });
  assert.notEqual(res.decision, "done");
  assert.match(res.text, /this session did not open it/);
  assert.equal(r.keys.length, n, "no key typed");
  const res2 = await r.call({ sessions: ["alpha"], mode: "resume" });
  assert.match(res2.text, /this session did not open it/);
  assert.equal(r.keys.length, n);
});

test("a session without a parent resumes any entry of the quit list", async (t) => {
  const r = rig(t, [shell]);
  await r.call({ sessions: ["alpha"], mode: "quit" });
  r.dialogs.length = 0;
  const res = await r.call({ all: true, mode: "resume" });
  assert.equal(res.decision, "done");
});

test("remote: hc get answering with the full <machine>/<id> address passes the re-check after Yes", async (t) => {
  const base = rig(t, [shell]);
  const f = base.facts();
  const r = rig(t, [shell], { facts: async (m) => (m ? { ok: true, facts: f } : { ok: true, facts: { ...f, sessions: [], registry: [] } }) });
  const orig = r.d.hc;
  r.d.hc = async (args, ...rest) => {
    const out = await orig(args, ...rest);
    if (args[0] === "get" && out.code === 0) {
      const o = JSON.parse(out.stdout.toString("utf8"));
      o.address = args[1];
      return { ...out, stdout: Buffer.from(JSON.stringify(o)) };
    }
    return out;
  };
  await r.call({ sessions: ["alpha@box"] });
  assert.equal(r.keys[0], "box/t1 ctrl+d");
});

test("stale lock, two concurrent takers: exactly one gets the lock", async () => {
  const dir = trackedTmp("lock-");
  const lf = lockFile(dir);
  fs.mkdirSync(path.dirname(lf), { recursive: true });
  fs.writeFileSync(lf, JSON.stringify({ pid: 2_000_000_000, started: 0, refreshed: 0 }));
  const child = path.join(path.dirname(fileURLToPath(import.meta.url)), "_sessionops-lock-child.ts");
  const run = () => {
    const p = spawn(process.execPath, [child, dir], { stdio: ["pipe", "pipe", "inherit"] });
    const got = new Promise<string>((res) => p.stdout.once("data", (b: Buffer) => res(b.toString().trim())));
    return { p, got };
  };
  const a = run();
  const b = run();
  const results = await Promise.all([a.got, b.got]);
  a.p.stdin.end();
  b.p.stdin.end();
  assert.deepEqual(results.sort(), ["false", "true"]);
});
