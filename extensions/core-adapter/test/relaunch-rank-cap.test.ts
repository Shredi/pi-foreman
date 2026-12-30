// FAIL and context relaunches use owner-listed models even at or above the foreman rank.
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const FAIL = "Overall verdict: FAIL\n1. the parser drops the last line\n";
// foreman tier 1; `above` tier 0; builder models tier 3
const RANKS = [{ match: "above", tier: 0 }, { match: "foreman", tier: 1 }, { match: "*", tier: 3 }];
// map A: the builder's strong rung is the foreman's own model; map B: it ranks above the foreman
const MAPS = { A: "fake/foreman", B: "fake/above" } as const;
type Map_ = keyof typeof MAPS;
type Rig = Awaited<ReturnType<typeof r11Rig>>;

const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();

async function rig(t: Parameters<typeof r11Rig>[0], map: Map_): Promise<Rig> {
  const roles = { explorer: { model: "fake/explorer" }, reviewer: { model: "fake/reviewer" }, builder: { model: ["fake/builder", MAPS[map]] } };
  const base = reviewAllowOpts();
  return r11Rig(t, { default: "standard", revisionRounds: { standard: 1 } }, {
    piExtra: { registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(name, def) },
    ctx: { ...base.ctx, model: { provider: "fake", id: "foreman" } },
    config: { providers: { fake: { review: { model: "m" }, roles, ranks: RANKS } } },
  });
}

const builder = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ agent: "builder", task: "build it", ...extra });

/** A builder run, then a reviewer that ends with FAIL (no reviewer when `review` is false). */
async function built(a: Rig, summary = "built", review = true): Promise<void> {
  const b = builder();
  const l = await a.launch(b);
  assert.equal(l.res, undefined, l.res?.reason);
  await a.started(l.id, b, "run-b");
  a.end({ runId: "run-b", agent: "builder", status: "completed", success: true, summary });
  if (!review) return;
  const r = { agent: "reviewer", task: "review items 1" };
  const first = await a.launch(r);
  assert.equal(first.res, undefined, first.res?.reason);
  await a.started(first.id, r, "run-r1");
  a.end({ runId: "run-r1", agent: "reviewer", status: "completed", success: true, output: FAIL });
}



const texts = (res: unknown): string => ((res as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");
const CONTEXT_REPORT = "RUNG_UP: context\nDone: first half";
const HANDOFF_START = "[pi-foreman rung-up handoff] The previous builder run run-b stopped (context).";

for (const map of ["A", "B"] as const) {
  test(`FAIL revision proposes the listed ${MAPS[map]} regardless of the foreman's rank`, async (t) => {
    const a = await rig(t, map);
    await built(a);
    const denied = await a.launch(builder({ model: "fake/builder" }));
    assert.match(denied.res?.reason ?? "", /model_below_floor.*review_fail/);
    const rev = builder();
    const { id, res } = await a.launch(rev);
    assert.equal(res, undefined, res?.reason);
    assert.equal(rev.model, MAPS[map]);
    assert.deepEqual(a.events("rung_up").map((r) => [r.from, r.to, r.reason]), [["fake/builder", MAPS[map], "review_fail"]]);
    assert.match(texts(await a.started(id, rev, "run-b2")), /strong: review_fail; picked by harness/);
  });
}

test("chain builder -> reviewer -> builder as the first launch of the session: refused as a group review launch", async (t) => {
  const a = await rig(t, "A");
  const chain = { chain: [builder(), { agent: "reviewer", task: "review items 1" }, builder({ task: "fix it" })] };
  const { res } = await a.launch(chain);
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /\[review_single_launch\]/);
  assert.equal(a.events("launch_sizing").length, 0);
});

// D28: the climb refusal counts as one of the state's two refusals; an interactive input resets nothing
test("finish gate after FAIL, the climb is offered, counts toward two refusals (an input between), then ceremony_incomplete", async (t) => {
  const a = await rig(t, "A");
  await built(a);
  await commands.get("ceremony")!.handler("standard", a.ctx);
  type R = { continue?: boolean; entries?: { customType?: string }[] } | undefined;
  const settle1 = async (): Promise<R> => (await a.fire("agent_before_settle", { outcome: "completed", entries: [] })) as R;
  const owner = () => a.fire("input", { source: "interactive", text: "next" });
  const refusing = (r: R) => r?.continue === true && r.entries?.some((e) => e.customType === "pi-foreman-ceremony-gate") === true;
  const turns: R[] = [];
  for (let i = 0; i < 8 && turns.filter(refusing).length < 1; i++) turns.push(await settle1()); // the stop guard's reminder comes first
  assert.ok(a.events("finish_refused").some((r) => r.climb_available === true));
  await owner();
  assert.equal(refusing(await settle1()), true, "second refusal after an interactive input");
  await owner();
  const third = await settle1();
  assert.notEqual(third?.continue, true, "the third turn end goes through");
  assert.deepEqual((third?.entries ?? []).map((e) => e.customType), ["pi-foreman-ceremony-incomplete"]);
  assert.equal(a.events("finish_refused").length, 2);
  assert.equal(a.events("finish_refused").filter((r) => r.climb_available === true).length, 2);
  assert.ok(a.events("ceremony_incomplete").length >= 1);
  await owner();
  assert.notEqual((await settle1())?.continue, true, "an input after the notice brings no new refusal");
  assert.equal(a.events("finish_refused").length, 2);
});

test("RUNG_UP: context, a named weak entry with reason keeps the report, once", async (t) => {
  const a = await rig(t, "A");
  await built(a, CONTEXT_REPORT, false);
  const rel = builder({ task: "go on", model: "fake/builder", reason: "small rest" });
  const { id, res } = await a.launch(rel);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rel.model, "fake/builder");
  assert.deepEqual(a.events("launch_refused"), []);
  assert.deepEqual(a.events("rung_up"), []);
  assert.deepEqual(a.events("rung_top"), []);
  assert.match(rel.task as string, /\[end of handoff\]\ngo on\n/);
  assert.ok((rel.task as string).includes(HANDOFF_START), rel.task as string);
  assert.match(texts(await a.started(id, rel, "run-b2")), /builder on fake\/builder \(default: handoff; picked by foreman\)/);
  // used up: the next relaunch gets none
  const again = builder({ task: "more", model: "fake/builder", reason: "small rest" });
  assert.equal((await a.launch(again)).res, undefined);
  assert.doesNotMatch(again.task as string, /rung-up handoff/);
  assert.equal(a.events("rung_top").length, 0);
});

test("RUNG_UP: context, the proposal uses the strong entry and prepends the handoff", async (t) => {
  const a = await rig(t, "A");
  await built(a, CONTEXT_REPORT, false);
  const rel = builder({ task: "go on" });
  const { res } = await a.launch(rel);
  assert.equal(res, undefined, res?.reason);
  assert.equal(rel.model, "fake/foreman");
  assert.ok((rel.task as string).startsWith(HANDOFF_START), rel.task as string);
  assert.match(rel.task as string, /\[end of handoff\]\ngo on\n/);
  assert.deepEqual(a.events("rung_up").map((r) => [r.from, r.to, r.reason]), [["fake/builder", "fake/foreman", "context"]]);
});
