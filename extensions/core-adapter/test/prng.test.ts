import { test } from "node:test";
import assert from "node:assert/strict";
import { mulberry32, shrinkList } from "./_prng.ts";
import * as gateGen from "./_gate-gen.ts";

test("the same seed gives the same sequence, another seed another one", () => {
  const take = (seed: number) => { const r = mulberry32(seed); return Array.from({ length: 8 }, () => r()); };
  assert.deepEqual(take(5), take(5));
  assert.notDeepEqual(take(5), take(6));
  assert.ok(take(5).every((x) => x >= 0 && x < 1));
});

test("_gate-gen.ts re-exports the same mulberry32", () => {
  assert.equal(gateGen.mulberry32, mulberry32);
});

test("shrinkList returns a smaller failing input and keeps one that cannot shrink", () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8];
  const small = shrinkList(items, (c) => c.includes(3) && c.includes(6));
  assert.deepEqual(small, [3, 6]);
  assert.deepEqual(shrinkList([9], () => true), [9]);
  assert.deepEqual(shrinkList(items, () => false), items);
});

test("shrinkList never returns an input the validity check rejects", () => {
  const small = shrinkList([1, 2, 3, 4], (c) => c.length >= 1, (c) => c.length >= 2);
  assert.equal(small.length, 2);
});
