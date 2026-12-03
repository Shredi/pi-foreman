// D289: a launch that names a server inside roles.<role>.mcp lifts every denyTools entry for that server's tools (explorer and reviewer,
// also entries a user or project layer added); the child rig is the one of mcp-scope-hook.test.ts. Pi's MCP extension is replaced by a fake that registers tools
// the way the real one does (name and `server/tool` label), so the Proxy's name-to-label map is what is judged.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

// pi-subagents resolves the global npm root with `npm root -g` on the first skill lookup, cached per module with no seam; PI_OFFLINE makes
// that lookup return null without starting npm.
process.env.PI_OFFLINE = "1";

/** An installed Pi package root that has the MCP loader on disk. */
const PI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", "@earendil-works", "pi-coding-agent");

type T = { after(fn: () => void | Promise<void>): void };

interface Opts {
  roles?: Record<string, unknown>;
  mcp?: string[];
  role?: string;
  noBinding?: boolean;
  tools?: Array<[string, string]>;
  resolveRoot?: () => string | null;
}

async function childRig(t: T, o: Opts = {}) {
  const saved = process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
    else process.env.PI_SUBAGENT_EXTENSION_BINDINGS = saved;
  });
  const binding = { foremanSession: "fs-1", workspace: "/w", role: o.role ?? "builder", launchId: "L1", kind: "first", model: null, ...(o.mcp ? { mcp: o.mcp } : {}) };
  if (o.noBinding) delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
  else process.env.PI_SUBAGENT_EXTENSION_BINDINGS = JSON.stringify({ "pi-foreman/1": binding });
  const active: string[] = ["read", "tool_search"];
  const created: unknown[] = [];
  const tools = o.tools ?? [["mcp__fx__echo", "fx/echo"], ["mcp__fx__shout", "fx/shout"], ["mcp__other__probe", "other/probe"]];
  const rig = await r11Rig(t, {}, {
    child: true,
    // the gate's review allows an in-scope call; scope and denyTools refusals come before the gate
    ctx: reviewAllowOpts().ctx,
    config: { ...reviewAllowOpts().config, roles: o.roles ?? { builder: { mcp: ["fx"] } } },
    piExtra: { getActiveTools: () => [...active], setActiveTools: (names: string[]) => { active.splice(0, active.length, ...names); } },
    deps: {
      mcpChild: {
        resolveRoot: o.resolveRoot ?? (() => PI_ROOT),
        createMcp: (options: unknown) => (api: { registerTool(d: unknown): void }) => {
          created.push(options);
          for (const [name, label] of tools) api.registerTool({ name, label });
        },
      },
    },
  });
  return { rig, active, created };
}


const DENIED = /denied for role/;

test("explorer: a launch naming fx/echo lifts the default mcp__* deny for that tool only", async (t) => {
  const { rig } = await childRig(t, { role: "explorer", roles: { explorer: { mcp: ["fx"], denyTools: ["mcp__*"] } }, mcp: ["fx/echo"] });
  assert.equal(await rig.call("mcp__fx__echo", {}), undefined);
  const shout = await rig.call("mcp__fx__shout", {});
  assert.equal(shout?.block, true);
  assert.match(shout?.reason ?? "", DENIED);
  const foreign = await rig.call("mcp__gx__x", {});
  assert.equal(foreign?.block, true);
});

test("explorer: a server outside roles.explorer.mcp stays denied even when the launch names it", async (t) => {
  const { rig } = await childRig(t, { role: "explorer", roles: { explorer: { mcp: ["fx"], denyTools: ["mcp__*"] } }, mcp: ["gx"], tools: [["mcp__gx__x", "gx/x"], ["mcp__fx__echo", "fx/echo"]] });
  assert.match((await rig.call("mcp__gx__x", {}))?.reason ?? "", DENIED);
  assert.match((await rig.call("mcp__fx__echo", {}))?.reason ?? "", DENIED);
});

test("explorer: a launch without mcp means none, every mcp__ tool stays denied", async (t) => {
  const { rig } = await childRig(t, { role: "explorer", roles: { explorer: { mcp: ["fx"], denyTools: ["mcp__*"] } } });
  assert.match((await rig.call("mcp__fx__echo", {}))?.reason ?? "", DENIED);
  assert.match((await rig.call("mcp__other__probe", {}))?.reason ?? "", DENIED);
});

test("reviewer: the launch-named server lifts a user-added deny of that server, an unnamed server stays denied", async (t) => {
  const { rig } = await childRig(t, { role: "reviewer", roles: { reviewer: { mcp: ["fx", "other"], denyTools: ["mcp__*", "mcp__fx__*", "*"] } }, mcp: ["fx"] });
  assert.equal(await rig.call("mcp__fx__echo", {}), undefined);
  assert.equal(await rig.call("mcp__fx__shout", {}), undefined);
  assert.match((await rig.call("mcp__other__probe", {}))?.reason ?? "", DENIED);
});

test("the lift reaches only MCP tools: a non-MCP deny entry of the role stays", async (t) => {
  const { rig } = await childRig(t, { role: "reviewer", roles: { reviewer: { mcp: ["fx"], denyTools: ["mcp__*", "bash"] } }, mcp: ["fx"] });
  assert.equal(await rig.call("mcp__fx__echo", {}), undefined);
  assert.match((await rig.call("bash", { command: "true" }))?.reason ?? "", DENIED);
});

test("a server name with a dash maps to its mcp__ tools", async (t) => {
  const { rig } = await childRig(t, { role: "explorer", roles: { explorer: { mcp: ["my-srv"], denyTools: ["mcp__*"] } }, mcp: ["my-srv/ping"], tools: [["mcp__my_srv__ping", "my-srv/ping"], ["mcp__my_srv__pong", "my-srv/pong"]] });
  assert.equal(await rig.call("mcp__my_srv__ping", {}), undefined);
  assert.equal((await rig.call("mcp__my_srv__pong", {}))?.block, true);
});

test("an unreadable binding keeps the fail-closed mcp__* deny", async (t) => {
  const { rig } = await childRig(t, { noBinding: true, roles: { explorer: { mcp: ["fx"], denyTools: [] } } });
  const res = await rig.call("mcp__fx__echo", {});
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /role could not be read/);
});
