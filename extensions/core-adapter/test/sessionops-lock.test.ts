// The restart lock: one file made by an exclusive create; release only of an own file; two processes against no lock or a fresh lock.
// The stale-lock race (two callers that both see an old lock within milliseconds) is an accepted limit and is not tested.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { UUID_A, lockFile, rig } from "./_sessionops-rig.ts";
import { trackedTmp } from "./_tmpbase.ts";

const child = path.join(path.dirname(fileURLToPath(import.meta.url)), "_sessionops-lock-child.ts");
const run = (dir: string) => {
  const p = spawn(process.execPath, [child, dir], { stdio: ["pipe", "pipe", "inherit"] });
  const got = new Promise<string>((res) => p.stdout.once("data", (b: Buffer) => res(b.toString().trim())));
  return { p, got };
};

test("two processes, no lock: exactly one gets it", async () => {
  const dir = trackedTmp("lock-");
  const a = run(dir);
  const b = run(dir);
  const results = await Promise.all([a.got, b.got]);
  a.p.stdin.end();
  b.p.stdin.end();
  assert.deepEqual(results.sort(), ["false", "true"]);
});

test("two processes, a fresh lock of a live holder: neither gets it, the file stays", async () => {
  const dir = trackedTmp("lock-");
  const lf = lockFile(dir);
  fs.mkdirSync(path.dirname(lf), { recursive: true });
  const doc = { pid: process.pid, startedAt: Date.now(), refreshedAt: Date.now() };
  fs.writeFileSync(lf, JSON.stringify(doc));
  const a = run(dir);
  const b = run(dir);
  const results = await Promise.all([a.got, b.got]);
  a.p.stdin.end();
  b.p.stdin.end();
  assert.deepEqual(results, ["false", "false"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(lf, "utf8")), doc);
});

test("release removes the lock only while the file is still the caller's own", async (t) => {
  const r = rig(t, [{ id: UUID_A, pid: 101, term: "t1", rootPid: 50, label: "alpha" }]);
  const foreign = { pid: 4242, startedAt: 1, refreshedAt: 2 };
  r.st.get(UUID_A)!.afterQuit = () => {
    fs.writeFileSync(lockFile(r.agentDir), JSON.stringify(foreign)); // another caller replaced it during the call
  };
  await r.call({ sessions: ["alpha"] });
  assert.deepEqual(JSON.parse(fs.readFileSync(lockFile(r.agentDir), "utf8")), foreign);
});
