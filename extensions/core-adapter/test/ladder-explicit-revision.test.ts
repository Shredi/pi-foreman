// Explicit builder model with a stated `reason` on revision launches (`review_fail` and `strongOnRevision` `revision`):
// honoured without climbing to `strong`, keeping non-climb thinking and `kind: "revision"`, while rank checks and
// no-reason / no-model climbs stay unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Json } from "../config.ts";
import { resolveAll } from "../configload.ts";
import { ABOVE_STRONG_REASON, LadderState, RANK_CAPPED_REASON } from "../ladder.ts";
import { applyLaunchModels } from "../launchmodel.ts";
import { explicitModelAllowed, ranksOf } from "../ranks.ts";
import { mk, plain } from "./_configtwin.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const FAIL = "Overall verdict: FAIL\n1. the parser drops the last line\n";
const PASS = "Overall verdict: PASS\n";

const ROLES = {
  explorer: { model: "fake/explorer" },
  reviewer: { model: "fake/reviewer" },
  builder: {
    model: ["fake/builder:low", "fake/strong:high"],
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
    policy?: "below" | "at-or-below";
    ranks?: unknown[] | null;
    otherRanks?: unknown[];
    providerRevision?: boolean;
    ladderStrongOnRevision?: boolean;
  } = {},
): Promise<Rig> {
  const base = reviewAllowOpts();
  const ranks = opts.ranks === null ? undefined : (opts.ranks ?? RANKS_FAKE);
  const providers: Record<string, unknown> = {
    fake: {
      review: { model: "fake/reviewer" },
      roles: ROLES,
      ...(ranks ? { ranks } : {}),
      ...(opts.providerRevision ? { strongOnRevision: true } : {}),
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
        ladder: {
          childPolicy: opts.policy ?? "at-or-below",
          strongOnRevision: opts.ladderStrongOnRevision ?? true,
        },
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

// (1) Explicit lower model + reason on review_fail (unit + full adapter)
test("(1) review_fail unit: explicit lower model with reason is honoured in explicitOverrides with non-climb thinking", () => {
  const cfg = { providers: { fake: { ranks: RANKS_FAKE, roles: ROLES } }, ladder: { childPolicy: "at-or-below" } };
  const roles = plain(resolveAll(mk(cfg), "fake")) as Record<string, Json>;
  const ranks = ranksOf(cfg);
  const l = new LadderState();
  l.noteLaunched({ agent: "builder", model: "fake/builder:low" });
  const input: Record<string, unknown> = builder({ model: "fake/lower", reason: "strong quota empty" });
  const p = l.plan(input, roles, {
    preferStrong: true,
    revisionReason: "review_fail",
    ranks,
    strongAllowed: () => true,
    explicitAllowed: (m) => explicitModelAllowed(cfg, "fake/foreman", m, "builder"),
  });
  assert.equal(p.block, undefined);
  assert.deepEqual(p.climbs, []);
  assert.equal(p.explicitOverrides?.has(input), true);
  assert.equal(input.model, "fake/lower");
  applyLaunchModels(input, roles, undefined, {
    preferStrong: true,
    capped: p.explicitOverrides,
    explicit: (role, m) => explicitModelAllowed(cfg, "fake/foreman", m, role),
  });
  assert.equal(input.model, "fake/lower:low");
});

test("(1) review_fail adapter: explicit lower model with reason stays on model, non-climb thinking, kind revision, decision unchanged, no strong receipt", async (t) => {
  const a = await makeRig(t);
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/lower", reason: "strong quota empty" });
  const { id, res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/lower:low");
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
      builder({ task: "fix explicit", model: "other/peer", reason: "cross-provider fallback" }),
      builder({ task: "fix bare" }),
    ],
  };
  const { res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal((rev.tasks[0] as Record<string, unknown>).model, "other/peer:low");
  assert.equal((rev.tasks[1] as Record<string, unknown>).model, "fake/strong:high");
  assert.deepEqual(
    a.events("rung_up").map((e) => [e.from, e.to, e.reason]),
    [["fake/builder", "fake/strong", "review_fail"]],
  );
  const revEvents = a.events("revision").map((e) => e.decision);
  assert.deepEqual(revEvents, ["strong-relaunch", "strong-relaunch", "climb"]);
});

// (3) Explicit lower model without reason on review_fail: climbs to strong
test("(3) review_fail: explicit lower model without reason climbs to strong", async (t) => {
  const a = await makeRig(t);
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/lower" });
  const { res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/strong:high");
  assert.deepEqual(
    a.events("rung_up").map((e) => [e.from, e.to, e.reason]),
    [["fake/lower", "fake/strong", "review_fail"]],
  );
  assert.deepEqual(
    a.events("revision").map((e) => e.decision),
    ["strong-relaunch", "climb"],
  );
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
    [["fake/builder", "fake/strong", "review_fail"]],
  );
});

// (5) Above-strong explicit model on review_fail (with and without reason): unchanged (rung_top ABOVE_STRONG_REASON)
for (const withReason of [true, false]) {
  test(`(5) review_fail: above-strong explicit model (${withReason ? "with" : "without"} reason) stays unchanged with ABOVE_STRONG_REASON`, async (t) => {
    const a = await makeRig(t);
    await buildAndReview(a, FAIL);
    const rev = builder({ model: "fake/above", ...(withReason ? { reason: "needed" } : {}) });
    const { res } = await a.launch(rev);
    assert.equal(res, undefined, res?.reason);
    assert.equal(rev.model, "fake/above:high");
    assert.deepEqual(a.events("rung_up"), []);
    assert.deepEqual(
      a.events("rung_top").map((e) => [e.model, e.reason]),
      [["fake/above", ABOVE_STRONG_REASON]],
    );
  });
}

// (6) Rank-refused strong rung on review_fail with explicit lower model + reason: unchanged (RANK_CAPPED_REASON + skip notice)
test("(6) review_fail: rank-refused strong rung keeps explicit lower model with RANK_CAPPED_REASON and skip notice", async (t) => {
  const a = await makeRig(t, { foreman: "mid", policy: "below" });
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/lower", reason: "one line" });
  const { id, res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/lower:low");
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(
    a.events("rung_top").map((e) => [e.model, e.reason]),
    [["fake/lower", RANK_CAPPED_REASON]],
  );
  assert.match(texts(await a.started(id, rev, "run-b2")), /climb of builder to its strong rung fake\/strong was skipped: the rank policy \(below\)/);
});

// (7) Rank-refused explicit model + reason on review_fail: still refused [model_not_allowed]
test("(7) review_fail: rank-refused explicit model with reason is still refused [model_not_allowed]", async (t) => {
  const a = await makeRig(t, { foreman: "mid", policy: "below" });
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/above", reason: "try anyway" });
  const { res } = await a.launch(rev);
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /\[model_not_allowed\] fake\/above/);
});

// (8) Explicit lower model + reason on review_fail combined with risk: ["guard"] (sizing risk_strong)
test("(8) review_fail: explicit lower model + reason with risk: ['guard'] is honoured with launch_sizing note explicit,override", async (t) => {
  const a = await makeRig(t);
  await buildAndReview(a, FAIL);
  const rev = builder({ model: "fake/lower", reason: "tiny guard edit", risk: ["guard"] });
  const { res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/lower:low");
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(a.events("rung_top"), []);
  const sz = a.events("launch_sizing");
  assert.equal(sz.length, 2);
  const revSz = sz.at(-1)!;
  assert.equal(revSz.note, "explicit,override");
  assert.equal(revSz.rung, "default");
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

// (10) revisionReason: "revision" (providers.<p>.strongOnRevision: true, no FAIL)
test("(10a) revision (strongOnRevision, no FAIL): explicit lower model + reason keeps non-climb thinking and kind revision", async (t) => {
  const a = await makeRig(t, { providerRevision: true });
  await buildAndReview(a, PASS);
  const rev = builder({ model: "fake/lower", reason: "minor followup" });
  const { id, res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/lower:low");
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(a.events("rung_top"), []);
  assert.deepEqual(
    a.events("revision").map((e) => ({ decision: e.decision, reason: e.reason })),
    [
      { decision: "revision", reason: undefined },
      { decision: "unchanged", reason: "revision" },
    ],
  );
  assert.doesNotMatch(texts(await a.started(id, rev, "run-b2")), /strong rung/);
});

test("(10b) revision (strongOnRevision, no FAIL): explicit lower model without reason stays unchanged (strong thinking, kind strong-relaunch)", async (t) => {
  const a = await makeRig(t, { providerRevision: true });
  await buildAndReview(a, PASS);
  const rev = builder({ model: "fake/lower" });
  const { res } = await a.launch(rev);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rev.model, "fake/lower:high");
  assert.deepEqual(
    a.events("revision").map((e) => ({ decision: e.decision, reason: e.reason })),
    [
      { decision: "strong-relaunch", reason: undefined },
      { decision: "unchanged", reason: "revision" },
    ],
  );
});

for (const withReason of [true, false]) {
  test(`(10c) revision (strongOnRevision, no FAIL): above-strong explicit model (${withReason ? "with" : "without"} reason) stays unchanged (strong thinking, kind strong-relaunch)`, async (t) => {
    const a = await makeRig(t, { providerRevision: true });
    await buildAndReview(a, PASS);
    const rev = builder({ model: "fake/above", ...(withReason ? { reason: "complex" } : {}) });
    const { res } = await a.launch(rev);
    assert.equal(res, undefined, res?.reason);
    assert.equal(rev.model, "fake/above:high");
    assert.deepEqual(
      a.events("revision").map((e) => ({ decision: e.decision, reason: e.reason })),
      [
        { decision: "strong-relaunch", reason: undefined },
        { decision: "unchanged", reason: "revision" },
      ],
    );
  });
}
