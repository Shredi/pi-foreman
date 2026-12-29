// D5/D6/D9: a FAIL revision proposes strong; a weak listed entry needs a reason and a trial must meet the floor.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Json } from "../config.ts";
import { resolveAll } from "../configload.ts";
import { LadderState } from "../ladder.ts";
import { plan } from "./_listlaunch.ts";
import { ranksOf } from "../ranks.ts";
import { mk, plain } from "./_configtwin.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const FAIL = "Overall verdict: FAIL\n1. the parser drops the last line\n";
const PASS = "Overall verdict: PASS\n";

const ROLES = {
  explorer: { model: "fake/explorer" },
  reviewer: { model: "fake/reviewer" },
  builder: {
    model: ["fake/builder:low", "fake/above:high", "fake/strong:high"],
  },
};

const RANKS_FAKE = [
  { match: "foreman", tier: 0 },
  { match: "above", tier: 0 },
  { match: "mid", tier: 1 },
  { match: "strong", tier: 1 },
  { match: "lower", tier: 2 },
  { match: "builder", tier: 2 },
  { match: "reviewer", tier: 2 },
  { match: "explorer", tier: 2 },
];

const RANKS_OTHER = [{ match: "peer", tier: 1 }];

type Rig = Awaited<ReturnType<typeof r11Rig>>;

async function makeRig(
  t: Parameters<typeof r11Rig>[0],
  opts: {
    foreman?: string;
    ranks?: unknown[] | null;
    otherRanks?: unknown[];
  } = {},
): Promise<Rig> {
  const base = reviewAllowOpts();
  const ranks = opts.ranks === null ? undefined : (opts.ranks ?? RANKS_FAKE);
  const providers: Record<string, unknown> = {
    fake: {
      review: { model: "fake/reviewer" },
      roles: ROLES,
      ...(ranks ? { ranks } : {}),
    },
    ...(opts.otherRanks ? { other: { ranks: opts.otherRanks } } : {}),
  };
  return r11Rig(
    t,
    { default: "standard", revisionRounds: { standard: 1 } },
    {
      ctx: { ...base.ctx, model: { provider: "fake", id: opts.foreman ?? "foreman" } },
      config: {
        providers,
      },
    },
  );
}

const builder = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ agent: "builder", task: "fix it", ...extra });
const texts = (res: unknown): string => ((res as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

async function buildAndReview(a: Rig, verdict: string): Promise<void> {
  const b = builder({ task: "build it" });
  const bl = await a.launch(b);
  assert.equal(bl.res, undefined, bl.res?.reason);
  await a.started(bl.id, b, "run-b1");
  a.end({ runId: "run-b1", agent: "builder", status: "completed", success: true, summary: "built" });
  const r = { agent: "reviewer", task: "review items 1" };
  const rl = await a.launch(r);
  assert.equal(rl.res, undefined, rl.res?.reason);
  await a.started(rl.id, r, "run-r1");
  a.end({ runId: "run-r1", agent: "reviewer", status: "completed", success: true, output: verdict });
}

test("(1) review_fail unit: a listed weak model with reason is kept with its written thinking", () => {
  const cfg = { providers: { fake: { ranks: RANKS_FAKE, roles: ROLES } } };
  const roles = plain(resolveAll(mk(cfg), "fake")) as Record<string, Json>;
  const l = new LadderState();
  l.live.set("builder", "fake/builder:low");
  const input = builder({ model: "fake/builder", reason: "strong quota empty" });
  const p = plan(input, roles, l, { reviewFailed: true, ranks: ranksOf(cfg) });
  assert.deepEqual(p.climbs, []);
  assert.equal(p.picks.get(input)?.strong, false);
  assert.equal(input.model, "fake/builder:low");
});

test("(1) review_fail adapter: explicit lower model with reason stays on model, non-climb thinking, kind revision, decision unchanged, no strong receipt", async (t) => {
  const a = await makeRig(t);
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/builder", reason: "strong quota empty" });
  const { id, res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/builder:low");
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(a.events("rung_top"), []);
  const revEvents = a.events("revision").map((e) => ({ decision: e.decision, reason: e.reason }));
  assert.deepEqual(revEvents, [
    { decision: "revision", reason: undefined },
    { decision: "unchanged", reason: "review_fail" },
  ]);
  assert.doesNotMatch(texts(await a.started(id, rev, "run-b2")), /strong rung/);
});

// (2) Explicit same-rank-tier cross-provider model + reason, plus composite tasks launch
test("(2) review_fail: cross-provider same-tier model + reason honoured alongside bare climbing builder in tasks", async (t) => {
  const a = await makeRig(t, { otherRanks: RANKS_OTHER });
  await buildAndReview(a, FAIL);
  const rev = {
    tasks: [
      builder({ task: "fix explicit", model: "other/peer:high", reason: "cross-provider fallback" }),
      builder({ task: "fix bare" }),
    ],
  };
  const { res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal((rev.tasks[0] as Record<string, unknown>).model, "other/peer:high");
  assert.equal((rev.tasks[1] as Record<string, unknown>).model, "fake/strong:high");
  assert.deepEqual(
    a.events("rung_up").map((e) => [e.from, e.to, e.reason]),
    [["fake/builder:low", "other/peer:high", "review_fail"], ["fake/builder:low", "fake/strong:high", "review_fail"]],
  );
  const revEvents = a.events("revision").map((e) => e.decision);
  assert.deepEqual(revEvents, ["strong-relaunch", "strong-relaunch", "climb"]);
});

test("(3) review_fail: explicit weak model without reason is refused without a climb", async (t) => {
  const a = await makeRig(t);
  await buildAndReview(a, FAIL);
  const { res } = await a.launch(builder({ model: "fake/builder" }));
  assert.match(res?.reason ?? "", /model_below_floor.*review_fail/);
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(a.events("revision"), []);
});

// (4) No explicit model on review_fail: climbs to strong
test("(4) review_fail: no explicit model climbs to strong", async (t) => {
  const a = await makeRig(t);
  await buildAndReview(a, FAIL);
  const rev = builder();
  const { res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/strong:high");
  assert.deepEqual(
    a.events("rung_up").map((e) => [e.from, e.to, e.reason]),
    [["fake/builder:low", "fake/strong:high", "review_fail"]],
  );
});

// A listed entry that meets the floor qualifies even above the foreman's rank.
for (const withReason of [true, false]) {
  test(`(5) review_fail: a listed above-foreman model (${withReason ? "with" : "without"} reason) is retained`, async (t) => {
    const a = await makeRig(t, { foreman: "mid" });
    await buildAndReview(a, FAIL);
    const rev = builder({ model: "fake/above", ...(withReason ? { reason: "needed" } : {}) });
    const { res } = await a.launch(rev);
    assert.equal(res, undefined, res?.reason);
    assert.equal(rev.model, "fake/above:high");
    assert.deepEqual(a.events("rung_up").map((e) => [e.from, e.to, e.reason]),
      [["fake/builder:low", "fake/above:high", "review_fail"]]);
  });
}

// (7) Equal-rank off-list model + reason on review_fail: refused [model_off_list]
test("(7) review_fail: an off-list model at the foreman rank is refused even with a reason", async (t) => {
  const a = await makeRig(t, { foreman: "mid" });
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/mid:high", reason: "try anyway" });
  const { res } = await a.launch(rev);
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /\[model_off_list\].*fake\/mid:high/);
});

test("(8) a risk floor takes precedence over review_fail and refuses a weak pick with reason", async (t) => {
  const a = await makeRig(t);
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/builder", reason: "tiny guard edit", risk: ["guard"] });
  const { res } = await a.launch(rev);
  assert.match(res?.reason ?? "", /model_below_floor.*risk/);
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(a.events("rung_top"), []);
  assert.equal(a.events("launch_sizing").length, 1, "refused launches do not contribute sizing records");
});

// (9) Explicit builder default model (bottom) + reason on review_fail when no ranks are configured
test("(9) review_fail: explicit builder bottom model + reason with no ranks configured is honoured with non-climb thinking", async (t) => {
  const a = await makeRig(t, { ranks: null });
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/builder", reason: "typo fix" });
  const { id, res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/builder:low");
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(a.events("rung_top"), []);
  assert.deepEqual(
    a.events("revision").map((e) => ({ decision: e.decision, reason: e.reason })),
    [
      { decision: "revision", reason: undefined },
      { decision: "unchanged", reason: "review_fail" },
    ],
  );
  assert.doesNotMatch(texts(await a.started(id, rev, "run-b2")), /strong rung/);
});

test("(10) a revision without FAIL keeps the ordinary proposal or listed pick, without reason", async (t) => {
  const a = await makeRig(t);
  await buildAndReview(a, PASS);
  const rev = builder();
  assert.equal((await a.launch(rev)).res, undefined);
  assert.equal(rev.model, "fake/builder:low");
  const named = builder({ model: "fake/above" });
  assert.equal((await a.launch(named)).res, undefined);
  assert.equal(named.model, "fake/above:high");
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(a.events("rung_top"), []);
});
