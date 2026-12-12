// A launch timeout the cap cut (ceremony.launchTimeoutCapMinutes, default 120 = 7 200 000 ms) is told in that launch's result, next to the model-switch lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const CAP_MS = 120 * 60_000;
const texts = (res: unknown): string => ((res as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

test("the launch result names a time limit the cap cut, and nothing at or below the cap", async (t) => {
  const base = reviewAllowOpts();
  const a = await r11Rig(t, { default: "standard" }, { ctx: { ...base.ctx, model: { provider: "fake", id: "foreman" } }, config: { providers: { fake: { review: { model: "m" }, roles: { reviewer: { model: "fake/reviewer" }, builder: { model: "fake/builder" } } } } } });

  await t.test("above the cap: the line names the asked and the written value and the key", async () => {
    const input = { agent: "reviewer", task: "review item 1", timeoutMs: CAP_MS + 60_000 };
    const { id, res } = await a.launch(input);
    assert.equal(res, undefined, res?.reason);
    const text = texts(await a.started(id, input, "run-t1"));
    assert.match(text, new RegExp(`^pi-foreman: the time limit ${CAP_MS + 60_000} ms asked for the reviewer was cut to ${CAP_MS} ms by ceremony\\.launchTimeoutCapMinutes\\.$`, "m"));
    assert.equal(a.events("launch_timeout").length, 1, "the trace event stays");
  });

  await t.test("a tasks launch above the cap: the line names the tasks launch, not a role", async () => {
    const input = { tasks: [{ agent: "builder", task: "build item 5" }], timeoutMs: CAP_MS + 60_000 };
    const { id, res } = await a.launch(input);
    assert.equal(res, undefined, res?.reason);
    const text = texts(await a.started(id, input, "run-t5"));
    assert.match(text, new RegExp(`^pi-foreman: the time limit ${CAP_MS + 60_000} ms asked for the tasks launch was cut to ${CAP_MS} ms by ceremony\\.launchTimeoutCapMinutes\\.$`, "m"));
    assert.doesNotMatch(text, /asked for the tasks was/);
  });

  await t.test("in options (moved up by D96): the same line", async () => {
    const input = { agent: "reviewer", task: "review item 2", options: { timeoutMs: CAP_MS * 2 } };
    const { id } = await a.launch(input);
    assert.match(texts(await a.started(id, input, "run-t2")), /the time limit 14400000 ms asked for the reviewer was cut to 7200000 ms/);
  });

  await t.test("at the cap and below it: no line", async () => {
    for (const [n, ms] of [[3, CAP_MS], [4, 30 * 60_000]] as const) {
      const input = { agent: "reviewer", task: `review item ${n}`, timeoutMs: ms };
      const { id } = await a.launch(input);
      assert.doesNotMatch(texts(await a.started(id, input, `run-t${n}`)), /was cut to/);
    }
  });
});
