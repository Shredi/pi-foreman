// The TypeScript rig's cache link, cold fallback, and process age in record timeouts.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { PiRpc, REPO, Rig, bundledCheck, piCli, scenarioTmpBase, waitUntil } from "./driver.ts";

piCli(); // A missing Pi CLI is always an error, as in test_replay_ts_driver.test.ts.
let reason: string | false = false;
try {
  bundledCheck();
} catch (err) {
  if (process.env.FOREMAN_REPLAY_REQUIRED === "1") throw err;
  reason = `replay prerequisites missing: ${(err as Error).message}`;
}

let cacheCloseFailure: string | undefined;
after(() => {
  // The replay runner keeps only the last 80 lines, which can cut the first subtest's assertion.
  if (cacheCloseFailure) process.stderr.write(`${cacheCloseFailure}\n`);
});

describe("TypeScript rig caches", { skip: reason }, () => {
  const keys = ["FOREMAN_REPLAY_CACHE", "NODE_COMPILE_CACHE", "NODE_DISABLE_COMPILE_CACHE", "FOREMAN_REPLAY_KEEP"];
  let cache: string;
  let saved: (string | undefined)[];
  beforeEach(() => {
    saved = keys.map((k) => process.env[k]);
    cache = fs.realpathSync(fs.mkdtempSync(path.join(scenarioTmpBase(), "pf-replay-cache-test-")));
    process.env.FOREMAN_REPLAY_CACHE = cache;
    delete process.env.NODE_COMPILE_CACHE;
    delete process.env.NODE_DISABLE_COMPILE_CACHE;
    delete process.env.FOREMAN_REPLAY_KEEP;
  });
  afterEach(() => {
    keys.forEach((k, i) => {
      const value = saved[i];
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    });
    if (cache) fs.rmSync(cache, { recursive: true, force: true });
  });

  test("shared cache survives close and a second start adds no jiti files", async () => {
    const jiti = path.join(cache, "jiti");
    // rpiv-ask-user-question loads its views from a timer 2 s after its start, so how many of them a boot caches depends on when it
    // is closed. Both boots leave that package out; every other module is loaded before Pi answers.
    const packages = [{ source: REPO, extensions: ["!node_modules/pi-intercom/**", "!node_modules/pi-background-tasks/**", "!node_modules/@juicesharp/**"] }];
    async function boot(name: string): Promise<string[]> {
      const rig = new Rig(name, {}, { settings: { packages } });
      try {
        const env = rig.env();
        assert.equal(env.NODE_COMPILE_CACHE, path.join(cache, "node"));
        assert.equal(env.FOREMAN_REPLAY_CACHE, undefined);
        assert.equal(fs.realpathSync(path.join(rig.tmp, "jiti")), jiti);
        assert.ok(await (await rig.start()).sessionId());
      } finally {
        await rig.close();
      }
      const remains = fs.existsSync(rig.root);
      if (remains) cacheCloseFailure = rig.closeDiagnostics;
      assert.equal(remains, false, rig.closeDiagnostics);
      return fs.readdirSync(jiti, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
    }
    const first = await boot("ts-cache-fill");
    assert.ok(first.length, "empty jiti cache after boot: did jiti rename its cache folder?");
    assert.deepEqual(first.filter((f) => path.basename(f).startsWith("rpiv-")), [], "the package with the delayed load is not left out");
    assert.deepEqual(await boot("ts-cache-reuse"), first);
  });

  test("close reaps the detached stop-owner cache writer", async (t) => {
    const preload = path.join(import.meta.dirname, "fixtures", "cache-writer.cjs");
    const pidFile = path.join(cache, "writer-pid");
    const done = path.join(cache, "writer-exiting");
    const release = path.join(cache, "release");
    fs.writeFileSync(path.join(cache, "unique-module.cjs"), "module.exports = 42;");
    const rig = new Rig("ts-cache-writer", {});
    let ready = false;
    const kill = process.kill;
    const probe = t.mock.method(process, "kill", (pid: number, sig?: NodeJS.Signals | number) => {
      if (sig === 0 && fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") === String(pid)) fs.writeFileSync(release, "");
      return kill(pid, sig);
    });
    try {
      const rpc = await rig.start(undefined, { env: {
        NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, REPLAY_CACHE_WRITER_GATE: cache,
      } });
      assert.ok(await rpc.sessionId());
      ready = true;
      await rig.close();
      assert.ok(fs.existsSync(done), "Rig.close returned before the stop-owner process could finish");
      assert.throws(() => kill(Number(fs.readFileSync(pidFile, "utf8")), 0), { code: "ESRCH" });
      const written = fs.readFileSync(done, "utf8");
      assert.equal(path.dirname(written), path.join(cache, "node"));
      assert.ok(fs.readdirSync(written).length > 0);
    } finally {
      probe.mock.restore();
      fs.writeFileSync(release, "");
      await rig.close();
      if (ready) {
        await waitUntil(() => {
          if (!fs.existsSync(done)) return false;
          try {
            kill(Number(fs.readFileSync(pidFile, "utf8")), 0);
            return false;
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
            throw e;
          }
        }, { timeout: 15, interval: 0.02 });
      }
    }
    fs.rmSync(path.join(cache, "node"), { recursive: true });
    assert.equal(fs.existsSync(path.join(cache, "node")), false);
  });

  test("close waits for the synchronous child of a terminated Pi", async (t) => {
    const rig = new Rig("ts-sync-child", {});
    const fixture = path.join(import.meta.dirname, "fixtures", "sync-child.cjs");
    const pidFile = path.join(cache, "sync-child-pid");
    const release = path.join(cache, "sync-child-release");
    t.mock.method(rig, "piArgs", () => [process.execPath, fixture, cache]);
    const kill = process.kill;
    let probed = false;
    const probe = t.mock.method(process, "kill", (pid: number, sig?: NodeJS.Signals | number) => {
      if (sig === 0 && fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") === String(pid)) {
        probed = true;
        fs.writeFileSync(release, "");
      }
      return kill(pid, sig);
    });
    try {
      const rpc = await rig.start();
      await waitUntil(() => fs.existsSync(pidFile), { interval: 0.02 });
      await rpc.close(0.1);
      assert.equal(rpc.proc.signalCode, "SIGTERM");
      await rig.close();
      assert.ok(probed, `Rig.close never waited for the synchronous child; ${rig.closeDiagnostics}`);
      assert.equal(fs.existsSync(rig.root), false, rig.closeDiagnostics);
    } finally {
      fs.writeFileSync(release, "");
      probe.mock.restore();
      await rig.close();
    }
  });

  test("the synchronous child ends when its gate directory is gone", async () => {
    // A failed test writes the release file and removes the directory before the child looks again.
    const gate = path.join(cache, "gate");
    const project = path.join(cache, "project");
    fs.mkdirSync(gate);
    fs.mkdirSync(project);
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "fixtures", "sync-child.cjs"), gate, "child"], { cwd: project, stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      await waitUntil(() => fs.existsSync(path.join(gate, "sync-child-pid")), { interval: 0.02 });
      fs.writeFileSync(path.join(gate, "sync-child-release"), "");
      fs.rmSync(gate, { recursive: true });
      await waitUntil(() => child.exitCode !== null, { timeout: 15, interval: 0.02, describe: () => "the child still runs" });
      assert.equal(child.exitCode, 0);
    } finally {
      child.kill();
      await exited;
    }
  });

  test("close reports a live PID at the bound without killing it", async (t) => {
    const rig = new Rig("ts-cache-bound", {});
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 120_000)"], { stdio: "ignore" });
    const exited = once(child, "exit");
    await once(child, "spawn");
    const warning = t.mock.method(process.stderr, "write", () => true);
    try {
      fs.writeFileSync(path.join(rig.root, "spawned-pids"), `${child.pid}\n`);
      const before = performance.now();
      await rig.close(0.1);
      assert.deepEqual(warning.mock.calls.map((c) => c.arguments[0]), [`replay: processes still alive after close: ${child.pid}\n`]);
      assert.equal(process.kill(child.pid!, 0), true);
      assert.equal(fs.existsSync(rig.root), false);
      const elapsed = performance.now() - before;
      assert.ok(elapsed >= 100 && elapsed < 5000, `bounded close took ${elapsed} ms`);
    } finally {
      warning.mock.restore();
      child.kill();
      await exited;
      await rig.close();
    }
  });

  test("failed setup synchronously drains a growing PID record before removing the root", (t) => {
    const setupError = new Error("injected setup failure");
    const gone = Object.assign(new Error("process exited"), { code: "ESRCH" });
    const parent = process.pid;
    const descendant = parent + 1;
    let root = "";
    let appended = false;
    let descendantProbes = 0;
    const setup = t.mock.method(Rig.prototype as unknown as { setup(): void }, "setup", function (this: Rig) {
      root = this.root;
      fs.writeFileSync(path.join(root, "spawned-pids"), `${parent}\n`);
      throw setupError;
    });
    const probe = t.mock.method(process, "kill", (pid: number, sig: number) => {
      assert.equal(sig, 0);
      if (pid === parent && !appended) {
        fs.appendFileSync(path.join(root, "spawned-pids"), `${descendant}\n`);
        appended = true;
      }
      if (pid === descendant && ++descendantProbes === 1) return true;
      throw gone;
    });
    try {
      assert.throws(() => new Rig("ts-failed-setup", {}), (e) => e === setupError);
      assert.equal(descendantProbes, 2);
      assert.equal(fs.existsSync(root), false);
    } finally {
      probe.mock.restore();
      setup.mock.restore();
      if (root) fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a link conflict warns once and the rig still answers cold", async (t) => {
    process.env.NODE_COMPILE_CACHE = path.join(cache, "inherited");
    const rig = new Rig("ts-cache-conflict", {});
    try {
      const collision = path.join(rig.tmp, "jiti");
      fs.writeFileSync(collision, "a regular file");
      const warning = t.mock.method(process.stderr, "write", () => true);
      try {
        assert.equal(rig.env().NODE_COMPILE_CACHE, undefined);
        assert.ok(await (await rig.start()).sessionId());
      } finally {
        warning.mock.restore();
      }
      const lines = warning.mock.calls.map((c) => String(c.arguments[0])).join("").trim().split(/\r?\n/);
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0]!, /^replay cache: cannot link jiti; starting cold:/);
      assert.equal(fs.readFileSync(collision, "utf8"), "a regular file");
    } finally {
      await rig.close();
    }
  });

  test("without the setting a rig has neither a cache override nor a jiti link", async () => {
    delete process.env.FOREMAN_REPLAY_CACHE;
    const rig = new Rig("ts-cache-unset", {});
    try {
      assert.equal(rig.env().NODE_COMPILE_CACHE, undefined);
      assert.equal(fs.existsSync(path.join(rig.tmp, "jiti")), false);
    } finally {
      await rig.close();
    }
  });
});

for (const persistent of [false, true]) {
  test(`Rig.close ${persistent ? "reports a root still busy after five attempts" : "removes a root after transient EBUSY"}`, async (t) => {
    const keep = process.env.FOREMAN_REPLAY_KEEP;
    delete process.env.FOREMAN_REPLAY_KEEP;
    t.after(() => {
      if (keep === undefined) delete process.env.FOREMAN_REPLAY_KEEP;
      else process.env.FOREMAN_REPLAY_KEEP = keep;
    });
    const rig = new Rig("ts-busy-root", {});
    const rm = fs.rmSync;
    let attempts = 0;
    const removal = t.mock.method(fs, "rmSync", (dir: fs.PathLike, opts?: fs.RmOptions) => {
      if (dir === rig.root && (++attempts <= 2 || persistent)) {
        throw Object.assign(new Error("injected busy root"), { code: "EBUSY" });
      }
      rm(dir, opts);
    });
    const warning = t.mock.method(process.stderr, "write", () => true);
    syncBuiltinESMExports();
    try {
      await rig.close();
      assert.equal(attempts, persistent ? 5 : 3);
      assert.equal(fs.existsSync(rig.root), persistent);
      const lines = warning.mock.calls.map((c) => String(c.arguments[0])).join("").trim().split(/\r?\n/).filter(Boolean);
      if (persistent) {
        assert.equal(lines.length, 1);
        assert.match(lines[0]!, /EBUSY/);
      } else {
        assert.deepEqual(lines, []);
      }
    } finally {
      warning.mock.restore();
      removal.mock.restore();
      syncBuiltinESMExports();
      rm(rig.root, { recursive: true, force: true });
    }
  });
}

test("assertion on a busy root includes close diagnostics", async (t) => {
  const keep = process.env.FOREMAN_REPLAY_KEEP;
  delete process.env.FOREMAN_REPLAY_KEEP;
  t.after(() => {
    if (keep !== undefined) process.env.FOREMAN_REPLAY_KEEP = keep;
  });
  const rig = new Rig("ts-close-evidence", {});
  const rpc = new PiRpc([process.execPath, "-e", "setInterval(() => {}, 120_000)"], rig.project, rig.env());
  rig.procs.push(rpc);
  const rm = fs.rmSync;
  const removal = t.mock.method(fs, "rmSync", (dir: fs.PathLike, opts?: fs.RmOptions) => {
    if (dir === rig.root) throw Object.assign(new Error("injected removal error"), { code: "EACCES" });
    rm(dir, opts);
  });
  const warning = t.mock.method(process.stderr, "write", () => true);
  syncBuiltinESMExports();
  try {
    await rpc.close(0.1);
    fs.writeFileSync(path.join(rig.root, "spawned-pids"), `${process.pid}\tfixture-node\n`);
    await rig.close(0);
    assert.throws(() => assert.equal(fs.existsSync(rig.root), false, rig.closeDiagnostics), (err: Error) => {
      assert.match(err.message, /removal=EACCES/);
      assert.match(err.message, new RegExp(`alive at wait bound=${process.pid} \\(fixture-node\\)`));
      assert.match(err.message, /Pi .*terminated=SIGTERM.*EOF=\d+ms.*SIGTERM=\d+ms.*pipes=\d+ms/);
      assert.match(err.message, /broker=\d+ms.*descendants=\d+ms.*remove=\d+ms/);
      return true;
    });
  } finally {
    warning.mock.restore();
    removal.mock.restore();
    syncBuiltinESMExports();
    await rig.close(0);
  }
});

test("record timeout reports process age and whether Pi is running", async () => {
  const p = new PiRpc([process.execPath, "-e", "process.stdin.resume()"], process.cwd(), process.env as Record<string, string>);
  try {
    await assert.rejects(p.sessionId(0.1), /no RPC record in time; Pi started \d+\.\d+s ago \(still running: yes\)/);
  } finally {
    await p.close();
  }
});
