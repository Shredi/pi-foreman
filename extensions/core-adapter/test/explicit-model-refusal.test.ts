// D9/D10: a trial needs a qualified model, a reason and a rank below the foreman; listed models bypass rank admission.
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

type Rig = Awaited<ReturnType<typeof r11Rig>>;

const RANKS = [{ match: "above", tier: 0 }, { match: "foreman", tier: 1 }, { match: "strongb", tier: 3 }, { match: "builder", tier: 3 }, { match: "lower", tier: 3 }];

/** A foreman on fake/foreman; the builder maps to fake/builder with the strong rung `strong`. */
async function rig(t: Parameters<typeof r11Rig>[0], opts: { ranks?: boolean; strong?: string } = {}): Promise<{ a: Rig; notes: string[] }> {
  const notes: string[] = [];
  const roles = { explorer: { model: "fake/explorer" }, reviewer: { model: "fake/reviewer" }, builder: { model: ["fake/builder", opts.strong ?? "fake/strongb"] } };
  const base = reviewAllowOpts();
  const ui = { notify: (m: string) => void notes.push(m), confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined };
  const a = await r11Rig(t, { default: "standard" }, {
    ctx: { ...base.ctx, ui, model: { provider: "fake", id: "foreman" } },
    config: { providers: { fake: { review: { model: "m" }, roles, ...(opts.ranks ? { ranks: RANKS } : {}) } } },
  });
  return { a, notes };
}

const builder = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ agent: "builder", task: "build it", ...extra });
const texts = (res: unknown): string => ((res as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

test("no ranks", async (t) => {
  const { a, notes } = await rig(t);

  await t.test("boot notice once, no model override", () => {
    assert.equal(notes.filter((n) => /no model rank rules/.test(n)).length, 1);
    assert.match(notes.find((n) => /no model rank rules/.test(n)) ?? "", /foreman config apply-preset/);
    assert.deepEqual(a.events("model_override"), []);
  });

  await t.test("a qualified trial with a reason needs ranks", async () => {
    const { res } = await a.launch(builder({ model: "fake/other", reason: "One-line trial." }));
    assert.equal(res?.block, true);
    assert.match(res?.reason ?? "", /^pi-foreman: launch refused \[model_off_list\]: "fake\/other".*rank strictly below the foreman/);
    assert.deepEqual(a.events("launch_refused").map((r) => r.reason), ["model_off_list"]);
  });

  await t.test("the role's mapped model, and the strong rung's own model: launch as they are", async () => {
    const mapped = builder({ model: "fake/builder" });
    assert.equal((await a.launch(mapped)).res, undefined);
    assert.equal(mapped.model, "fake/builder");
    const strong = builder({ model: "fake/strongb" });
    const { res } = await a.launch(strong);
    assert.equal(res, undefined, res?.reason);
    assert.equal(strong.model, "fake/strongb");
  });

  await t.test("a bare model id without the provider: refused with the prefix reason", async () => {
    const { res } = await a.launch(builder({ model: "lower" }));
    assert.equal(res?.block, true);
    assert.match(res?.reason ?? "", /\[model_off_list\]: "lower".*needs a provider\/id/);
  });

  await t.test("a reviewer's explicit model is replaced and the result names the reviewer list pick", async () => {
    const input = { agent: "reviewer", task: "review item 1", model: "fake/other" };
    const { id, res } = await a.launch(input);
    assert.equal(res, undefined, res?.reason);
    assert.equal(input.model, "fake/reviewer");
    const text = texts(await a.started(id, input, "run-r1"));
    assert.match(text, /^pi-foreman: reviewer model fake\/other was replaced by the reviewer list pick fake\/reviewer\.$/m);
    assert.doesNotMatch(text, /^model switched:/m);
  });
});

test("ranks", async (t) => {
  const { a, notes } = await rig(t, { ranks: true });

  await t.test("no boot notice", () => {
    assert.equal(notes.filter((n) => /no model rank rules/.test(n)).length, 0);
  });

  await t.test("the strong rung's model the ranks allow: launches on it, with or without a reason", async () => {
    const withReason = builder({ model: "fake/strongb", reason: "hard parser" });
    assert.equal((await a.launch(withReason)).res, undefined);
    assert.equal(withReason.model, "fake/strongb");
    const bare = builder({ model: "fake/strongb" });
    const { res } = await a.launch(bare);
    assert.equal(res, undefined, res?.reason);
    assert.equal(bare.model, "fake/strongb");
    assert.deepEqual(a.events("launch_refused"), []);
  });

  await t.test("an unranked explicit model: refused with the reason and the allowed list", async () => {
    const { res } = await a.launch(builder({ model: "other/unknown", reason: "One-line trial." }));
    assert.equal(res?.block, true);
    assert.match(res?.reason ?? "", /\[model_off_list\]: "other\/unknown".*rank strictly below the foreman/);
    assert.match(res?.reason ?? "", /Current list for builder: fake\/builder, fake\/strongb\./);
  });

  await t.test("an allowed explicit model: launches on it", async () => {
    const input = builder({ model: "fake/lower", reason: "a one-line fix" });
    const { res } = await a.launch(input);
    assert.equal(res, undefined, res?.reason);
    assert.equal(input.model, "fake/lower");
  });

  await t.test("a bare model id without the provider: refused with the prefix reason", async () => {
    const { res } = await a.launch(builder({ model: "lower" }));
    assert.equal(res?.block, true);
    assert.match(res?.reason ?? "", /\[model_off_list\]: "lower".*needs a provider\/id/);
  });
});

test("a listed strong entry above the foreman still launches", async (t) => {
  const { a } = await rig(t, { ranks: true, strong: "fake/above" });
  const input = builder({ model: "fake/above" });
  assert.equal((await a.launch(input)).res, undefined);
  assert.equal(input.model, "fake/above");
});
