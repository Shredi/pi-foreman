import { test } from "node:test";
import assert from "node:assert/strict";
import { ChildLadder, childMaxTurns, climbCause, LadderState, ledgerLines, ledgerLinesOf, strongAbove } from "../ladder.ts";
import { isStrongModel, listOf } from "../modellist.ts";
import { choose, listed, plan } from "./_listlaunch.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const ROLES = {
  builder: listed("p/small:medium", "p/big:medium"),
  explorer: listed("p/small:low"),
};
const end = (runId: string, summary: string) => ({ runId, status: "completed", role: "builder", summary, resultPath: `/r/${runId}` });

test("strongAbove and childMaxTurns: role, then provider, then ladder, then the default", () => {
  const cfg = { roles: { builder: { strongAbove: 7, childMaxTurns: 3 } }, providers: { p: { strongAbove: 8, childMaxTurns: 4 } }, ladder: { strongAbove: 9, childMaxTurns: 5 } };
  assert.deepEqual([strongAbove(cfg, "p", "builder"), strongAbove(cfg, "p", "explorer"), strongAbove(cfg, "q", "explorer"), strongAbove({}, "p", "x")], [7, 8, 9, 100000]);
  assert.deepEqual([childMaxTurns(cfg, "p", "builder"), childMaxTurns(cfg, "p", "explorer"), childMaxTurns(cfg, "q", "x"), childMaxTurns({}, "p", "x")], [3, 4, 5, 60]);
});

test("child side: context above strongAbove on the bottom rung steers once with RUNG_UP: context", () => {
  const c = new ChildLadder({ bottom: true, strongAbove: 100, maxTurns: 60 });
  assert.equal(c.onUsage({ input: 1 }), null);
  assert.equal(c.onUsage({ input: 50, cacheRead: 40, cacheWrite: 10 }), null);
  const s = c.onUsage({ input: 50, cacheRead: 40, cacheWrite: 12 });
  assert.deepEqual([s?.trigger, s?.count, s?.rung], ["context", 102, "bottom"]);
  assert.match(s!.text, /first line is exactly: RUNG_UP: context/);
  assert.equal(c.onUsage({ input: 500 }), null);
  assert.equal(new ChildLadder({ bottom: false, strongAbove: 100 }).onUsage({ input: 500 }), null);
  assert.equal(new ChildLadder(undefined).onUsage({ input: 1e9 }), null);
});

test("child side: past childMaxTurns the bottom rung hands off (RUNG_UP: turns), the top rung reports", () => {
  const bottom = new ChildLadder({ bottom: true, maxTurns: 2 });
  assert.equal(bottom.onUsage({}), null);
  assert.equal(bottom.onUsage({}), null);
  const s = bottom.onUsage({});
  assert.deepEqual([s?.trigger, s?.count, s?.rung], ["turns", 3, "bottom"]);
  assert.match(s!.text, /RUNG_UP: turns/);
  assert.equal(bottom.onUsage({}), null);
  const top = new ChildLadder({ bottom: false, maxTurns: 1 });
  top.onUsage({});
  const t = top.onUsage({});
  assert.deepEqual([t?.trigger, t?.rung], ["turns", "top"]);
  assert.doesNotMatch(t!.text, /RUNG_UP/);
});

test("climbCause: RUNG_UP marker, STATUS: stuck, own checks failed", () => {
  assert.equal(climbCause("\nRUNG_UP: context\nDone: a"), "context");
  assert.equal(climbCause("RUNG_UP: turns"), "turns");
  assert.equal(climbCause("builder:\nRUNG_UP: context\nDone: x"), "context"); // run-end summary shape
  assert.equal(climbCause("Files changed: x\nSTATUS: stuck"), "stuck");
  assert.equal(climbCause("My own checks failed twice."), "checks_failed");
  assert.equal(climbCause("All done. Mentions RUNG_UP: later"), null);
});

test("a strong pick is free, while heavy and review FAIL propose a strong launch", () => {
  const l = new LadderState();
  const input = { agent: "builder", task: "t", model: "p/big:medium", reason: "the bug spans three crates" };
  const free = plan(input, ROLES, l);
  assert.deepEqual(free.climbs, []);
  assert.equal(free.picks.get(input)?.picked, "foreman");
  assert.equal("reason" in input, false);
  assert.equal(plan({ agent: "builder" }, ROLES, l, { tier: "heavy" }).climbs[0].reason, "heavy");
  assert.deepEqual(plan({ agent: "builder" }, ROLES, l).climbs, []);
});

test("a review_fail revision proposes strong, and a weak pick needs a reason", () => {
  const l = new LadderState();
  const opts = { reviewFailed: true };
  for (const model of [undefined, "p/big:medium"]) {
    assert.deepEqual(plan({ agent: "builder", model }, ROLES, l, opts).climbs.map((c) => [c.reason, c.from, c.to]), [["review_fail", "p/small:medium", "p/big:medium"]]);
  }
  assert.match(JSON.stringify(choose({ agent: "builder", model: "p/small:medium" }, ROLES, l, opts)), /model_below_floor/);
  assert.deepEqual(plan({ agent: "builder", model: "p/small:medium", reason: "One line." }, ROLES, l, opts).climbs, []);
  assert.deepEqual(plan({ agent: "builder" }, { builder: listed("p/small") }, l, opts).climbs, []);
});

test("a climb-eligible weak run proposes strong and its handoff is prepended once; rung_up is traced", () => {
  const l = new LadderState();
  l.onLaunch("c1", "builder", true);
  l.onLaunched("c1", "r1");
  assert.equal(l.onRunEnd(end("r1", "RUNG_UP: context\nDone: parser\nRemaining: tests\nFiles touched: a.rs"))?.cause, "context");
  const input: Record<string, unknown> = { agent: "builder", task: "Finish item 2." };
  const choices = plan(input, ROLES, l);
  const ledger = "# L\n- [x] 1. one\n- [ ] 2. two\n- [ ] 3. three\n";
  const recs = l.apply("retry", choices.climbs, (task) => ledgerLines(ledger, task));
  assert.deepEqual(recs, [{ event: "rung_up", role: "builder", from: "p/small:medium", to: "p/big:medium", reason: "context" }]);
  const task = input.task as string;
  assert.ok(task.startsWith("[pi-foreman rung-up handoff] The previous builder run r1 stopped (context)."));
  assert.ok(task.includes("Remaining: tests") && task.includes("Full result: /r/r1") && task.includes("- [ ] 2. two") && !task.includes("3. three"));
  assert.ok(task.endsWith("Finish item 2."));
  assert.equal(input.model, "p/big:medium");
  assert.deepEqual(plan({ agent: "builder", task: "t" }, ROLES, l).climbs, []);
  // A strong run that gets stuck still has a handoff, but no stronger entry.
  l.onLaunch("c2", "builder", false);
  l.onLaunched("c2", "r2");
  assert.equal(l.onRunEnd(end("r2", "STATUS: stuck"))?.strong, true);
});

test("live rung: single, tasks and parallel launches set the starting model of the next climb", async (t) => {
  const base = reviewAllowOpts();
  const a = await r11Rig(t, { default: "standard" }, { ...base, config: { providers: { fake: { roles: {
    builder: { model: ["fake/small:low", "fake/alternate:medium", "fake/big:high"] }, explorer: { model: "fake/look" },
  } } } } });
  for (const shape of ["single", "tasks", "parallel"]) {
    const b = { agent: "builder", task: "t", model: "fake/alternate:medium", risk: [] };
    const input = shape === "single" ? b : shape === "tasks" ? { tasks: [b] } : { chain: [{ parallel: [b] }] };
    assert.equal((await a.launch(input)).res, undefined);
    const risk = { agent: "builder", task: "t", risk: ["guard"] };
    const before = a.events("rung_up").length;
    assert.equal((await a.launch(risk)).res, undefined);
    assert.deepEqual(a.events("rung_up").slice(before).map((row) => [row.from, row.to]), [["fake/alternate:medium", "fake/big:high"]], shape);
  }
});

test("live rung: on the strong rung a climb is rung_top, not a stale rung_up from the bottom", () => {
  const l = new LadderState();
  l.onLaunch("c1", "builder", true);
  l.onLaunched("c1", "r1");
  l.onRunEnd(end("r1", "RUNG_UP: context\nDone: x"));
  const strong: Record<string, unknown> = { agent: "builder", task: "t" };
  const p1 = plan(strong, ROLES, l);
  assert.deepEqual(l.apply("retry", p1.climbs, () => []), [{ event: "rung_up", role: "builder", from: "p/small:medium", to: "p/big:medium", reason: "context" }]);
  l.live.set("builder", String(strong.model));
  const revision: Record<string, unknown> = { agent: "builder", task: "fix" };
  const p2 = plan(revision, ROLES, l, { reviewFailed: true });
  assert.deepEqual(l.apply("revision", p2.climbs, () => []), [{ event: "rung_top", role: "builder", model: "p/big:medium", reason: "review_fail" }]);
  assert.equal(revision.model, "p/big:medium"); // the launch proceeds unchanged
  assert.equal(isStrongModel(listOf(ROLES.builder), l.live.get("builder")!, new Map()), true); // finish gate: no climb_available, the valve applies
});

test("ledgerLines: named items, else the open ones; bounded handoff summary", () => {
  const ledger = "- [ ] 1. a\n```\n- [ ] 9. fenced\n```\n- [x] 2. b\n- [ ] 3. c\n";
  assert.deepEqual(ledgerLines(ledger, "do items 2 and 3"), ["- [x] 2. b", "- [ ] 3. c"]);
  assert.deepEqual(ledgerLines(ledger, "go"), ["- [ ] 1. a", "- [ ] 3. c"]);
  assert.deepEqual(ledgerLines(null, "go"), []);
  const l = new LadderState();
  l.onLaunch("c", "builder", true);
  l.onLaunched("c", "r");
  l.onRunEnd(end("r", `RUNG_UP: context\n${"x".repeat(9000)}`));
  const input: Record<string, unknown> = { agent: "builder", task: "t" };
  l.apply("retry", plan(input, ROLES, l).climbs, () => []);
  assert.ok((input.task as string).length < 8500 && (input.task as string).includes("cut at 8000 characters"));
});

test("ledgerLinesOf: empty ids returns open + closed in file order when <= 12, and prioritizes open before closed when > 12", () => {
  const few = "- [x] 1. done\n- [ ] 2. open\n- [x] V. verified\n";
  assert.deepEqual(ledgerLinesOf(few, []), { lines: ["- [x] 1. done", "- [ ] 2. open", "- [x] V. verified"], more: 0 });
  assert.deepEqual(ledgerLinesOf(few, [1, "v"]), { lines: ["- [x] 1. done", "- [x] V. verified"], more: 0 });
  const many = [
    ...Array.from({ length: 10 }, (_, i) => `- [x] ${i + 1}. d${i + 1}`),
    ...Array.from({ length: 5 }, (_, i) => `- [ ] ${i + 11}. o${i + 11}`),
  ].join("\n");
  const r = ledgerLinesOf(many, []);
  assert.equal(r.more, 3);
  assert.equal(r.lines.length, 12);
  assert.deepEqual(r.lines.slice(0, 5), ["- [ ] 11. o11", "- [ ] 12. o12", "- [ ] 13. o13", "- [ ] 14. o14", "- [ ] 15. o15"]);
  assert.deepEqual(r.lines.slice(5), Array.from({ length: 7 }, (_, i) => `- [x] ${i + 1}. d${i + 1}`));
});
