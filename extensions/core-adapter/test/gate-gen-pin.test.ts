// Pins the seeded output of _gate-gen.ts (the permission-gate sweep draws from it): moving mulberry32 into _prng.ts must not change a single chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CONSTRUCTS, WRAPS, buildCommand, chainNames, mulberry32, sampleChains, shrink, validChain } from "./_gate-gen.ts";

test("sampleChains output for fixed seeds is byte-identical", () => {
  const out: string[][][] = [];
  for (const seed of [1, 2, 3, 7, 101]) for (const depth of [1, 2, 3]) out.push(sampleChains(seed, depth, 12, WRAPS, CONSTRUCTS).map(chainNames));
  assert.equal(createHash("sha256").update(JSON.stringify(out)).digest("hex"), "1b500b1fac5ea83ed43ff26021b21af01e31628ef89835d332f6bd6bd066baad");
  assert.deepEqual(out[4][0], ["rebind", "case"]);
});

test("mulberry32 values for a fixed seed are unchanged", () => {
  const r = mulberry32(42);
  assert.deepEqual([r(), r(), r()], [0.6011037519201636, 0.44829055899754167, 0.8524657934904099]);
});

test("shrink drops constructs while the case still fails and stays valid", () => {
  const chain = sampleChains(1, 3, 1, WRAPS, WRAPS)[0];
  const marker = chain[0];
  const small = shrink(chain, (c) => c.includes(marker));
  assert.ok(small.length >= 1 && small.length <= chain.length && small.includes(marker) && validChain(small));
  assert.equal(typeof buildCommand(small, "x"), "string");
});
