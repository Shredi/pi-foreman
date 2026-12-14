// Reviews and revisions have no count cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { world } from "./_r46world.ts";
import { codeReview } from "./_loopstop.ts";
const standard = { ceremony: { default: "standard" } };

test("no count refuses: more than 3 reviews and more than 2 revision rounds in one prompt run through", async (t) => {
  const w = world(t, standard);
  const a = await w.adapter("startup");
  for (let i = 1; i <= 6; i++) {
    assert.equal(await codeReview(a, `${i}. FAIL: finding ${i}\nOverall verdict: FAIL`, i), null, `review ${i}`);
    assert.equal(await a.launch("builder"), undefined, `builder ${i}`);
  }
  const trace = await w.traceEvents();
  assert.equal(trace.filter((r) => r.event === "launch_refused").length, 0);
});
