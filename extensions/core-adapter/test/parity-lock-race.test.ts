// acquireLock under racing starters (real processes, one common start time) on a stale lock: at most one owner after the heartbeat; two starters may briefly
// both return ok (plan: the heartbeat owner check ends the loser). Never a throw (a takeover that moves the fresh directory before the owner file is written
// means "not acquired"), and after one retry round (the ownerless directory aged past 5 minutes) one owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { acquireLock } from "../paritylock.ts";

const LOCK = pathToFileURL(path.resolve(import.meta.dirname, "../paritylock.ts")).href;
const STARTER = `
import { acquireLock } from ${JSON.stringify(LOCK)};
const [dir, at] = process.argv.slice(1);
const wait = Number(at) - Date.now() - 2;
if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
while (Date.now() < Number(at)) {}
let got;
try { got = acquireLock(dir); } catch (e) { console.log(JSON.stringify({ threw: String(e.code ?? e.message) })); process.exit(0); }
if (!got.ok) { console.log(JSON.stringify({ ok: false })); process.exit(0); }
await new Promise((r) => setTimeout(r, 300));
console.log(JSON.stringify({ ok: true, still: got.lock.heartbeat() }));
`;
type Res = { threw?: string; ok?: boolean; still?: boolean };
const N = 8;

function one(dir: string, at: number): Promise<Res> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", STARTER, dir, String(at)], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (b) => (out += b));
    c.on("close", () => {
      try {
        resolve(JSON.parse(out.trim().split("\n").pop()!) as Res);
      } catch {
        resolve({ threw: `no output: ${out}` });
      }
    });
  });
}
const round = (dir: string): Promise<Res[]> => {
  const at = Date.now() + 800;
  return Promise.all(Array.from({ length: N }, () => one(dir, at)));
};
const owners = (rs: Res[]): number => rs.filter((r) => r.ok && r.still).length;

test("racing starters on a stale lock: at most one owner after the heartbeat (two starters may briefly both return ok), never a throw, one retry round leaves an owner", async () => {
  for (let i = 0; i < 6; i++) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pf-lockrace-"));
    try {
      const shadow = path.join(base, "shadow");
      const lock = path.join(shadow, "worker.lock");
      fs.mkdirSync(lock, { recursive: true });
      fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: 2 ** 22 - 3, start: 1, token: "dead" }));
      const old = new Date(Date.now() - 20 * 60_000);
      fs.utimesSync(path.join(lock, "owner.json"), old, old);
      fs.utimesSync(lock, old, old);
      const rs = await round(shadow);
      assert.deepEqual(rs.filter((r) => r.threw), [], `round ${i}: a starter threw`);
      assert.ok(owners(rs) <= 1, `round ${i}: ${owners(rs)} owners`);
      if (owners(rs) === 0) {
        for (const f of [lock, path.join(lock, "owner.json")]) if (fs.existsSync(f)) fs.utimesSync(f, old, old);
        const retry = await round(shadow);
        assert.deepEqual(retry.filter((r) => r.threw), [], `retry ${i}: a starter threw`);
        assert.equal(owners(retry), 1, `retry ${i}: no owner after the retry round`);
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
});

test("owner re-read: a folder moved aside and back around the re-read is still ours; a folder that stays away is a race", () => {
  const mk = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "pf-lockre-"));
  const a = mk();
  try {
    const sh = path.join(a, "shadow");
    const lock = path.join(sh, "worker.lock");
    const aside = `${lock}.aside`;
    let slept = 0;
    const got = acquireLock(sh, {
      afterWrite: () => fs.renameSync(lock, aside),
      sleep: () => {
        if (++slept === 2) fs.renameSync(aside, lock);
      },
    });
    assert.equal(got.ok, true, "back after two waits: ours");
    assert.equal(slept, 2);
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
  }
  const b = mk();
  try {
    const sh = path.join(b, "shadow");
    const lock = path.join(sh, "worker.lock");
    let slept = 0;
    const got = acquireLock(sh, { afterWrite: () => fs.renameSync(lock, `${lock}.aside`), sleep: () => { slept++; } });
    assert.deepEqual(got, { ok: false, reason: "race" });
    assert.equal(slept, 9, "bounded retries");
  } finally {
    fs.rmSync(b, { recursive: true, force: true });
  }
});
