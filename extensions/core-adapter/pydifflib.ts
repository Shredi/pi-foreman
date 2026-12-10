// `difflib.get_close_matches(word, possibilities, 1)` as CPython 3.15 argparse uses it for "maybe you meant" (step 02 of the ts move): SequenceMatcher's
// matching blocks and ratio over code points, the 0.6 cutoff, the best (ratio, text) pair. The quick-ratio filters of the original only prune, so they are left out.
// Pure functions, no I/O. Temporary migration code with the ledger port.

/** The sum of the sizes of the matching blocks of `a` against `b` (`SequenceMatcher(None, a, b).get_matching_blocks()`), with autojunk for `b` of 200 or more. */
function matchedSize(a: string[], b: string[]): number {
  const b2j = new Map<string, number[]>();
  b.forEach((ch, j) => {
    const l = b2j.get(ch);
    if (l) l.push(j);
    else b2j.set(ch, [j]);
  });
  const n = b.length;
  if (n >= 200) {
    const ntest = Math.floor(n / 100) + 1;
    for (const [ch, l] of [...b2j]) if (l.length > ntest) b2j.delete(ch);
  }
  const longest = (alo: number, ahi: number, blo: number, bhi: number): [number, number, number] => {
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      for (const j of b2j.get(a[i]!) ?? []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        next.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = next;
    }
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--;
      bestj--;
      bestsize++;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
    return [besti, bestj, bestsize];
  };
  let total = 0;
  const queue: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    const [i, j, k] = longest(alo, ahi, blo, bhi);
    if (k > 0) {
      total += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return total;
}

/** `SequenceMatcher(None, x, word).ratio()` (x is the possibility, word the target: `set_seq2(word)`, `set_seq1(x)`). */
export function ratio(x: string, word: string): number {
  const a = Array.from(x);
  const b = Array.from(word);
  const length = a.length + b.length;
  return length === 0 ? 1 : (2 * matchedSize(a, b)) / length;
}

/** `get_close_matches(word, possibilities, n=1, cutoff=0.6)`: the best match or null (ties go to the larger text, like `heapq.nlargest` on (score, text)). */
export function closestMatch(word: string, possibilities: string[], cutoff = 0.6): string | null {
  let best: [number, string] | null = null;
  for (const x of possibilities) {
    const score = ratio(x, word);
    if (score < cutoff) continue;
    if (best === null || score > best[0] || (score === best[0] && x > best[1])) best = [score, x];
  }
  return best === null ? null : best[1];
}
