import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { main, pollWatch, watchFile } from "../watch-cli.ts";
import type { WatchDeps } from "../watch-cli.ts";
import { defaultStatusSpawner } from "../extstatus.ts";
import type { StatusRunResult, StatusSpawner } from "../extstatus.ts";
import type { MergedConfig } from "../config.ts";
import { takeLock } from "../statefile.ts";
import { MAX_STDOUT, readWatchDoc } from "../watch-model.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";
const T0 = Date.now();
const OK = (items: unknown): Partial<StatusRunResult> => ({ code: 0, stdout: JSON.stringify(items) });
const job = (id: string) => ({ id, title: id, state: "fail" });

function rig(sources: Record<string, unknown>, reply: (program: string, args: string[]) => Partial<StatusRunResult> | Promise<Partial<StatusRunResult>>, o: { clock?: { t: number } } = {}) {
  const root = mkTestTmp("pf-watch-");
  const agentDir = path.join(root, "agent");
  const ws = path.join(root, "ws");
  const bin = path.join(root, "bin");
  for (const d of [agentDir, ws, bin]) fs.mkdirSync(d, { recursive: true });
  const tool = path.join(bin, "tool");
  fs.writeFileSync(tool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const clock = o.clock ?? { t: T0 };
  const calls: string[][] = [];
  const spawner: StatusSpawner = async (program, args) => {
    calls.push([program, ...args]);
    return { code: 0, stdout: "", stderr: "", overflow: false, timedOut: false, ...(await reply(program, args)) };
  };
  const cfg = (s: Record<string, unknown>): MergedConfig => ({ config: { sidebar: { watch: { sources: s } } }, warnings: [], errors: [], safetyFallback: false, roles: {}, source: "cli" });
  const mapped = Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, { command: `${tool} ${k}`, ...(v as object) }]));
  const deps = (extra: Partial<WatchDeps> = {}): WatchDeps => ({
    agentDir, workspace: ws, env: { PATH: bin }, platform: process.platform, now: () => clock.t, spawner, loadConfig: async () => cfg(mapped), ...extra,
  });
  const read = () => readWatchDoc(JSON.parse(fs.readFileSync(watchFile(agentDir), "utf8")));
  return { root, agentDir, ws, bin, tool, clock, calls, deps, read, cfg, cleanup: () => rmTestTmp(root) };
}

test("a source runs only after its seconds; the doc keeps the other state", { skip: win }, async () => {
  const r = rig({ a: { seconds: 300 }, b: { seconds: 60 } }, (_p, a) => OK([job(a[0])]));
  try {
    let res = await pollWatch(r.deps());
    assert.deepEqual([res.ran, res.kept], [2, 0]);
    r.clock.t += 61_000;
    res = await pollWatch(r.deps());
    assert.deepEqual([res.ran, res.kept], [1, 1]);
    assert.deepEqual(r.calls.map((c) => c[1]), ["a", "b", "b"]);
    r.clock.t += 240_000;
    res = await pollWatch(r.deps());
    assert.equal(res.ran, 2);
    assert.deepEqual(Object.keys(r.read().sources), ["a", "b"]);
  } finally {
    r.cleanup();
  }
});

test("each failure reason keeps the last items one run, then shows the error", { skip: win }, async () => {
  const replies: Record<string, Partial<StatusRunResult>> = {
    exit: { code: 3 }, timeout: { code: null, timedOut: true }, bad: { code: 0, stdout: "not json" }, gone: { code: null, error: new Error("spawn") },
  };
  const want: Record<string, string> = { exit: "exit 3", timeout: "timeout", bad: "bad output", gone: "not found" };
  for (const kind of Object.keys(replies)) {
    let good = true;
    const r = rig({ s: { seconds: 60 } }, () => (good ? OK([job("x")]) : replies[kind]));
    try {
      await pollWatch(r.deps());
      good = false;
      r.clock.t += 61_000;
      await pollWatch(r.deps());
      let s = r.read().sources.s;
      assert.equal(s.ok, true, kind);
      assert.equal(s.items.length, 1, kind);
      r.clock.t += 61_000;
      await pollWatch(r.deps());
      s = r.read().sources.s;
      assert.deepEqual([s.ok, s.error, s.items.length], [false, want[kind], 0], kind);
    } finally {
      r.cleanup();
    }
  }
});

test("a program that does not resolve is 'not found'", async () => {
  const r = rig({ s: {} }, () => OK([]));
  try {
    const cfg = r.cfg({ s: { command: "nonesuch-program x" } });
    await pollWatch(r.deps({ loadConfig: async () => cfg }));
    assert.equal(r.read().sources.s.error, "not found");
    assert.equal(r.calls.length, 0);
  } finally {
    r.cleanup();
  }
});

test("no source starts after the 120 s budget and a skipped source stays due", { skip: win }, async () => {
  const r = rig({ a: {}, b: {}, c: {} }, (_p, a) => {
    r.clock.t += 70_000;
    return OK([job(a[0])]);
  });
  try {
    const res = await pollWatch(r.deps());
    assert.deepEqual([res.ran, res.skipped], [2, 1]);
    assert.deepEqual(r.calls.map((c) => c[1]), ["a", "b"]);
    assert.deepEqual(Object.keys(r.read().sources), ["a", "b"]);
    const again = await pollWatch(r.deps());
    assert.deepEqual(r.calls.map((c) => c[1]).slice(2), ["c"], "the skipped source runs next, the others are not due");
    assert.equal(again.ran, 1);
  } finally {
    r.cleanup();
  }
});

test("stdout over 64 KB is bad output (the cap is handed to the spawner)", { skip: win }, async () => {
  let cap = 0;
  const r = rig({ s: {} }, () => ({ code: 0, overflow: true, stdout: "" }));
  try {
    const spawner: StatusSpawner = async (_p, _a, o) => {
      cap = o.maxStdout;
      return { code: 0, stdout: "x".repeat(MAX_STDOUT + 1), stderr: "", overflow: false, timedOut: false };
    };
    await pollWatch(r.deps({ spawner }));
    assert.equal(cap, 64 * 1024);
    assert.equal(r.read().sources.s.error, "bad output");
  } finally {
    r.cleanup();
  }
});

test("a held lock: exit 0 path, no run and no write; a stale lock is taken over", { skip: win }, async () => {
  const r = rig({ s: {} }, () => OK([job("x")]));
  try {
    const lock = `${watchFile(r.agentDir)}.lock`;
    assert.ok(takeLock(lock, r.clock.t, 600_000));
    const res = await pollWatch(r.deps());
    assert.equal(res.busy, true);
    assert.equal(r.calls.length, 0);
    assert.ok(!fs.existsSync(watchFile(r.agentDir)));
    const old = new Date(r.clock.t - 11 * 60_000);
    fs.utimesSync(lock, old, old);
    const res2 = await pollWatch(r.deps());
    assert.equal(res2.ran, 1);
    assert.ok(!fs.existsSync(lock), "the lock is dropped after the run");
  } finally {
    r.cleanup();
  }
});

test("main: held lock exits 0; usage exits 2; --json summary; no sources gives an empty doc; a removed source drops", { skip: win }, async () => {
  const r = rig({ a: {}, b: {} }, (_p, a) => OK([job(a[0])]));
  try {
    const out: string[] = [];
    const err: string[] = [];
    assert.equal(await main(["bogus"], (s) => out.push(s), (s) => err.push(s), () => r.deps()), 2);
    assert.match(err[0], /usage: foreman watch poll/);
    assert.equal(await main(["poll", "--json"], (s) => out.push(s), (s) => err.push(s), () => r.deps()), 0);
    const sum = JSON.parse(out[0]);
    assert.deepEqual([sum.ran, sum.sources], [2, 2]);
    r.clock.t += 400_000;
    const only = r.cfg({ a: { command: `${r.tool} a` } });
    assert.equal(await main(["poll"], (s) => out.push(s), () => undefined, () => r.deps({ loadConfig: async () => only })), 0);
    assert.deepEqual(Object.keys(r.read().sources), ["a"]);
    const none = r.cfg({});
    await main(["poll"], () => undefined, () => undefined, () => r.deps({ loadConfig: async () => none }));
    assert.deepEqual(r.read().sources, {});
    const lock = `${watchFile(r.agentDir)}.lock`;
    takeLock(lock, r.clock.t, 600_000);
    out.length = 0;
    assert.equal(await main(["poll"], (s) => out.push(s), () => undefined, () => r.deps()), 0);
    assert.match(out[0], /holds the lock/);
  } finally {
    r.cleanup();
  }
});

test("a failing config load exits 1 and writes nothing", async () => {
  const r = rig({}, () => OK([]));
  try {
    const bad = { ...r.cfg({}), safetyFallback: true, errors: ["no python"] };
    const err: string[] = [];
    assert.equal(await main(["poll"], () => undefined, (s) => err.push(s), () => r.deps({ loadConfig: async () => bad })), 1);
    assert.match(err.join(""), /config load failed/);
    assert.ok(!fs.existsSync(watchFile(r.agentDir)));
  } finally {
    r.cleanup();
  }
});

test("the write is atomic: no tmp file is left and the doc parses", { skip: win }, async () => {
  const r = rig({ s: {} }, () => OK([job("x")]));
  try {
    await pollWatch(r.deps());
    const names = fs.readdirSync(path.dirname(watchFile(r.agentDir)));
    assert.deepEqual(names, ["watch.json"]);
    assert.equal(r.read().sources.s.items[0].id, "x");
  } finally {
    r.cleanup();
  }
});

test("an abort kills the running source's group, writes what it has and keeps the source due", { skip: win }, async () => {
  const r = rig({ a: {}, z: {} }, () => OK([]));
  try {
    const marker = path.join(r.root, "started");
    const script = path.join(r.bin, "slow");
    fs.writeFileSync(script, `#!/bin/sh\nif [ "$1" = a ]; then echo '[]'; exit 0; fi\nsleep 30 &\necho $! > "${marker}"\nwait\n`, { mode: 0o755 });
    const ctl = new AbortController();
    const cfg = r.cfg({ a: { command: `${script} a` }, z: { command: `${script} z` } });
    const p = pollWatch(r.deps({ spawner: defaultStatusSpawner, signal: ctl.signal, loadConfig: async () => cfg, env: { PATH: `${r.bin}:/usr/bin:/bin` } }));
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise((res) => setTimeout(res, 50));
    assert.ok(fs.existsSync(marker), "the second source started");
    const sleepPid = Number(fs.readFileSync(marker, "utf8").trim());
    ctl.abort();
    const res = await p;
    assert.equal(res.stopped, true);
    assert.deepEqual(Object.keys(r.read().sources), ["a"], "the finished source is written, the killed one is not");
    const alive = () => {
      try {
        return process.kill(sleepPid, 0);
      } catch {
        return false;
      }
    };
    for (const end = Date.now() + 10_000; alive() && Date.now() < end; ) await new Promise((res2) => setTimeout(res2, 20));
    assert.throws(() => process.kill(sleepPid, 0), "the child of the killed group is gone");
  } finally {
    r.cleanup();
  }
});
