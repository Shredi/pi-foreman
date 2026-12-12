import { test } from "node:test";
import assert from "node:assert/strict";
import { applyActiveLimit, activeLimitOf, activeLimitLaunchNotice, applyLaunchTimeouts, groupLimitOf } from "../launchmodel.ts";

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
});

test("a tasks launch with a builder entry gets its limit plus the cap; it records a group limit and no active limit", () => {
  const tasks: Record<string, unknown> = { tasks: [{ agent: "builder", task: "x" }, { agent: "explorer", task: "y" }] };
  applyLaunchTimeouts(tasks, { builder: { timeoutMinutes: 60 }, explorer: { timeoutMinutes: 20 } }, 1800, 120);
  applyActiveLimit(tasks, 120);
  assert.equal(tasks.timeoutMs, 180 * MIN);
  assert.equal(activeLimitOf(tasks), undefined);
  assert.equal(groupLimitOf(tasks), 60 * MIN);
  assert.match(activeLimitLaunchNotice(tasks, 120)!, /^pi-foreman: tasks run ends after 180 min \(limit 60 min plus 120 min room for test time; group helpers have no active-time check\)\.$/);
});

test("a chain with a reviewer in a parallel step gets sum plus the cap; an explorer-only group is unchanged", () => {
  const cfg = { reviewer: { timeoutMinutes: 60 }, builder: { timeoutMinutes: 30 }, explorer: { timeoutMinutes: 20 } };
  const chain: Record<string, unknown> = { chain: [{ agent: "builder", task: "x" }, { parallel: [{ agent: "reviewer", task: "y" }, { agent: "explorer", task: "z" }] }] };
  applyLaunchTimeouts(chain, cfg, 1800, 120);
  applyActiveLimit(chain, 120);
  assert.equal(chain.timeoutMs, (90 + 120) * MIN);
  assert.equal(groupLimitOf(chain), 90 * MIN);
  const ex: Record<string, unknown> = { tasks: [{ agent: "explorer", task: "x" }] };
  applyLaunchTimeouts(ex, cfg, 1800, 120);
  applyActiveLimit(ex, 120);
  assert.equal(ex.timeoutMs, 20 * MIN);
  assert.equal(groupLimitOf(ex), undefined);
  assert.equal(activeLimitLaunchNotice(ex, 120), undefined);
});

test("a single builder launch notice names the limit, the rule and the hard end", () => {
  const b = launch("builder", { builder: { timeoutMinutes: 60 } });
  assert.equal(activeLimitLaunchNotice(b, 120), "pi-foreman: builder time limit 60 min of active time (test queue and test runs not counted); hard end after 180 min.");
});
