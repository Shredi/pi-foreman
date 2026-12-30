import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { inputHash } from "../childask.ts";
import { reviewerConfirmationInput } from "../reviewerlaunch.ts";
import { end, launch, setup, traces, type Rig } from "./_hsrig.ts";

const main = { agent: "reviewer", task: "Review the changes", model: "other/special", reason: "independent check" };
const refusal = /\[reviewer_off_list\]/;
const fixture = (t: Parameters<typeof setup>[0]) => setup(t, {
  cfg: { providers: { fake: { review: { model: "fake/review" }, roles: { foreman: { model: "fake/foreman" }, builder: { model: "fake/qwen3.8-max" }, reviewer: { model: ["fake/primary", "fake/secondary:low"] } } } } },
  ceremony: { highStakes: {}, reviewPerRevision: false },
});
const review = (a: Rig, overrides: Record<string, unknown> = {}) => {
  const { agent, task, ...extra } = { ...main, ...overrides };
  return launch(a, agent, task, extra);
};

test("named list entry with reason wins, caps thinking and traces named; without reason or with the kind marker it does not win", async (t) => {
  const { a, w } = await fixture(t);
  assert.equal((await review(a, { model: "fake/secondary:high" })).input.model, "fake/secondary:high");
  assert.equal((await traces(w, "reviewer_pick")).at(-1)?.reason, "named");
  assert.equal((await review(a, { model: "fake/secondary", reason: undefined })).input.model, "fake/primary");
  assert.equal((await review(a, { model: "fake/secondary", reason: "second-opinion" })).input.model, "fake/primary");
  assert.equal((await review(a, { model: "secondary" })).input.model, "fake/primary");
});

test("D8: retired reviewer keywords behave like any unknown bare name", async (t) => {
  const { a } = await fixture(t);
  for (const model of ["top", "strong", "default", "foo"]) {
    const { block, note } = await a.call("subagent", { ...main, model });
    assert.equal(block, undefined, model);
    assert.ok(note.includes(`reviewer model ${model} was replaced by the reviewer list pick fake/primary.`), note);
    assert.match(note, /give provider\/id and a reason/);
    const r = await review(a, { model });
    assert.equal(r.blocked, null, model);
    assert.equal(r.input.model, "fake/primary", model);
  }
});

for (const key of ["options", "args"]) {
  test(`named reviewer honours a listed model with reason in ${key}`, async (t) => {
    const { a } = await fixture(t);
    const r = await review(a, { model: "fake/secondary", reason: undefined, [key]: { reason: main.reason } });
    assert.equal(r.blocked, null);
    assert.equal(r.input.model, "fake/secondary");
  });

  test(`off-list reviewer with reason in ${key} needs its own confirmation`, async (t) => {
    const { a } = await fixture(t);
    const nested = () => review(a, { reason: undefined, [key]: { reason: main.reason } });
    assert.match((await nested()).blocked ?? "", refusal);
    assert.match((await review(a)).blocked ?? "", refusal, "moving the reason changes the original call");
    const confirmed = await nested();
    assert.equal(confirmed.blocked, null);
    assert.equal(confirmed.input.model, main.model);
  });
}

test("second-opinion in options does not count, and a top-level reason wins", async (t) => {
  const { a } = await fixture(t);
  const ask = (reason?: string, nested = "second-opinion") => review(a, { model: "fake/secondary", reason, options: { reason: nested } });
  assert.equal((await ask()).input.model, "fake/primary");
  assert.equal((await ask("second-opinion", main.reason)).input.model, "fake/primary");
  assert.equal((await ask(main.reason)).input.model, "fake/secondary");
});

test("an expected panel shadow is admitted, not refused as an off-list named model", async (t) => {
  const { a, w } = await setup(t, {
    cfg: { ladder: { reviewPanel: { gates: ["pre-pr"], shadows: [main.model] } }, providers: { fake: { roles: { reviewer: { model: "fake/primary" } } } } },
    ceremony: { highStakes: {}, reviewPerRevision: false },
  });
  const primary = await launch(a, "reviewer", "[pre-pr] Review the changes");
  assert.equal(primary.blocked, null);
  await end(a, primary, "reviewer", "Overall verdict: PASS", w.project);
  const shadow = await review(a, { task: `[panel-shadow:${main.model}] [pre-pr]` });
  assert.equal(shadow.blocked, null);
  assert.equal(shadow.input.model, main.model);
  // Shadows finish the panel, but have no primary review record for the end() helper to wait for.
  a.endRunAs(shadow.id, "reviewer", "Overall verdict: PASS", w.project);
});

test("a named variant on the foreman's or last builder's line falls back to the reviewer list", async (t) => {
  const { a } = await fixture(t);
  a.ctx.model.id = "claude-opus-5.5";
  assert.equal((await review(a, { model: "other/claude-opus-5.6" })).input.model, "fake/primary");
  const built = await launch(a, "builder", "Build");
  assert.equal(built.blocked, null);
  assert.equal(built.input.model, "fake/qwen3.8-max");
  await end(a, built, "builder", "done");
  assert.equal((await review(a, { model: "other/qwen4-max" })).input.model, "fake/primary");
});

test("the off-list refusal is per whole call, then one later-batch retry passes; order and pressure override do not alter identity", async (t) => {
  const { a } = await fixture(t);
  const first = await review(a);
  assert.match(first.blocked ?? "", refusal);
  assert.match(first.blocked ?? "", /fake\/primary, fake\/secondary:low/);
  for (const field of [
    { task: "different" }, { occasion: "pre-pr" }, { reason: "different" }, { model: "other/different" },
    { items: [1] }, { diffBase: "HEAD" }, { attach: ["a.png"] }, { reads: 50 },
  ]) assert.match((await review(a, field)).blocked ?? "", refusal, JSON.stringify(field));
  const confirmed = await launch(a, "reviewer", main.task, { reason: main.reason, model: main.model, pressureOverride: "need review" });
  assert.equal(confirmed.blocked, null);
  assert.equal(confirmed.input.model, main.model);
  assert.match((await review(a)).blocked ?? "", refusal);
});

const pressure = { pressureOverride: "time sensitive review" };
const confirmationIdentity = (extra: Record<string, unknown> = {}) => inputHash(["checkout", reviewerConfirmationInput({ ...main, ...extra })]);

for (const [location, extra] of Object.entries({ top: pressure, options: { options: pressure }, args: { args: pressure } })) {
  test(`off-list confirmation identity ignores pressure override in ${location}`, () => {
    assert.equal(confirmationIdentity(extra), confirmationIdentity());
  });
}

for (const key of ["options", "args"]) {
  test(`off-list confirmation identity treats empty ${key} as absent`, () => {
    assert.equal(confirmationIdentity({ [key]: {} }), confirmationIdentity());
  });
}

test("building the reviewer confirmation copy leaves the launch input unchanged", () => {
  const input = { ...main, ...pressure, options: { ...pressure, reads: 50 }, args: { ...pressure } };
  const original = structuredClone(input);
  reviewerConfirmationInput(input);
  assert.deepEqual(input, original);
});

test("alternating absent and boxed pressure override across four reviewer batches refuses and allows in turn", async (t) => {
  const { a } = await fixture(t);
  const decisions = [];
  for (const boxed of [false, true, false, true]) {
    const result = await review(a, boxed ? { options: { ...pressure } } : {});
    if (result.blocked) assert.match(result.blocked, refusal);
    else assert.equal(result.input.model, main.model);
    decisions.push(result.blocked ? "refused" : "allowed");
  }
  assert.deepEqual(decisions, ["refused", "allowed", "refused", "allowed"]);
});

test("off-list retry can remove a boxed pressure override", async (t) => {
  const { a } = await fixture(t);
  assert.match((await review(a, { options: { ...pressure } })).blocked ?? "", refusal);
  const confirmed = await review(a);
  assert.equal(confirmed.blocked, null);
  assert.equal(confirmed.input.model, main.model);
});

test("off-list confirmation ignores pressure override but distinguishes other options fields", async (t) => {
  const { a } = await fixture(t);
  assert.match((await review(a, { options: { ...pressure, reads: 50 } })).blocked ?? "", refusal);
  assert.match((await review(a, { options: { reads: 51 } })).blocked ?? "", refusal);
  const confirmed = await review(a, { options: { reads: 50 } });
  assert.equal(confirmed.blocked, null);
  assert.equal(confirmed.input.model, main.model);
});

for (const explicitFirst of [false, true]) {
  test(`session-folder confirmation distinguishes omitted and explicit cwd (explicit first: ${explicitFirst})`, async (t) => {
    const { a } = await setup(t, { onMain: true, world: { headless: false } });
    const builder = await launch(a, "builder", "Build");
    assert.equal(builder.blocked, null);
    const cwd = builder.input.cwd;
    assert.ok(typeof cwd === "string" && cwd);
    await end(a, builder, "builder", "done", cwd);
    const firstArgs = explicitFirst ? { cwd } : {};
    const secondArgs = explicitFirst ? {} : { cwd };
    const first = await review(a, firstArgs);
    assert.match(first.blocked ?? "", refusal);
    assert.equal(first.input.cwd, cwd);
    const second = await review(a, secondArgs);
    assert.match(second.blocked ?? "", refusal);
    assert.equal(second.input.cwd, cwd);
    assert.equal((await review(a, firstArgs)).blocked, null);
    const reordered = await launch(a, "reviewer", main.task, { ...secondArgs, reason: main.reason, model: main.model, pressureOverride: "need review" });
    assert.equal(reordered.blocked, null);
    assert.equal(reordered.input.model, main.model);
  });
}

test("identical calls in one assistant batch cannot confirm one another or spend a later confirmation twice", async (t) => {
  const { a } = await fixture(t);
  const batch = async (prefix: string) => {
    const calls = [0, 1].map((n) => ({ id: `${prefix}${n}`, input: { ...main } }));
    await a.fire("message_end", { message: { role: "assistant", content: calls.map(({ id, input }) => ({ type: "toolCall", id, name: "subagent", arguments: input })) } });
    return Promise.all(calls.map(async ({ id, input }) => (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { reason?: string } | undefined));
  };
  for (const result of await batch("first")) assert.match(result?.reason ?? "", refusal);
  const later = await batch("later");
  assert.equal(later.filter((result) => result === undefined).length, 1);
  assert.match(later.find((result) => result !== undefined)?.reason ?? "", refusal);
});

test("fresh membership includes provider, resume membership only id, and reload forgets the confirmation", async (t) => {
  const { a, w } = await fixture(t);
  const otherProvider = { model: "other/secondary" };
  assert.match((await review(a, otherProvider)).blocked ?? "", refusal);
  const confirmed = await review(a, otherProvider);
  assert.equal(confirmed.input.model, otherProvider.model);
  assert.equal((await review(a, { action: "resume", id: `run-${confirmed.id}`, model: undefined })).blocked, null);
  assert.match((await review(a)).blocked ?? "", refusal);
  const notListed = await review(a);
  assert.equal(notListed.input.model, main.model);
  assert.match((await review(a, { action: "resume", id: `run-${notListed.id}`, model: undefined })).blocked ?? "", /not in the current reviewer list/);
  assert.match((await review(a)).blocked ?? "", refusal);
  await a.down();
  assert.match((await review(await w.adapter("reload"))).blocked ?? "", refusal);
});

test("an off-list retry that fails a later check does not spend the confirmation", async (t) => {
  const { a, w } = await fixture(t);
  const request = { task: "[high-stakes] Review the branch" };
  assert.match((await review(a, request)).blocked ?? "", refusal);
  assert.match((await review(a, request)).blocked ?? "", /high_stakes_early/);
  await end(a, await launch(a, "reviewer", "[pre-pr] Review the branch"), "reviewer", "Overall verdict: PASS", w.project);
  const confirmed = await review(a, request);
  assert.equal(confirmed.blocked, null);
  assert.equal(confirmed.input.model, main.model);
});

test("a confirmation survives the late attachment check until the same launch passes it", async (t) => {
  const { a, w } = await fixture(t);
  const request = { task: "[pre-pr] Review the branch", attach: ["check.png"] };
  assert.match((await review(a, request)).blocked ?? "", refusal);
  assert.match((await review(a, request)).blocked ?? "", /attach_missing/);
  fs.writeFileSync(path.join(w.project, "check.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const confirmed = await review(a, request);
  assert.equal(confirmed.blocked, null);
  assert.equal(confirmed.input.model, main.model);
  assert.match((await review(a, request)).blocked ?? "", refusal);
});
