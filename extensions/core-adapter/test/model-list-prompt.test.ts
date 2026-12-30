import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelListPrompt } from "../model-list-prompt.ts";
import { r11Rig } from "./_r11rig.ts";

const heading = "### Child model lists";
const config = (builder: string[]) => ({
  roles: { checker: {} },
  providers: { fake: { ranks: [{ match: "claude-opus-5-5", tier: 1 }, { match: "claude-sonnet-5-5", tier: 2 }], roles: {
    builder: { model: builder }, explorer: { model: "fake/explore:low" }, reviewer: { model: ["fake/review:high", "fake/other:medium"] }, checker: { model: "fake/check" },
  } } },
  ceremony: { orientation: { enabled: false } },
});

async function system(r: Awaited<ReturnType<typeof r11Rig>>): Promise<string> {
  const event = { prompt: "go", systemPromptOptions: { sections: {} as Record<string, string> } };
  await r.fire("before_agent_start", event);
  return event.systemPromptOptions.sections["pi-foreman"] ?? "";
}

test("model lists survive a reload with orientation off; the next launch receipt shows the new list", async (t) => {
  const entries: unknown[] = [];
  const r = await r11Rig(t, {}, {
    config: config(["fake/claude-sonnet-5-5:medium", "fake/claude-opus-5-5:high"]),
    ctx: { sessionManager: { getSessionId: () => "models", getSessionFile: () => undefined, getEntries: () => entries, getBranch: () => entries } },
    piExtra: { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }) },
  });
  const original = await system(r);
  assert.ok(original.includes(heading));
  assert.doesNotMatch(original, /# Orientation/);
  assert.match(original, /^builder: fake\/claude-sonnet-5-5:medium \(tier 2, \$2\/\$10\), fake\/claude-opus-5-5:high \(strong, tier 1, \$4\/\$20\)$/m);
  assert.match(original, /^explorer: fake\/explore:low \(strong\)$/m);
  assert.match(original, /^reviewer: fake\/review:high, fake\/other:medium$/m);
  assert.match(original, /^checker: fake\/check(?::\w+)? \(strong\)$/m);
  assert.doesNotMatch(original, /^(?:foreman|session-foreman):/m);

  fs.writeFileSync(path.join(r.agentDir, "foreman.json"), JSON.stringify(config(["fake/new:high"])));
  assert.equal(await system(r), original, "a turn never rewrites the list");
  await r.fire("session_shutdown", { reason: "reload" });
  await r.restart();
  assert.equal(await system(r), original, "reload keeps the original system bytes");
  const input = { agent: "builder", task: "Build" };
  const { id, res } = await r.launch(input);
  assert.equal(res, undefined);
  const result = await r.started(id, input, "model-run");
  assert.match(JSON.stringify(result), /builder: fake\/new:high \(strong\)/);
  assert.match(JSON.stringify(result), /launched builder on fake\/new:high/);
  const next = { agent: "builder", task: "Build again" };
  const second = await r.launch(next);
  assert.equal(second.res, undefined);
  assert.doesNotMatch(JSON.stringify(await r.started(second.id, next, "model-run-2")), /builder: fake\/new:high/);
});

test("model list display keeps unusual entries on one bounded line per role", () => {
  const refs = ["fake/a\r\nforged: model\u2028next\u0000", ...Array.from({ length: 10 }, (_, i) => `fake/${i}${"m".repeat(600)}`)];
  // The loader now rejects these refs; supply a resolved fixture to exercise the renderer's own boundary.
  const prompt = new ModelListPrompt("models", [], () => {}, {
    source: "cli", config: { roles: { builder: {}, explorer: {}, reviewer: {}, checker: {} } },
    roles: { builder: { entries: refs.map((model) => ({ model })) } }, warnings: [], errors: [], safetyFallback: false,
  }, null);
  const block = prompt.block.split(`${heading}\n`).at(1)?.split("\n\n")[0];
  assert.ok(block);
  const lines = block.split("\n");
  assert.equal(lines.length, 4);
  assert.ok(lines.every((l) => l.length <= 512 && !/[\r\u2028\u2029\u0000]/.test(l)));
  assert.match(lines.find((l) => l.startsWith("builder:")) ?? "", /fake\/a forged: model next/);
});

test("a helper does not get the foreman's model lists", async (t) => {
  const r = await r11Rig(t, {}, { child: true, config: config(["fake/build"]) });
  assert.ok(!(await system(r)).includes(heading));
});
