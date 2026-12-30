import assert from "node:assert/strict";

export type GrowthRound = readonly [small: readonly number[], large: readonly number[]];

/** Waiting on a busy machine is not work. Use wall time on Windows, where the thread clock ticks at about 15.6 ms. */
export function workTimeMs(): number {
  if (process.platform === "win32") return performance.now();
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

/** At 4x the input, 8x the time is the geometric middle of linear (4x) and quadratic (16x). */
export function assertGrowth(measure: () => GrowthRound, { limit = 8, floorMs = 0 } = {}): {
  small: number; large: number; ratio: number; rounds: number;
} {
  let small = Infinity;
  let large = Infinity;
  let ratio = Infinity;
  for (let rounds = 1; rounds <= 3; rounds++) {
    const [a, b] = measure();
    small = Math.min(small, ...a);
    large = Math.min(large, ...b);
    ratio = large === 0 ? 0 : large / small;
    if (large <= floorMs || ratio < limit) return { small, large, ratio, rounds };
  }
  assert.fail(`growth after 3 rounds: ${small.toFixed(2)} ms to ${large.toFixed(2)} ms, ratio ${ratio.toFixed(2)}x (limit ${limit}x)`);
}
