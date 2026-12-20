import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { PrWatches } from "../prwatch.ts";
import { build, commitIn, end, git, launch, persisted, pr, settle, setup, traces, worktree } from "./_hsrig.ts";
import { tick } from "./_r46world.ts";

const cfg = (model: string | string[]) => ({ providers: { fake: { review: { model: "fake/review" }, ranks: [{ match: "foreman", tier: 0 }, { match: "*", tier: 2 }], roles: { foreman: { model: "fake/foreman" }, builder: { model: "fake/builder" }, explorer: { model: "fake/explorer", strong: { model: "fake/explorer-strong" } }, reviewer: { model } } } } });
const base = (input: Record<string, unknown>) => String(input.model).split(":")[0];

test("reviewer pick follows completed builders by checkout, across prompt, reload and fork", async (t) => {
  const { w, a } = await setup(t, { cfg: cfg(["alternate/foreman", "alternate/builder:low", "fake/builder-b", "fake/other"]), ceremony: { highStakes: {}, reviewPerRevision: false } });
  const b = worktree(w, "other-checkout");
  const first = await launch(a, "builder", "one", { cwd: w.project });
  const second = await launch(a, "builder", "two", { cwd: b, model: "fake/builder-b" });
  assert.equal(first.blocked, null);
  assert.equal(second.blocked, null);
  await end(a, first, "builder", "done");
  await end(a, second, "builder", "done");
  const failed = await launch(a, "builder", "fails", { cwd: w.project, model: "fake/other" });
  assert.equal(failed.blocked, null);
  a.endEvent({ runId: `run-${failed.id}`, agent: "builder", success: false, status: "failed" });
  await tick();
  await a.ownerPrompt();
  const check = async (on: typeof a) => {
    const here = await launch(on, "reviewer", "[fact-critical] check findings", { cwd: w.project, model: "strong" });
    const there = await launch(on, "reviewer", "[second-opinion] check findings", { cwd: b });
    assert.equal(here.blocked, null);
    assert.equal(there.blocked, null);
    assert.equal(base(here.input), "fake/builder-b");
    assert.equal(base(there.input), "alternate/builder");
  };
  await check(a);
  await a.down();
  const reloaded = await w.adapter("reload");
  await check(reloaded);
  await reloaded.down();
  await check(await w.adapter("fork"));
});

test("the same reviewer pick serves pre-PR and high-stakes; a live foreman model change changes the pick", async (t) => {
  const { w, a } = await setup(t, { cfg: cfg(["fake/foreman", "fake/builder", "fake/other"]), ceremony: { highStakes: {}, reviewByOccasion: { "pre-pr": { thinking: "high" } } } });
  commitIn(w.project, "work.txt");
  await end(a, await launch(a, "builder", "work"), "builder", "done");
  const ordinary = await launch(a, "reviewer", "[pre-pr] review", { model: "fake/unrequested" });
  assert.equal(ordinary.blocked, null);
  assert.equal(ordinary.input.model, "fake/other:high");
  await end(a, ordinary, "reviewer", "Overall verdict: PASS");
  const first = (await w.traceEvents()).find((e) => e.event === "reviewer_pick");
  assert.equal(first?.model, "fake/other");
  assert.equal(first.skipped, "foreman,builder");
  a.ctx.model.id = "other";
  const hs = await launch(a, "reviewer", "[high-stakes] review");
  assert.equal(hs.blocked, null);
  assert.equal(base(hs.input), "fake/foreman");
});

test("reviewer list wins over below, but a tied builder is refused and reviewer top is still refused", async (t) => {
  const config = cfg("fake/foreman");
  config.providers.fake.roles.builder.model = "fake/foreman";
  const { a } = await setup(t, { cfg: config });
  const review = await launch(a, "reviewer", "check findings");
  assert.equal(review.blocked, null);
  assert.equal(base(review.input), "fake/foreman");
  assert.match((await launch(a, "builder", "build")).blocked ?? "", /rank_policy/);
  assert.match((await launch(a, "reviewer", "review", { model: "top" })).blocked ?? "", /top_not_allowed|only.*explorer/i);
});

test("the pick trace keeps bare and nested ids readable after scrubbing; explorer fact-critical still climbs", async (t) => {
  const { w, a } = await setup(t, { cfg: cfg(["foreman", "alternate/foreman:low", "other/vendor/nested:high", "fake/reviewer"]) });
  const builder = await launch(a, "builder", "build", { cwd: w.project, model: "fake/vendor/nested" });
  assert.equal(builder.blocked, null);
  await end(a, builder, "builder", "done", w.project);
  const review = await launch(a, "reviewer", "[fact-critical] review", { cwd: w.project });
  assert.equal(review.blocked, null);
  assert.equal(base(review.input), "fake/reviewer");
  const picked = (await w.traceEvents()).find((e) => e.event === "reviewer_pick");
  assert.equal(picked?.model, "fake/reviewer");
  assert.equal(picked.skipped, "foreman,foreman,vendor|nested");
  const explorer = await launch(a, "explorer", "[fact-critical] inspect");
  assert.equal(explorer.blocked, null);
  assert.equal(base(explorer.input), "fake/explorer-strong");
});

for (const [ceiling, limits] of [
  ["maxThinking", { maxThinking: "medium", childMaxThinking: "high" }],
  ["childMaxThinking", { maxThinking: "high", childMaxThinking: "medium" }],
] as const) {
  test(`pre-PR thinking obeys ${ceiling} and only the overridden occasion is traced`, async (t) => {
    const { w, a } = await setup(t, {
      cfg: { ...cfg("fake/reviewer:low"), ...limits },
      ceremony: { highStakes: {}, reviewByOccasion: { "pre-pr": { thinking: "high" } } },
    });
    const item = await launch(a, "reviewer", "review the item");
    assert.equal(item.blocked, null);
    assert.equal(item.input.model, "fake/reviewer:low");
    const pre = await launch(a, "reviewer", "[pre-pr] review the branch");
    assert.equal(pre.blocked, null);
    assert.equal(pre.input.model, "fake/reviewer:medium");
    assert.deepEqual((await traces(w, "review_occasion")).map(({ role, occasion, thinking }) => ({ role, occasion, thinking })), [
      { role: "reviewer", occasion: "pre-pr", thinking: "medium" },
    ]);
  });
}

test("ordered reviewer selection matches all four owner examples", async (t) => {
  const { w, a } = await setup(t, { cfg: cfg(["fake/astra", "fake/opus", "fake/neon"]) });
  const builder = await launch(a, "builder", "build", { cwd: w.project });
  assert.equal(builder.blocked, null);
  assert.equal(base(builder.input), "fake/builder");
  await end(a, builder, "builder", "done", w.project);
  for (const [foreman, expected] of [["opus", "astra"], ["fable", "astra"], ["astra", "opus"], ["neon", "astra"]]) {
    a.ctx.model.id = foreman;
    const review = await launch(a, "reviewer", "check the change", { cwd: w.project });
    assert.equal(review.blocked, null, foreman);
    assert.equal(base(review.input), `fake/${expected}`, foreman);
  }
});

test("when the foreman and builder exclude every entry, use the first and show the fallback note", async (t) => {
  const { w, a } = await setup(t, { cfg: cfg(["fake/builder", "fake/foreman"]) });
  const builder = await launch(a, "builder", "build", { cwd: w.project });
  assert.equal(builder.blocked, null);
  await end(a, builder, "builder", "done", w.project);
  const input: Record<string, unknown> = { agent: "reviewer", task: "check the change", cwd: w.project };
  const result = await a.call("subagent", input);
  assert.equal(result.block, undefined);
  assert.equal(base(input), "fake/builder");
  assert.match(result.note, /no reviewer list entry differs from the foreman and last completed builder; using the first entry fake\/builder\./);
  assert.equal((await traces(w, "reviewer_pick")).at(-1)?.reason, "first_entry");
});

test("normal resume retains the original list model and refuses it after removal", async (t) => {
  const owner = cfg(["fake/foreman", "fake/reviewer"]);
  const providers = { ...owner.providers, alternate: cfg(["fake/foreman"]).providers.fake };
  const { a } = await setup(t, { cfg: { providers }, ceremony: { reviewPerRevision: false } });
  const run = await launch(a, "reviewer", "check findings");
  assert.equal(run.blocked, null);
  assert.equal(base(run.input), "fake/reviewer");
  a.ctx.model.id = "another-foreman"; // a fresh review now picks the first entry instead
  const resume = (on: typeof a) => launch(on, "reviewer", "continue", { action: "resume", id: `run-${run.id}` });
  const r = await resume(a);
  assert.equal(r.blocked, null);
  assert.equal(r.input.model, undefined, "resume does not replace the original model");
  a.ctx.model.provider = "alternate";
  assert.match((await resume(a)).blocked ?? "", /not in the current reviewer list/);
});

test("an incomplete high-stakes run keeps its list model through reload and refuses it after removal", async (t) => {
  const { a, w, root } = await setup(t, { cfg: cfg(["fake/foreman", "fake/reviewer"]) });
  commitIn(w.project, "work.txt");
  await end(a, await launch(a, "builder", "work"), "builder", "done");
  await end(a, await launch(a, "reviewer", "[pre-pr] review"), "reviewer", "Overall verdict: PASS");
  const first = await launch(a, "reviewer", "[high-stakes] review");
  assert.equal(first.blocked, null);
  a.endRunRecord(first.id, { verdict: "incomplete", reason: "work remains" });
  await persisted(w, (hs) => hs?.incomplete?.model === "fake/reviewer");
  await a.down();
  const file = path.join(root, "agent", "foreman.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8")) as ReturnType<typeof cfg>;
  config.providers.fake.roles.reviewer.model = ["fake/foreman"];
  fs.writeFileSync(file, JSON.stringify(config));
  const resume = (on: typeof a) => launch(on, "reviewer", "continue", { action: "resume", id: `run-${first.id}` });
  const reloaded = await w.adapter("reload");
  assert.match((await resume(reloaded)).blocked ?? "", /not in the current reviewer list/);
  await reloaded.down();
  config.providers.fake.roles.reviewer.model = ["fake/foreman", "alternate/reviewer:high"];
  fs.writeFileSync(file, JSON.stringify(config));
  const resumed = await resume(await w.adapter("reload"));
  assert.equal(resumed.blocked, null);
  assert.equal(resumed.input.model, undefined, "resume retains the actual model, not the matching alias");
});

test("a launched high-stakes FAIL still gates when no reviewer model resolves", async (t) => {
  const { w, a } = await setup(t, { cfg: cfg("fake/reviewer"), ceremony: { highStakes: {} } });
  commitIn(w.project, "work.txt");
  await end(a, await launch(a, "builder", "work", { cwd: w.project }), "builder", "done", w.project);
  await end(a, await launch(a, "reviewer", "[pre-pr] review"), "reviewer", "Overall verdict: PASS");
  const hs = await launch(a, "reviewer", "[high-stakes] review");
  assert.equal(hs.blocked, null);
  a.ctx.model.provider = "unmapped-provider";
  await end(a, hs, "reviewer", "Overall verdict: FAIL\n1. FAIL item 1 is wrong");
  assert.match((await launch(a, "reviewer", "[pre-pr] review")).blocked ?? "", /has no model/);
  assert.match(await pr(a), /pr_refused:high_stakes_failed/);
  assert.match(await settle(a), /high-stakes findings/);
});

test("the live PR readiness callback still holds a reviewed head after a high-stakes FAIL without a reviewer model", async (t) => {
  // Capture the real adapter's watch, without replacing the readiness callback or any watch behavior.
  const watch = t.mock.method(PrWatches.prototype, "restore");
  const { w, a } = await setup(t, { cfg: cfg("fake/reviewer"), ceremony: { highStakes: {} } });
  const [restored] = watch.mock.calls;
  const watches = restored?.this;
  assert.ok(watches instanceof PrWatches);
  commitIn(w.project, "work.txt");
  await build(a, {}, w.project);
  const head = git(w.project, "rev-parse", "HEAD");
  watches.start({ host: "github.com", repo: "acme/app", n: 7 }, { state: "open", mergeable: "mergeable", head, base: "main", updatedAt: "t0", runs: [] }, null, true);
  assert.equal(watches.reviewLive()[0]?.state, "ok", "ordinary PASS covers the watched head");
  const hs = await launch(a, "reviewer", "[high-stakes] review", { cwd: w.project });
  assert.equal(hs.blocked, null);
  a.ctx.model.provider = "unmapped-provider";
  await end(a, hs, "reviewer", "Overall verdict: FAIL\n1. FAIL item 1 is wrong", w.project);
  assert.match((await launch(a, "reviewer", "[pre-pr] review")).blocked ?? "", /has no model/);
  assert.equal(watches.reviewLive()[0]?.state, "wip", "the recorded FAIL holds readiness even with no reviewer model");
});
