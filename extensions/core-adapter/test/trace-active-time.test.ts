import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeTrace } from "../trace.ts";

test("the active-limit and launch-timeout numbers survive sanitizeTrace", () => {
  const r = sanitizeTrace({ event: "active_limit_reached", limit_ms: 1, active_ms: 2, queue_wait_ms: 3, test_ms: 4 }) as Record<string, unknown>;
  assert.deepEqual([r.limit_ms, r.active_ms, r.queue_wait_ms, r.test_ms], [1, 2, 3, 4]);
  const t = sanitizeTrace({ event: "launch_timeout", role: "reviewer", requested_ms: 5, written_ms: 6, reason: "cap" }) as Record<string, unknown>;
  assert.deepEqual([t.requested_ms, t.written_ms], [5, 6]);
});
