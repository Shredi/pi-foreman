// The TypeScript rig's cache link, cold fallback, and process age in record timeouts.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { PiRpc, Rig, bundledCheck, piCli, scenarioTmpBase } from "./driver.ts";

piCli(); // A missing Pi CLI is always an error, as in test_replay_ts_driver.test.ts.
let reason: string | false = false;
try {
  bundledCheck();
} catch (err) {
  if (process.env.FOREMAN_REPLAY_REQUIRED === "1") throw err;
  reason = `replay prerequisites missing: ${(err as Error).message}`;
}

describe("TypeScript rig caches", { skip: reason }, () => {
  const keys = ["FOREMAN_REPLAY_CACHE", "NODE_COMPILE_CACHE", "FOREMAN_REPLAY_KEEP"];
  let cache: string;
  let saved: (string | undefined)[];
  beforeEach(() => {
    saved = keys.map((k) => process.env[k]);
    cache = fs.realpathSync(fs.mkdtempSync(path.join(scenarioTmpBase(), "pf-replay-cache-test-")));
    process.env.FOREMAN_REPLAY_CACHE = cache;
    delete process.env.NODE_COMPILE_CACHE;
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
    async function boot(name: string): Promise<string[]> {
      const rig = new Rig(name, {});
      try {
        const env = rig.env();
        assert.equal(env.NODE_COMPILE_CACHE, path.join(cache, "node"));
        assert.equal(env.FOREMAN_REPLAY_CACHE, undefined);
        assert.equal(fs.realpathSync(path.join(rig.tmp, "jiti")), jiti);
        assert.ok(await (await rig.start()).sessionId());
      } finally {
        await rig.close();
      }
      assert.equal(fs.existsSync(rig.root), false);
      return fs.readdirSync(jiti, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
    }
    const first = await boot("ts-cache-fill");
    assert.ok(first.length, "empty jiti cache after boot: did jiti rename its cache folder?");
    assert.deepEqual(await boot("ts-cache-reuse"), first);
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

test("record timeout reports process age and whether Pi is running", async () => {
  const p = new PiRpc([process.execPath, "-e", "process.stdin.resume()"], process.cwd(), process.env as Record<string, string>);
  try {
    await assert.rejects(p.sessionId(0.1), /no RPC record in time; Pi started \d+\.\d+s ago \(still running: yes\)/);
  } finally {
    await p.close();
  }
});
