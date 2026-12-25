// The keep-alive has one switch, `keepalive.enabled`: the policy, the footer bar and the doctor's idle-rung line follow it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveWarmPolicy } from "../cachepolicy.ts";
import { cacheViewOf, type CacheSource } from "../footer.ts";
import { cacheDoctorLines } from "../doctorcache.ts";

const P = "claude-bridge";
const cfg = (cache: Record<string, unknown>) => ({ providers: { [P]: { cache } } });
const ROW = { match: "gpt-*", ttlSeconds: 600 };

test("a byModel row keeps the keep-alive of its model on", () => {
  const c = cfg({ ttlSeconds: 300, keepalive: { enabled: true }, byModel: [ROW] });
  const p = resolveWarmPolicy(c, P, "gpt-6");
  assert.equal(p.active, true);
  assert.equal(p.keepaliveOwned, true);
});

test("the cache bar shows for a config with a TTL below an hour", () => {
  const policy = resolveWarmPolicy(cfg({ ttlSeconds: 300 }), P, "claude-opus-5-5");
  const T0 = 1_700_000_000_000;
  const src: CacheSource = {
    policy, now: T0, lastTouch: T0, stretchStartAt: T0, nextWarmAt: T0 + 270_000, spanEndAt: T0 + 570_000,
    warmsLeft: 2, warmsFresh: 2, tier: "half", running: false, downshifted: false, idleRung: null, enabled: true, symbols: "unicode",
  };
  assert.notEqual(cacheViewOf(src), null);
});

test("the doctor adds no line for a provider with a matching tier and an idle rung", () => {
  const policy = resolveWarmPolicy(cfg({ ttlSeconds: 3600, keepalive: { enabled: true } }), P, "m");
  const input = { provider: P, policy, promptCache: { short: 3600 }, retention: undefined, selfWarmMissed: false, hasIdleRung: true };
  assert.deepEqual(cacheDoctorLines(input), []);
});

test("keepalive.enabled false still switches the keep-alive off", () => {
  const p = resolveWarmPolicy(cfg({ ttlSeconds: 300, keepalive: { enabled: false } }), P, "m");
  assert.equal(p.keepaliveOwned, false);
  assert.equal(p.active, false);
  assert.equal(p.skip, "disabled");
});

const CUSTOM = "my-proxy";
const customCfg = (cache: Record<string, unknown>) => ({ providers: { [CUSTOM]: { cache } } });

test("a provider outside the built-in table keeps the keep-alive off without keepalive.enabled", () => {
  const p = resolveWarmPolicy(customCfg({ ttlSeconds: 300 }), CUSTOM, "m");
  assert.equal(p.keepaliveOwned, false);
  assert.equal(p.active, false);
  assert.equal(p.skip, "disabled");
});

test("a provider outside the built-in table is on with keepalive.enabled true", () => {
  const p = resolveWarmPolicy(customCfg({ ttlSeconds: 300, keepalive: { enabled: true } }), CUSTOM, "m");
  assert.equal(p.keepaliveOwned, true);
  assert.equal(p.active, true);
});

test("built-in providers stay on without the key and go off with keepalive.enabled false", () => {
  for (const [prov, model] of [["claude-bridge", "m"], ["github-copilot", "claude-sonnet-5-5"]] as const) {
    const on = resolveWarmPolicy({}, prov, model);
    assert.equal(on.keepaliveOwned, true, prov);
    const off = resolveWarmPolicy({ providers: { [prov]: { cache: { keepalive: { enabled: false } } } } }, prov, model);
    assert.equal(off.keepaliveOwned, false, prov);
    assert.equal(off.skip, "disabled");
  }
});

test("the idle-rung warning names keepalive.enabled for a provider outside the built-in table only", () => {
  const warn = (rungProvider: string) => {
    const lines = cacheDoctorLines({
      provider: P, policy: resolveWarmPolicy({}, P, "m"), promptCache: undefined, retention: undefined, selfWarmMissed: false, hasIdleRung: true,
      idleRung: { spec: `${rungProvider}/small`, provider: rungProvider, policy: resolveWarmPolicy({}, rungProvider, "small") },
    });
    return lines.find((l) => l.startsWith("WARN idle rung")) ?? "";
  };
  const custom = warn(CUSTOM);
  assert.match(custom, /^WARN idle rung my-proxy\/small: provider my-proxy has no cache entry \(ttl unknown\)/);
  assert.ok(custom.includes("set providers.my-proxy.cache.ttlSeconds and providers.my-proxy.cache.keepalive.enabled: true"), custom);
  const builtIn = warn("github-copilot");
  assert.match(builtIn, /^WARN idle rung github-copilot\/small: provider github-copilot has no cache entry/);
  assert.ok(builtIn.includes("set providers.github-copilot.cache.ttlSeconds (docs/ladder.md)"), builtIn);
  assert.ok(!builtIn.includes("keepalive.enabled"), builtIn);
});
