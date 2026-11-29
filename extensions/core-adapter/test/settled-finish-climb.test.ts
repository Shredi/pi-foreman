// Ledger finish-stale-checkouts item 3: the climb refusal (own checkout at FAIL, builder on its bottom rung) adds no path sentence: the hint already gives the reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const FAIL = "Overall verdict: FAIL\n1. the parser drops the last line\n";
const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();

test("the climb refusal for an own FAIL stays as before (the hint already gives the reason; no path sentence)", async (t) => {
  const roles = { explorer: { model: "fake/explorer" }, reviewer: { model: "fake/reviewer" }, builder: { model: "fake/builder", strong: { model: "fake/foreman" } } };
  const base = reviewAllowOpts();
  const a = await r11Rig(t, { default: "standard", revisionRounds: { standard: 1 } }, {
    piExtra: { registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(name, def) },
    ctx: { ...base.ctx, model: { provider: "fake", id: "foreman" } },
    config: { providers: { fake: { review: { model: "m" }, roles, ranks: [{ match: "above", tier: 0 }, { match: "foreman", tier: 1 }, { match: "*", tier: 3 }] } }, ladder: { childPolicy: "at-or-below", strongOnRevision: true } },
  });
  const b = { agent: "builder", task: "build it" };
  const l = await a.launch(b);
  assert.equal(l.res, undefined, l.res?.reason);
  await a.started(l.id, b, "run-b");
  a.end({ runId: "run-b", agent: "builder", status: "completed", success: true, summary: "built" });
  const r = { agent: "reviewer", task: "review items 1" };
  const first = await a.launch(r);
  assert.equal(first.res, undefined, first.res?.reason);
  await a.started(first.id, r, "run-r1");
  a.end({ runId: "run-r1", agent: "reviewer", status: "completed", success: true, output: FAIL });
  await commands.get("ceremony")!.handler("standard", a.ctx);
  let content = "";
  for (let i = 0; i < 8 && !content; i++) {
    const res = (await a.fire("agent_before_settle", { outcome: "completed", entries: [] })) as { entries?: { customType?: string; content?: string }[] } | undefined;
    content = (res?.entries ?? []).find((e) => e.customType === "pi-foreman-ceremony-gate")?.content ?? "";
  }
  assert.ok(a.events("finish_refused").some((e) => e.climb_available === true));
  assert.match(content, /Relaunch the builder for the revision; it climbs to its strong rung\.$/, content);
  assert.doesNotMatch(content, /Checkout without a standing PASS/, content);
});
