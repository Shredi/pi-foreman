import test from "node:test";
import assert from "node:assert/strict";
import { stripStale } from "./model.js";

const at = 1_800_000_000_000;
const rec = (okAt) => ({ ok: true, okAt });

test("stripStale: fresh data up to 20 s is not stale, older data says the age in s, m, h", () => {
  assert.equal(stripStale(rec(at), at + 19_000), "");
  assert.equal(stripStale(rec(at), at + 20_000), "");
  assert.equal(stripStale(rec(at), at + 21_000), "stale 21s");
  assert.equal(stripStale(rec(at), at + 5 * 60_000), "stale 5m");
  assert.equal(stripStale(rec(at), at + 2 * 3600_000), "stale 2h");
});

test("stripStale: a record without okAt, a failed one or none is never stale", () => {
  assert.equal(stripStale({ ok: true }, at + 3600_000), "");
  assert.equal(stripStale({ ok: false, okAt: at }, at + 3600_000), "");
  assert.equal(stripStale(undefined, at), "");
});
