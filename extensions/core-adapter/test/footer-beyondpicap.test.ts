// The footer warm projection at TTL >= 3600.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cacheViewOf, type CacheSource } from "../footer.ts";
import { resolveWarmPolicy } from "../cachepolicy.ts";

const NOW = 2_000_000_000_000;
const TTL = 3600;

function view() {
  const policy = resolveWarmPolicy({ providers: { p: { cache: { ttlSeconds: TTL, keepalive: { enabled: true } } } } }, "p");
  const src: CacheSource = {
    policy,
    now: NOW,
    lastTouch: NOW - 60_000,
    stretchStartAt: NOW - 60_000,
    nextWarmAt: NOW + 60_000,
    spanEndAt: NOW + 3 * 0.9 * TTL * 1000,
    warmsLeft: 3,
    tier: "half",
    running: false,
    downshifted: false,
    idleRung: null,
    enabled: true,
    symbols: "unicode",
  };
  return cacheViewOf(src);
}

test("TTL 3600: the footer shows the warms and the tier", () => {
  const got = view();
  assert.equal(got?.warms?.count, 3);
  assert.equal(got?.warms?.tier, "half");
});
