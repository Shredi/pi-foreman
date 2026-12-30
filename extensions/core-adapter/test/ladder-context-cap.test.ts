// D70: builders have no coded read budget (a configured one says "write the code"), and ladder.contextCap makes a child stop and hand off at an
// absolute context size; a strong handoff proposes the last list entry on the next launch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChildReads, childReadLimits } from "../childreads.ts";
import { ChildLadder, contextCap, LadderState, climbHint } from "../ladder.ts";
import { choose, listed, plan } from "./_listlaunch.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";
import type { Json } from "../config.ts";
import { bindLaunch, readBinding, recordUsageLaunch, BINDINGS_ENV } from "../usage.ts";

const ROLES = {
  builder: listed("p/small:medium", "p/big:medium"),
  explorer: listed("p/small:low"),
};
const SINGLE = { builder: listed("p/small:medium") };
const CAP_REPORT = "RUNG_UP: context\nDone: parser\nRemaining: tests\nFiles touched: a.rs";
const end = (runId: string, summary: string, extra: Record<string, unknown> = {}) => ({ runId, status: "completed", role: "builder", summary, resultPath: `/r/${runId}`, ...extra });

/** A top-rung (strong model) single launch of `role` that ended with `summary`. */
function topRun(l: LadderState, runId: string, summary: string, extra: Record<string, unknown> = {}, bottom = false): void {
  l.live.set("builder", bottom ? "p/small:medium" : "p/big:medium");
  l.onLaunch(`call-${runId}`, "builder", bottom);
  l.onLaunched(`call-${runId}`, runId);
  l.onRunEnd(end(runId, summary, extra));
}
const relaunch = (extra: Record<string, unknown> = {}): Json => ({ agent: "builder", task: "item 2 again", ...extra });
const noop = () => [] as string[];

// ------------------------------------------------------------------ read budget

test("builder read budget: none by default, a configured one keeps working", () => {
  assert.equal(childReadLimits({}, "builder"), null);
  assert.equal(childReadLimits({ ceremony: { childReads: { reviewer: { warn: 15, deny: 30 } } } }, "builder"), null);
  assert.deepEqual(childReadLimits({ ceremony: { childReads: { builder: { warn: 2, deny: 3 } } } }, "builder"), { warn: 2, deny: 3 });
});

test("builder budget texts say write the code, never return the report; reviewer texts are unchanged", () => {
  const b = new ChildReads();
  const lim = { warn: 1, deny: 2, role: "builder" };
  const warn = b.check("read", "1", {}, lim);
  assert.equal(warn.kind, "warn");
  const warnText = (warn as { text: string }).text;
  assert.match(warnText, /write the code now/);
  assert.match(warnText, /1 of 2 read calls/);
  b.check("read", "2", {}, lim);
  const deny = b.check("read", "3", {}, lim);
  assert.equal(deny.kind, "deny");
  const reason = (deny as { reason: string }).reason;
  assert.match(reason, /\[child_read_budget_exceeded\]/);
  assert.match(reason, /Make your edits now/);
  assert.match(reason, /STATUS: stuck/);
  for (const text of [warnText, reason]) assert.doesNotMatch(text, /return your report/i);
  const r = new ChildReads();
  const rl = { warn: 1, deny: 1, role: "reviewer" };
  assert.match((r.check("read", "1", {}, rl) as { text: string }).text, /Continue the task/);
  assert.match((r.check("read", "2", {}, rl) as { reason: string }).reason, /return your report now with what you have/);
  const plain = new ChildReads();
  assert.match((plain.check("read", "1", {}, { warn: 1, deny: 1 }) as { text: string }).text, /Continue the task/);
});

// ------------------------------------------------------------------ cap lookup and child side

test("contextCap: ladder.contextCap.<role>, builder 250000 by default, 0 = off, other roles none", () => {
  assert.deepEqual([contextCap({}, "builder"), contextCap({}, "explorer"), contextCap({}, "reviewer")], [250000, 0, 0]);
  const cfg = { ladder: { contextCap: { builder: 0, explorer: 90000, reviewer: -5 } } };
  assert.deepEqual([contextCap(cfg, "builder"), contextCap(cfg, "explorer"), contextCap(cfg, "reviewer")], [0, 90000, 0]);
});

for (const bottom of [true, false]) {
  test(`child side: steers once at the cap, not below it, on the ${bottom ? "bottom" : "top"} rung`, () => {
    const c = new ChildLadder({ bottom, contextCap: 1000, maxTurns: 60 });
    assert.equal(c.onUsage({ input: 400, cacheRead: 599 }), null, "999 is below the cap");
    const s = c.onUsage({ input: 400, cacheRead: 500, cacheWrite: 100 });
    assert.deepEqual([s?.trigger, s?.count, s?.cap, s?.rung], ["context", 1000, 1000, bottom ? "bottom" : "top"]);
    assert.match(s!.text, /first line is exactly: RUNG_UP: context/);
    assert.match(s!.text, /Done: <what is finished>; Remaining: <what is left>; Files touched: <paths>/);
    assert.equal(s!.text.trimEnd().split("\n").at(-1), "The foreman relaunches a fresh run with your report.");
    assert.equal(c.onUsage({ input: 5000 }), null, "once");
  });
}

test("child side: the growth steer comes first on the bottom rung; the cap comes before the turn limit; no cap, no steer", () => {
  const grow = new ChildLadder({ bottom: true, strongAbove: 100, contextCap: 150, maxTurns: 1 });
  grow.onUsage({ input: 10 });
  assert.equal(grow.onUsage({ input: 200 })?.cap, undefined, "growth over strongAbove");
  const both = new ChildLadder({ bottom: false, contextCap: 150, maxTurns: 1 });
  both.onUsage({ input: 10 });
  const s = both.onUsage({ input: 200 });
  assert.deepEqual([s?.trigger, s?.cap], ["context", 150], "turn 2 is past maxTurns 1, the cap wins");
  assert.equal(new ChildLadder({ bottom: true }).onUsage({ input: 1e9 }), null);
  assert.equal(new ChildLadder({ bottom: true, contextCap: 0 }).onUsage({ input: 1e9 }), null);
});

test("binding: contextCap round-trips through the launch binding and the child's ChildLadder steers at it", () => {
  const b = recordUsageLaunch(new Map(), { foremanSession: "s", workspace: "/w", role: "builder", model: null, ladder: { bottom: false, maxTurns: 100, contextCap: 777 } });
  const input: Record<string, unknown> = {};
  bindLaunch(input, b);
  const back = readBinding({ [BINDINGS_ENV]: JSON.stringify(input.extensionBindings) });
  assert.equal(back?.ladder?.contextCap, 777);
  assert.equal(back?.ladder?.bottom, false);
  const child = new ChildLadder(back?.ladder);
  assert.equal(child.onUsage({ input: 776 }), null);
  assert.equal(child.onUsage({ input: 777 })?.cap, 777);
  const bad = readBinding({ [BINDINGS_ENV]: JSON.stringify({ "pi-foreman/1": { foremanSession: "s", role: "builder", launchId: "l", ladder: { contextCap: -4, bottom: true } } }) });
  assert.equal(bad?.ladder?.contextCap, undefined);
});

// ------------------------------------------------------------------ foreman side

test("strong context, stuck and turns become handoffs, but policy block and repeat refusal do not", () => {
  const l = new LadderState();
  topRun(l, "t1", CAP_REPORT);
  assert.deepEqual([l.eligible.get("builder")?.runId, l.eligible.get("builder")?.strong], ["t1", true]);
  topRun(l, "t2", "STATUS: stuck\nneed a decision");
  assert.equal(l.eligible.get("builder")?.runId, "t2");
  topRun(l, "t3", "RUNG_UP: turns\nDone: x");
  assert.equal(l.eligible.get("builder")?.runId, "t3");
  const other = new LadderState();
  topRun(other, "t4", CAP_REPORT, { policyBlock: true });
  topRun(other, "t5", CAP_REPORT, { repeatRefusal: true });
  assert.equal(other.eligible.size, 0);
  topRun(other, "b1", CAP_REPORT, {}, true);
  assert.deepEqual([other.eligible.get("builder")?.runId, other.eligible.get("builder")?.strong], ["b1", undefined]);
});

test("the next single launch proposes strong, prepends the context report once and traces rung_top", () => {
  const l = new LadderState();
  topRun(l, "t1", CAP_REPORT);
  const input = relaunch();
  const p = plan(input, ROLES, l);
  assert.equal(input.model, "p/big:medium");
  assert.equal(p.climbs.length, 1);
  assert.deepEqual([p.climbs[0].reason, p.climbs[0].top, p.climbs[0].handoff?.runId, p.climbs[0].from, p.climbs[0].to], ["context", true, "t1", "p/big:medium", "p/big:medium"]);
  assert.equal(l.eligible.size, 1, "plan alone keeps it pending");
  const traces = l.apply("retry", p.climbs, () => ["- [ ] 2. the item"]);
  assert.deepEqual(traces, [{ event: "rung_top", role: "builder", model: "p/big:medium", reason: "context" }]);
  assert.match(String(input.task), /^\[pi-foreman rung-up handoff\] The previous builder run t1 stopped \(context\)/);
  assert.match(String(input.task), /Done: parser/);
  assert.match(String(input.task), /- \[ \] 2\. the item/);
  assert.match(String(input.task), /item 2 again$/);
  assert.equal(l.eligible.size, 0, "taken");
  const again = relaunch({ model: "p/big:medium" });
  const p2 = plan(again, ROLES, l);
  assert.equal(p2.climbs[0]?.handoff, undefined);
  l.apply("next", p2.climbs, noop);
  assert.doesNotMatch(String(again.task), /rung-up handoff/);
});

test("with a one-entry list the only model gets the context handoff", () => {
  const l = new LadderState();
  topRun(l, "t1", CAP_REPORT);
  l.live.set("builder", "p/small:medium");
  const input = relaunch();
  l.apply("retry", plan(input, SINGLE, l).climbs, noop);
  assert.equal(input.model, "p/small:medium");
  assert.match(String(input.task), /rung-up handoff/);
  assert.equal(l.eligible.size, 0);
  const fresh = new LadderState();
  topRun(fresh, "t2", CAP_REPORT);
  const bare = relaunch();
  plan(bare, SINGLE, fresh);
  assert.equal(bare.model, "p/small:medium");
});

for (const bottom of [true, false]) for (const shape of ["tasks", "chain", "parallel"] as const) {
  test(`${shape}: every builder gets the ${bottom ? "weak" : "strong"} handoff, consumed once`, () => {
    const l = new LadderState();
    topRun(l, "t1", CAP_REPORT, {}, bottom);
    const group = (...entries: Json[]) => shape === "parallel" ? { chain: [{ parallel: entries }] } : { [shape]: entries };
    const rejectedFirst = relaunch();
    const refused = choose(group(rejectedFirst, relaunch({ model: "p/small:medium" })), ROLES, l);
    assert.ok("code" in refused && refused.code === "model_below_floor");
    assert.equal(rejectedFirst.task, "item 2 again");
    const explorer = { agent: "explorer", task: "Explore" };
    assert.deepEqual(l.apply("other-role", plan(explorer, ROLES, l).climbs, noop), []);
    assert.equal(l.eligible.get("builder")?.runId, "t1");
    const first = relaunch(), second = relaunch({ task: "item 3 again" });
    const p = plan(group(first, second, explorer), ROLES, l);
    assert.equal(p.climbs.filter((c) => c.handoff).length, 2);
    assert.equal(first.model, "p/big:medium");
    assert.equal(second.model, "p/big:medium");
    assert.equal(p.notices.filter((n) => /no stronger entry/.test(n)).length, bottom ? 0 : 1);
    const row = bottom ? { event: "rung_up", role: "builder", from: "p/small:medium", to: "p/big:medium", reason: "context" }
      : { event: "rung_top", role: "builder", model: "p/big:medium", reason: "context" };
    assert.deepEqual(l.apply("group", p.climbs, noop), [row, row]);
    assert.match(String(first.task), /^\[pi-foreman rung-up handoff\][\s\S]*Done: parser[\s\S]*item 2 again$/);
    assert.match(String(second.task), /^\[pi-foreman rung-up handoff\][\s\S]*Done: parser[\s\S]*item 3 again$/);
    assert.equal(explorer.task, "Explore");
    assert.equal(l.eligible.size, 0);
    assert.deepEqual(l.apply("next-group", plan(group(relaunch(), relaunch()), ROLES, l).climbs, noop), []);
  });
}

test("the adapter hands a strong context report to both parallel builders and gives one notice", async (t) => {
  const a = await r11Rig(t, { default: "standard" }, { ...reviewAllowOpts(), config: { providers: { fake: { roles: {
    builder: { model: ["fake/small", "fake/big"] },
  } } } } });
  const source = relaunch({ model: "fake/big" });
  const started = await a.launch(source);
  assert.equal(started.res, undefined, started.res?.reason);
  await a.started(started.id, source, "group-source");
  a.end({ ...end("group-source", CAP_REPORT), agent: "builder", success: true });

  const parallel = [relaunch(), relaunch({ task: "item 3 again" })];
  const input = { chain: [{ parallel }] };
  const group = await a.launch(input);
  assert.equal(group.res, undefined, group.res?.reason);
  for (const entry of parallel) {
    assert.equal(entry.model, "fake/big");
    assert.match(String(entry.task), /^\[pi-foreman rung-up handoff\] The previous builder run group-source stopped \(context\)/);
  }
  assert.deepEqual(a.events("rung_top").map(({ role, model, reason }) => [role, model, reason]), [
    ["builder", "fake/big", "context"], ["builder", "fake/big", "context"],
  ]);
  const result = await a.fire("tool_result", { toolName: "subagent", toolCallId: group.id, input, details: {}, content: [{ type: "text", text: "started" }], isError: false }) as { content?: { text: string }[] } | undefined;
  assert.equal(result?.content?.filter(({ text }) => /no stronger entry exists for builder/.test(text)).length, 1);
});

test("the launch-result line names the relaunch", () => {
  const l = new LadderState();
  topRun(l, "t1", CAP_REPORT);
  assert.match(climbHint(l.eligible.get("builder")!), /run t1 \(builder\) ended climb-eligible \(context\).*Relaunch it without a model field.*prepends this run's report.*No stronger entry exists\./);
});
