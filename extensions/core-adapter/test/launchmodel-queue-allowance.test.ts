import { test } from "node:test";
import assert from "node:assert/strict";
import { applyActiveLimit, activeLimitOf, applyLaunchTimeouts } from "../launchmodel.ts";

const MIN = 60_000;

function launch(agent: string, cfg: Record<string, unknown>, cap = 120): Record<string, unknown> {
  const input: Record<string, unknown> = { agent, task: "x" };
  applyLaunchTimeouts(input, cfg, 1800, cap);
  applyActiveLimit(input, cap);
  return input;
}

test("a builder launch gets its limit plus the cap as deadline, so queue wait has room", () => {
  const b60 = launch("builder", { builder: { timeoutMinutes: 60 } });
  assert.equal(b60.timeoutMs, 180 * MIN);
  assert.equal(activeLimitOf(b60), 60 * MIN);
  const b120 = launch("builder", { builder: { timeoutMinutes: 120 } });
  assert.equal(b120.timeoutMs, 240 * MIN);
  assert.equal(activeLimitOf(b120), 120 * MIN);
});

test("a lowered cap lowers the limit and the deadline: cap 30 + limit 30 = 60", () => {
  const b = launch("builder", { builder: { timeoutMinutes: 60 } }, 30);
  assert.equal(b.timeoutMs, 60 * MIN);
  assert.equal(activeLimitOf(b), 30 * MIN);
});

test("explorer and tasks launches keep their deadline", () => {
  const ex = launch("explorer", { explorer: { timeoutMinutes: 20 } });
  assert.equal(ex.timeoutMs, 20 * MIN);
  assert.equal(activeLimitOf(ex), undefined);
  const tasks: Record<string, unknown> = { tasks: [{ agent: "builder", task: "x" }] };
  applyLaunchTimeouts(tasks, { builder: { timeoutMinutes: 60 } }, 1800, 120);
  applyActiveLimit(tasks, 120);
  assert.equal(tasks.timeoutMs, 60 * MIN);
  assert.equal(activeLimitOf(tasks), undefined);
});
