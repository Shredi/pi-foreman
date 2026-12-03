// D273: roles.<role>.promptAppend reaches the launched child as its own system section, with the same bytes on every request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

process.env.PI_OFFLINE = "1";

type T = { after(fn: () => void | Promise<void>): void };

async function childRig(t: T, roles: Record<string, unknown>) {
  const saved = process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
    else process.env.PI_SUBAGENT_EXTENSION_BINDINGS = saved;
  });
  process.env.PI_SUBAGENT_EXTENSION_BINDINGS = JSON.stringify({ "pi-foreman/1": { foremanSession: "fs-1", workspace: "/w", role: "builder", launchId: "L1", kind: "first", model: null } });
  return r11Rig(t, {}, { child: true, ctx: reviewAllowOpts().ctx, config: { ...reviewAllowOpts().config, roles }, deps: { mcpChild: { resolveRoot: () => null } } });
}

const turn = async (rig: Awaited<ReturnType<typeof childRig>>): Promise<Record<string, string>> => {
  const event = { prompt: "go", systemPromptOptions: { sections: {} as Record<string, string> } };
  await rig.fire("before_agent_start", event);
  return event.systemPromptOptions.sections;
};

test("a child with promptAppend gets the text as its own section, byte-identical on every request", async (t) => {
  const rig = await childRig(t, { builder: { promptAppend: "  Always answer in German.\n" } });
  const first = await turn(rig);
  assert.equal(first["pi-foreman-role"], "Always answer in German.");
  const second = await turn(rig);
  assert.equal(second["pi-foreman-role"], first["pi-foreman-role"]);
});

test("a child without promptAppend gets no role section", async (t) => {
  const rig = await childRig(t, { builder: {} });
  assert.equal((await turn(rig))["pi-foreman-role"], undefined);
});

test("another role's promptAppend does not reach this child", async (t) => {
  const rig = await childRig(t, { builder: {}, reviewer: { promptAppend: "reviewer only" } });
  assert.equal((await turn(rig))["pi-foreman-role"], undefined);
});
