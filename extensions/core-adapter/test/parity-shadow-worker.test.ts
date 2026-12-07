// Step N4 (ts move), B2: lock, queue, worker loop, kill of a hung record, `replay`, start and flag off.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { needPython } from "./_parity.ts";
import { cleanup, mk, record, TOY_ECHO, TOY_SLEEP, world, writeScript } from "./_shadow-world.ts";
import { corpusDir, shadowDir, type RecordRef } from "../paritycorpus.ts";
import { acquireLock, currentToken, lockHeld, lockIsStale, LOCK_NAME } from "../paritylock.ts";
import { appendOutcome, loadState, runWorker, scanQueue, skipToNewest, spawnShadowOne } from "../paritywork.ts";
import type { OutcomeLine } from "../parityreplay.ts";
import { main as cli } from "../parity-cli.ts";
import { startParityShadow, startShadowWorker } from "../paritystart.ts";
import { PORTS } from "../parity-ports.ts";

after(cleanup);

const NOW = new Date(2026, 11, 7, 12);
const OLD = (ms: number): Date => new Date(Date.now() - ms);

function lockDirOf(shadow: string): string {
  return path.join(shadow, LOCK_NAME);
}
function plantLock(shadow: string, owner: { pid: number; start: number; token: string } | null, ageMs: number): string {
  const dir = lockDirOf(shadow);
  fs.mkdirSync(dir, { recursive: true });
  if (owner) fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(owner));
  const t = OLD(ageMs);
  if (owner) fs.utimesSync(path.join(dir, "owner.json"), t, t);
  fs.utimesSync(dir, t, t);
  return dir;
}
const DEAD = 0x7ffffff0; // no such pid

describe("lock", () => {
  test("a second worker exits at once: the lock is held by a live pid", () => {
    const sh = mk("pl-");
    const a = acquireLock(sh);
    assert.equal(a.ok, true);
    const b = acquireLock(sh);
    assert.deepEqual(b, { ok: false, reason: "held" });
    assert.equal(lockHeld(sh), true);
    if (a.ok) a.lock.release();
    assert.equal(fs.existsSync(lockDirOf(sh)), false);
  });
  test("a live pid with an old heartbeat is never taken over", () => {
    const sh = mk("pl-");
    plantLock(sh, { pid: process.pid, start: Date.now() - 1000, token: "old" }, 3_600_000);
    assert.equal(lockIsStale(lockDirOf(sh)), false);
    assert.deepEqual(acquireLock(sh), { ok: false, reason: "held" });
    assert.equal(currentToken(sh), "old");
  });
  test("a dead pid with a heartbeat older than 5 minutes is taken over; a fresh heartbeat is not", () => {
    const sh = mk("pl-");
    plantLock(sh, { pid: DEAD, start: Date.now() - 10_000_000, token: "gone" }, 60_000);
    assert.deepEqual(acquireLock(sh, { alive: () => false }), { ok: false, reason: "held" }, "heartbeat only a minute old");
    plantLock(sh, { pid: DEAD, start: Date.now() - 10_000_000, token: "gone" }, 6 * 60_000);
    const got = acquireLock(sh, { alive: () => false });
    assert.equal(got.ok, true);
    assert.notEqual(currentToken(sh), "gone");
  });
  test("boot time: a live pid that started before the last boot is stale", () => {
    const sh = mk("pl-");
    plantLock(sh, { pid: process.pid, start: 1_000, token: "prebook" }, 6 * 60_000);
    const got = acquireLock(sh, { bootMs: () => Date.now() - 1000 });
    assert.equal(got.ok, true);
  });
  test("a lock directory without owner.json is fresh while young and taken over after 5 minutes", () => {
    const sh = mk("pl-");
    plantLock(sh, null, 60_000);
    assert.deepEqual(acquireLock(sh), { ok: false, reason: "held" });
    fs.rmSync(lockDirOf(sh), { recursive: true });
    plantLock(sh, null, 6 * 60_000);
    assert.equal(acquireLock(sh).ok, true);
  });
  test("two concurrent takeovers of one stale lock give exactly one worker (rename-back path)", () => {
    const sh = mk("pl-");
    plantLock(sh, { pid: DEAD, start: 1, token: "gone" }, 10 * 60_000);
    let inner: ReturnType<typeof acquireLock> | undefined;
    const outer = acquireLock(sh, {
      alive: () => false,
      afterSnapshot: () => {
        // a second starter does its whole takeover in the gap between the first one's snapshot and its rename
        inner = acquireLock(sh, { alive: () => false });
      },
    });
    assert.equal(inner?.ok, true, "the inner starter wins");
    assert.deepEqual(outer, { ok: false, reason: "race" });
    assert.equal(currentToken(sh), inner?.ok ? inner.lock.token : "?", "its lock was renamed back");
    assert.deepEqual(fs.readdirSync(sh).filter((n) => n.includes("stale")), [], "no stale folder is left");
  });
  test("heartbeat touches owner.json; with a foreign token it returns false and leaves the directory", () => {
    const sh = mk("pl-");
    const got = acquireLock(sh);
    assert.ok(got.ok);
    if (!got.ok) return;
    const f = path.join(lockDirOf(sh), "owner.json");
    const old = OLD(120_000);
    fs.utimesSync(f, old, old);
    assert.equal(got.lock.heartbeat(), true);
    assert.ok(Date.now() - fs.statSync(f).mtimeMs < 5000);
    fs.writeFileSync(f, JSON.stringify({ pid: 1, start: 1, token: "other" }));
    assert.equal(got.lock.heartbeat(), false);
    got.lock.release(); // not ours any more: stays
    assert.equal(currentToken(sh), "other");
  });
});

function fakeLine(ref: RecordRef, outcome = "equal"): OutcomeLine {
  return { v: 1, at: new Date().toISOString(), id: ref.id, idNoHash: ref.id, module: ref.module, op: "other", recordDay: "2026-12-07", os: process.platform, scriptHash: "h", portHash: "none", pkgVersion: "0", outcome: outcome as never, faithful: true, ms: 1 };
}
const hex = (n: number): string => n.toString(16).padStart(64, "0");
function plantIndex(pdir: string, module: string, day: string, count: number): void {
  const dir = path.join(corpusDir(pdir), module, day);
  fs.mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  for (let i = 1; i <= count; i++) lines.push(JSON.stringify({ id: hex(i), count: 1, new: true }));
  fs.writeFileSync(path.join(dir, "index.jsonl"), `${lines.join("\n")}\n`);
}

describe("queue and worker loop", () => {
  test("501 waiting: only the newest remains, 500 are counted as skipped", async () => {
    const w = world();
    plantIndex(w.pdir, "m", "20261207", 501);
    const state = loadState(w.pdir);
    const { items, ends } = scanQueue(w.pdir, state);
    assert.equal(items.length, 501);
    const { kept, skipped } = skipToNewest(items, ends, state, 500);
    assert.equal(skipped, 500);
    assert.deepEqual(kept.map((k) => k.ref.id), [hex(501)]);
    assert.equal(state.skipped, 500);
    // through the loop: one record is run, one skip line says 500, the record is not run again
    const ran: string[] = [];
    const run = () =>
      runWorker({ agentDir: w.agent, now: () => NOW, idleMs: 30, pollMs: 5, lowPriority: false, runOne: async (ref) => (ran.push(ref.id), fakeLine(ref)) });
    assert.equal(await run(), 0);
    assert.deepEqual(ran, [hex(501)]);
    const skips = fs.readFileSync(path.join(shadowDir(w.pdir), "skips.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(skips.map((s) => [s.kind, s.count]), [["skip", 500]]);
    assert.equal(loadState(w.pdir).skipped, 500);
    assert.equal(await run(), 0);
    assert.deepEqual(ran, [hex(501)]);
  });
  test("records run in order, one outcome line each, the lock is released at the idle exit", async () => {
    const w = world();
    plantIndex(w.pdir, "m", "20261207", 3);
    const ran: string[] = [];
    let token = "";
    const code = await runWorker({
      agentDir: w.agent,
      now: () => NOW,
      idleMs: 30,
      pollMs: 5,
      lowPriority: false,
      onLock: (l) => (token = l.token),
      runOne: async (ref, tmp) => {
        assert.ok(fs.existsSync(tmp), "the record's folder exists while it runs");
        ran.push(ref.id);
        return fakeLine(ref);
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(ran, [hex(1), hex(2), hex(3)]);
    const lines = fs.readFileSync(path.join(shadowDir(w.pdir), "m.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    assert.ok(token);
    assert.equal(fs.existsSync(lockDirOf(shadowDir(w.pdir))), false, "released");
    assert.deepEqual(fs.readdirSync(path.join(shadowDir(w.pdir), "tmp", token)), [], "every record's folder is removed");
  });
  test("idle exit: no records for the idle time ends the worker", async () => {
    const w = world();
    const t0 = Date.now();
    assert.equal(await runWorker({ agentDir: w.agent, now: () => NOW, idleMs: 60, pollMs: 10, lowPriority: false }), 0);
    assert.ok(Date.now() - t0 < 5000);
  });
  test("the switch expired: no lock, no file, exit 0", async () => {
    const w = world();
    fs.writeFileSync(path.join(w.pdir, "record.on"), "until=2000-01-01\n");
    assert.equal(await runWorker({ agentDir: w.agent, now: () => NOW, lowPriority: false }), 0);
    assert.equal(fs.existsSync(shadowDir(w.pdir)), false);
  });
  test("the switch turned off while running ends the worker", async () => {
    const w = world();
    plantIndex(w.pdir, "m", "20261207", 2);
    let n = 0;
    const code = await runWorker({
      agentDir: w.agent,
      now: () => NOW,
      idleMs: 10_000,
      pollMs: 5,
      lowPriority: false,
      runOne: async (ref) => {
        n++;
        fs.rmSync(path.join(w.pdir, "record.on"));
        return fakeLine(ref);
      },
    });
    assert.equal(code, 0);
    assert.equal(n, 1, "the second record is not started");
  });
  test("an owner-check exit leaves the lock directory alone", async () => {
    const w = world();
    plantIndex(w.pdir, "m", "20261207", 2);
    const sh = shadowDir(w.pdir);
    const code = await runWorker({
      agentDir: w.agent,
      now: () => NOW,
      idleMs: 10_000,
      lowPriority: false,
      heartbeatMs: 1,
      onLock: () => fs.writeFileSync(path.join(lockDirOf(sh), "owner.json"), JSON.stringify({ pid: process.pid, start: 1, token: "second" })),
      runOne: async (ref) => fakeLine(ref),
    });
    assert.equal(code, 0);
    assert.equal(currentToken(sh), "second", "the other worker's lock is still there");
  });
  test("the temp sweep at start removes folders of other tokens only", async () => {
    const w = world();
    const sh = shadowDir(w.pdir);
    fs.mkdirSync(path.join(sh, "tmp", "deadtoken", "x"), { recursive: true });
    const old = new Date(Date.now() - 11 * 60_000); // the sweep removes only folders older than 10 minutes
    fs.utimesSync(path.join(sh, "tmp", "deadtoken"), old, old);
    let token = "";
    await runWorker({ agentDir: w.agent, now: () => NOW, idleMs: 20, pollMs: 5, lowPriority: false, onLock: (l) => (token = l.token) });
    assert.equal(fs.existsSync(path.join(sh, "tmp", "deadtoken")), false);
    assert.ok(token);
  });
  test("the outcome file stops growing at 50 MiB and the worker logs once", () => {
    const w = world();
    const ref = { module: "big", day: "20261207", id: hex(1) };
    const file = path.join(shadowDir(w.pdir), "big.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, "w");
    fs.ftruncateSync(fd, 50 * 1024 * 1024);
    fs.closeSync(fd);
    assert.equal(appendOutcome(w.pdir, fakeLine(ref)), false);
    assert.equal(fs.statSync(file).size, 50 * 1024 * 1024);
    assert.match(fs.readFileSync(path.join(w.pdir, "hook-errors.log"), "utf8"), /shadow outcome file reached/);
  });
});

// The injected port (a module file the child process loads through PI_FOREMAN_PARITY_PORTS) for the process-level tests.
function portFile(dir: string, body: string): string {
  const f = path.join(dir, "toyports.mjs");
  fs.writeFileSync(
    f,
    `import path from "node:path";\nimport fs from "node:fs";\nconst main = async (argv, io) => {\n${body}\n};\nexport default { toyecho: { files: [], ops: ["a"], load: async () => main } };\n`,
  );
  return f;
}
const EQUAL_BODY = `  const d = path.join(io.env.TMPDIR ?? io.env.TEMP ?? "", "tmpport1");
  io.fs.mkdir(d);
  const r = await io.spawn("git", ["--version", "x=" + d], { timeoutMs: 5000 });
  const NL = process.platform === "win32" ? "\\r\\n" : "\\n"; // Python's text mode on Windows
  io.fs.writeFile(path.join(io.env.HOME ?? "", "toy-out.txt"), "hello " + argv.join(" ") + NL);
  return { exit: 0, stdout: "done " + r.stdout.trim() + NL, stderr: "" };`;
const HANG_BODY = `  fs.writeFileSync(process.env.TOY_PIDFILE, String(process.pid));
  setInterval(() => {}, 1000);\n  await new Promise(() => {});
  return { exit: 0, stdout: "", stderr: "" };`;

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}
function findFile(dir: string, name: string): string | undefined {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const r = findFile(p, name);
      if (r) return r;
    }
  }
  return undefined;
}

describe("a record in its own process", () => {
  test("shadow-one through the CLI child: an injected port gives equal", async (t) => {
    const py = await needPython(t as never);
    if (!py) return;
    const w = world();
    writeScript(w, "toyecho", TOY_ECHO);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    process.env.PI_FOREMAN_PARITY_PORTS = portFile(w.scripts, EQUAL_BODY);
    try {
      const ref = record(py, w, "toyecho", ["a", "b"]);
      const line = await spawnShadowOne(w.pdir, ref, mk("pt-"), 60_000);
      assert.equal(line.outcome, "equal", JSON.stringify(line));
      assert.equal(line.faithful, true);
    } finally {
      delete process.env.PI_FOREMAN_PARITY_PORTS;
    }
  });
  test("a hanging port is killed with its process after the kill time; the worker removes the folder", async (t) => {
    const py = await needPython(t as never);
    if (!py) return;
    const w = world();
    writeScript(w, "toyecho", TOY_ECHO);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    const pidfile = path.join(w.agent, "port.pid");
    process.env.PI_FOREMAN_PARITY_PORTS = portFile(w.scripts, HANG_BODY);
    process.env.TOY_PIDFILE = pidfile;
    try {
      record(py, w, "toyecho", ["a", "b"]);
      let token = "";
      const code = await runWorker({ agentDir: w.agent, now: () => NOW, idleMs: 50, pollMs: 10, killMs: 4000, lowPriority: false, onLock: (l) => (token = l.token) });
      assert.equal(code, 0);
      const lines = fs.readFileSync(path.join(shadowDir(w.pdir), "toyecho.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(lines.length, 1);
      assert.equal(lines[0].outcome, "skipped");
      assert.equal(lines[0].reason, "timeout");
      const pid = Number(fs.readFileSync(pidfile, "utf8"));
      assert.ok(pid > 0);
      assert.equal(await gone(pid), true, "the port process is gone");
      assert.deepEqual(fs.readdirSync(path.join(shadowDir(w.pdir), "tmp", token)), [], "sandbox removed");
    } finally {
      delete process.env.PI_FOREMAN_PARITY_PORTS;
      delete process.env.TOY_PIDFILE;
    }
  });
  test("a hanging Python replay is killed with the tree: the interpreter is gone, the line says timeout", async (t) => {
    const py = await needPython(t as never);
    if (!py) return;
    const w = world();
    writeScript(w, "toysleep", TOY_SLEEP);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    const ref = record(py, w, "toysleep", [], { PI_FOREMAN_TOY_SLEEP: "0" });
    const f = path.join(corpusDir(w.pdir), ref.module, ref.day, `${ref.id}.json`);
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    j.env.PI_FOREMAN_TOY_SLEEP = "120"; // the replay now sleeps for two minutes
    fs.writeFileSync(f, JSON.stringify(j));
    const tmp = mk("pt-");
    const line = await spawnShadowOne(w.pdir, ref, tmp, 4000);
    assert.equal(line.outcome, "skipped");
    assert.equal(line.reason, "timeout");
    const pidFile = findFile(tmp, "pid");
    assert.ok(pidFile, "the replay got as far as writing its pid");
    assert.equal(await gone(Number(fs.readFileSync(pidFile, "utf8"))), true, "the Python replay is gone");
  });
});

describe("foreman parity replay", () => {
  const run = (argv: string[], agentDir: string) => {
    let o = "";
    let e = "";
    return cli(argv, (s) => (o += s), (s) => (e += s), () => ({ agentDir, now: NOW })).then((code) => ({ code, o, e }));
  };
  test("refuses with exit 4 while the worker holds the lock", async () => {
    const w = world();
    const got = acquireLock(shadowDir(w.pdir));
    assert.ok(got.ok);
    const r = await run(["replay", "--module", "toyecho"], w.agent);
    assert.equal(r.code, 4);
    assert.match(r.e, /worker running, try again later/);
    if (got.ok) got.lock.release();
  });
  test("re-replays the stored records of the window and appends outcome lines, then frees the lock", async (t) => {
    const py = await needPython(t as never);
    if (!py) return;
    const w = world();
    writeScript(w, "toyecho", TOY_ECHO);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    process.env.PI_FOREMAN_PARITY_PORTS = portFile(w.scripts, EQUAL_BODY);
    try {
      record(py, w, "toyecho", ["a", "b"]);
      const r = await run(["replay", "--module", "toyecho", "--since", "2000-01-01"], w.agent);
      assert.equal(r.code, 0, r.e);
      assert.match(r.o, /replayed 1 records: equal 1/);
      assert.equal(fs.existsSync(lockDirOf(shadowDir(w.pdir))), false);
      const r2 = await run(["replay", "--module", "toyecho", "--since", "2999-01-01"], w.agent);
      assert.match(r2.o, /replayed 0 records/);
    } finally {
      delete process.env.PI_FOREMAN_PARITY_PORTS;
      delete PORTS.toyecho;
    }
  });
  test("argument errors exit 2", async () => {
    const w = world();
    for (const a of [["replay"], ["replay", "--module"], ["replay", "--module", "m", "--since", "x"], ["status", "--bogus"], ["status", "--gate", "--module", "m"], ["report", "--bogus"], ["shadow", "x"]]) {
      assert.equal((await run(a, w.agent)).code, 2, a.join(" "));
    }
  });
});

describe("start and flag off", () => {
  const snapshot = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        out.push(path.join(d, e.name));
        if (e.isDirectory()) walk(path.join(d, e.name));
      }
    };
    walk(dir);
    return out.sort();
  };
  test("flag off: no worker is started and no file is written", () => {
    const agent = mk("pf-");
    const before = snapshot(agent);
    let spawned = 0;
    assert.equal(startShadowWorker({ agentDir: agent, now: () => NOW, spawn: () => { spawned++; } }), "off");
    assert.equal(spawned, 0);
    assert.deepEqual(snapshot(agent), before);
  });
  test("flag expired: nothing starts", () => {
    const w = world();
    fs.writeFileSync(path.join(w.pdir, "record.on"), "until=2000-01-01\n");
    const before = snapshot(w.agent);
    assert.equal(startShadowWorker({ agentDir: w.agent, now: () => NOW, spawn: () => assert.fail("no spawn") }), "off");
    assert.deepEqual(snapshot(w.agent), before);
  });
  test("flag on: one detached worker with the shadow command in the parity dir; a held lock starts none", () => {
    const w = world();
    const calls: { cmd: string; args: string[]; cwd: string }[] = [];
    const deps = { agentDir: w.agent, now: () => NOW, spawn: (cmd: string, args: string[], cwd: string) => void calls.push({ cmd, args, cwd }) };
    assert.equal(startShadowWorker(deps), "started");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, process.execPath);
    assert.deepEqual(calls[0]!.args.slice(0, 2), ["--no-warnings", "--experimental-strip-types"]);
    assert.match(calls[0]!.args[2]!, /parity-cli\.ts$/);
    assert.equal(calls[0]!.args[3], "shadow");
    assert.equal(calls[0]!.cwd, w.pdir);
    const got = acquireLock(shadowDir(w.pdir));
    assert.ok(got.ok);
    assert.equal(startShadowWorker(deps), "held");
    assert.equal(calls.length, 1);
    if (got.ok) got.lock.release();
  });
  test("a fault while starting goes to hook-errors.log and never throws", () => {
    const w = world();
    const r = startShadowWorker({ agentDir: w.agent, now: () => NOW, spawn: () => { throw new Error("boom"); } });
    assert.equal(r, "fault");
    assert.match(fs.readFileSync(path.join(w.pdir, "hook-errors.log"), "utf8"), /worker start failed: boom/);
  });
  test("startParityShadow registers on session_start and the handler never throws; index.ts has the one line", async () => {
    const handlers: Record<string, (() => Promise<void>)[]> = {};
    const pi = { on: (n: string, f: () => Promise<void>) => void (handlers[n] ??= []).push(f) };
    const agent = mk("pf-");
    startParityShadow(pi as never, { agentDir: agent, now: () => NOW, spawn: () => assert.fail("flag off") });
    assert.equal(handlers.session_start?.length, 1);
    await handlers.session_start![0]!();
    const idx = fs.readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    assert.equal(idx.split("\n").filter((l) => /startParityShadow\(pi\)/.test(l)).length, 1);
  });
  test("the priority call exists on every OS: PRIORITY_LOW is 19 on POSIX and maps to the idle class on Windows (Node docs)", async () => {
    const os = await import("node:os");
    assert.equal(os.constants.priority.PRIORITY_LOW, 19);
  });
});
