// Seeded random source and list shrinker shared by the test generators (_gate-gen.ts, _fuzz-gen.ts).

export function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Drop one item at a time while the case still fails (and stays `valid`), to a fixed point; a single item is never dropped. */
export function shrinkList<T>(items: readonly T[], fails: (c: readonly T[]) => boolean, valid: (c: readonly T[]) => boolean = () => true): readonly T[] {
  for (let i = 0; i < items.length && items.length > 1; i++) {
    const shorter = items.filter((_, j) => j !== i);
    if (valid(shorter) && fails(shorter)) return shrinkList(shorter, fails, valid);
  }
  return items;
}
