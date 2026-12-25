import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveCachePolicy } from "../cachepolicy.ts";

const withCache = (provider: string, cache: unknown) => ({ providers: { [provider]: { cache } } });

test("bridge defaults", () => {
  const p = resolveCachePolicy({}, "claude-bridge");
  assert.deepEqual(p, { active: true, ttlSeconds: 300, warmCompact: true });
});

test("copilot is token-billed; without a model there is no TTL", () => {
  const p = resolveCachePolicy({}, "github-copilot");
  assert.equal(p.active, false);
  assert.equal(p.skip, "ttl_unknown");
});

test("unknown provider, missing provider and junk config give no_entry", () => {
  assert.equal(resolveCachePolicy({}, "other").skip, "no_entry");
  assert.equal(resolveCachePolicy(null, undefined).skip, "no_entry");
  assert.equal(resolveCachePolicy({ providers: { other: { cache: 5 } } }, "other").skip, "no_entry");
});

test("long ttl, unknown ttl and disabled", () => {
  assert.equal(resolveCachePolicy(withCache("x", { ttlSeconds: 3600 }), "x").skip, "ttl_long");
  assert.equal(resolveCachePolicy(withCache("x", { warmCompact: true }), "x").skip, "ttl_unknown");
  assert.equal(resolveCachePolicy(withCache("x", { ttlSeconds: null }), "x").skip, "ttl_unknown");
  const off = resolveCachePolicy(withCache("claude-bridge", { keepalive: { enabled: false } }), "claude-bridge");
  assert.deepEqual([off.active, off.skip], [false, "disabled"]);
});

test("warmCompact override", () => {
  assert.equal(resolveCachePolicy(withCache("claude-bridge", { warmCompact: false }), "claude-bridge").warmCompact, false);
});

test("config overrides the built-in ttl; enabled true on a long ttl still skips", () => {
  const p = resolveCachePolicy(withCache("claude-bridge", { ttlSeconds: 600 }), "claude-bridge");
  assert.deepEqual([p.active, p.ttlSeconds], [true, 600]);
  assert.equal(resolveCachePolicy(withCache("claude-bridge", { ttlSeconds: 3600, keepalive: { enabled: true } }), "claude-bridge").skip, "ttl_long");
});

test("the claude-bridge preset equals the built-in entry", () => {
  const preset = JSON.parse(readFileSync(new URL("../../../config/presets/claude-bridge.json", import.meta.url), "utf8"));
  const c = preset.providers["claude-bridge"].cache;
  assert.equal("ttlSeconds" in c, false); // it would shadow the derived bridge TTL
  assert.equal(c.keepalive.enabled, true); // round 32: self-warm keeps the 1 h cache warm
  assert.equal(resolveCachePolicy(preset, "claude-bridge", "claude-sonnet-5-5", 3600).ttlSeconds, 3600);
});
