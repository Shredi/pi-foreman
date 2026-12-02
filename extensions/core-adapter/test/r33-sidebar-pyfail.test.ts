// D292: Python fails or runs slowly after one good run. The stamp and the cached re-send must stop TTL_MS after the last good answer (the daemon takes the pane over);
// a slow run keeps the report gap below the token lifetime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SidebarLive, TTL_MS, REPUSH_MS } from "../sidebarlive.ts";
import { replay } from "./_sidebar-replay.ts";

const FAILS: [string, number, string | undefined][] = [
  ["a hang that ends empty at the 10 s timeout", 10_000, undefined],
  ["a hang that ends empty at the 30 s timeout", 30_000, ""],
  ["unparsable output", 20, "not json"],
  ["a JSON null", 20, "null"],
];

for (const [name, ms, out] of FAILS) {
  test(`Python gives ${name} after one good run: no stamp and no re-send later than the last good answer + TTL, spawns at most the 5 s retry plus the fallback push`, async () => {
    const { counts } = await replay(SidebarLive, { sessions: 5, working: 0, seconds: 120, pythonAt: (n) => (n === 1 ? undefined : { ms, out }) });
    for (const [i, c] of counts.entries()) {
      const good = c.at[0]!; // the one good answer was reported at its start (+ the 20 ms run)
      assert.ok(c.stampAt.length > 0, `session ${i}: no stamp at all`);
      const lastStamp = Math.max(...c.stampAt);
      const lastReport = Math.max(...c.at);
      assert.ok(lastStamp <= good + TTL_MS + 100, `session ${i}: a stamp ${lastStamp - good} ms after the last good answer`);
      assert.ok(lastReport <= good + REPUSH_MS + 100, `session ${i}: a report ${lastReport - good} ms after the last good answer`);
      assert.ok(c.spawns <= 2 * Math.ceil(120_000 / 5000) + 3, `session ${i}: ${c.spawns} spawns in 2 min`);
    }
  });
}

for (const slow of [5000, 8000, 9900]) {
  test(`one slow Python run (${slow} ms) among quick ones: report gap stays below the token lifetime, never two runs at once`, async () => {
    const { counts } = await replay(SidebarLive, { sessions: 5, working: 0, seconds: 120, pythonAt: (n) => (n % 2 === 0 ? { ms: slow, out: JSON.stringify({ tokens: { fm_hd: "⏸ job", fm_meta: "d0" }, fm_hd_tpl: null, stamp: "/s", pane: "w1:p0" }) } : undefined) });
    for (const [i, c] of counts.entries()) {
      const gaps = c.at.slice(1).map((t, k) => t - c.at[k]!);
      const max = Math.max(...gaps);
      assert.ok(max < TTL_MS, `session ${i}: largest report gap ${max} ms with a ${slow} ms run`);
      const sg = c.stampAt.slice(1).map((t, k) => t - c.stampAt[k]!);
      assert.ok(Math.max(...sg) < TTL_MS, `session ${i}: largest stamp gap ${Math.max(...sg)} ms`);
      assert.ok(c.maxRunning <= 1, `session ${i}: ${c.maxRunning} runs at once`);
    }
  });
}

test("unparsable output from an event-started run while the cached answer is still valid: the cache is dropped, so no stamp and no re-send of the old row follow", async () => {
  const { counts } = await replay(SidebarLive, { sessions: 3, working: 0, seconds: 40, requestAt: [2], pythonAt: (n) => (n === 1 ? undefined : { ms: 20, out: "not json" }) });
  for (const [i, c] of counts.entries()) {
    const garbageAt = 1_000_000 + 2000 + 20; // the request at 2 s starts the run, which answers 20 ms later
    assert.equal(c.spawns >= 2, true, `session ${i}: the event never started a run`);
    assert.ok(c.stampAt.length > 0, `session ${i}: no stamp from the good answer`);
    assert.ok(Math.max(...c.stampAt) <= garbageAt, `session ${i}: a stamp ${Math.max(...c.stampAt) - garbageAt} ms after the garbage, from the cache`);
    assert.ok(Math.max(...c.at) <= garbageAt, `session ${i}: a re-send ${Math.max(...c.at) - garbageAt} ms after the garbage, of the old row`);
  }
});
