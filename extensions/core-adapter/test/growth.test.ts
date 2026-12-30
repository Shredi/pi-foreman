import assert from "node:assert/strict";
import { test } from "node:test";
import { assertGrowth, type GrowthRound } from "./_growth.ts";

test("growth accepts linear times in one round", () => {
  let rounds = 0;
  assertGrowth(() => {
    rounds++;
    return [[20, 10], [50, 40]];
  });
  assert.equal(rounds, 1);
});

test("growth reports quadratic times after three rounds", () => {
  let rounds = 0;
  assert.throws(() => assertGrowth(() => {
    rounds++;
    return [[10], [160]];
  }), /10\.00 ms.*160\.00 ms.*16\.00x/);
  assert.equal(rounds, 3);
});

test("growth keeps the best time for each size across disturbed rounds", () => {
  const rounds: GrowthRound[] = [[[10], [100]], [[20], [40]]];
  const times = assertGrowth(() => rounds.shift()!);
  assert.deepEqual(times, { small: 10, large: 40, ratio: 4, rounds: 2 });
  assert.equal(rounds.length, 0);
});

test("growth accepts the floor and rejects equality at the ratio limit", () => {
  assert.doesNotThrow(() => assertGrowth(() => [[1], [50]], { floorMs: 50 }));
  assert.throws(() => assertGrowth(() => [[1], [8]]), /8\.00x/);
  assert.throws(() => assertGrowth(() => [[10], [50]], { limit: 5 }), /5\.00x/);
});

test("growth defines the ratio for zero clock samples without rounding fractions", () => {
  assert.deepEqual(assertGrowth(() => [[0], [0]]), { small: 0, large: 0, ratio: 0, rounds: 1 });
  assert.throws(() => assertGrowth(() => [[0], [0.125]]), /Infinityx/);
  assert.equal(assertGrowth(() => [[0.125], [0.5]]).ratio, 4);
});
