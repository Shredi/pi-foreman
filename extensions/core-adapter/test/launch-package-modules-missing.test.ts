// The launch hook refuses a subagent launch with launch_refused:package_modules_missing when the package root lacks the runner preload; a complete root launches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewAllowOpts } from "./_r11rig.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp, rmTestTmp, waitQuiet } from "./_tmpbase.ts";
import coreAdapter from "../index.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { RUNNER_PRELOAD } from "../registry.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

test("a launch from a package root without the runner preload is refused, and goes through once the file exists", async (t) => {
  const keys = ["PI_FOREMAN_PYTHON", "PI_FOREMAN_STATE_DIR", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_CHILD"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const root = fs.realpathSync(mkTestTmp("pf-lmodel-"));
  let shutdown: (() => Promise<unknown>) | undefined;
  t.after(async () => {
    // t.after hooks run in registration order, so shutdown and the quiescence wait live in this one hook,
    // before the removal: the dir must have stopped changing before it is deleted.
    try { await shutdown?.(); } catch { /* best effort */ }
    await waitQuiet(path.join(root, "agent", "pi-foreman", "state"));
    rmTestTmp(root);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  const project = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(project, ".workflow"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_CHILD;
  const pkgRoot = path.join(root, "pkg");
  fs.mkdirSync(path.join(pkgRoot, "node_modules"), { recursive: true });
  const roles = Object.fromEntries(["explorer", "builder", "reviewer"].map((r) => [r, { model: `fake/${r}` }]));
  fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ providers: { fake: { review: { model: "m" }, roles } }, trace: { enabled: true }, ceremony: { launchWait: "detach" } }));
  const handlers = new Map<string, Handler>();
  const pi = {
    events: { on: () => undefined, emit: () => undefined },
    on: (n: string, h: Handler) => {
      const prev = handlers.get(n);
      handlers.set(n, prev ? async (e, c) => (await prev(e, c)) ?? (await h(e, c)) : h);
    },
    registerCommand: () => undefined,
    registerTool: () => undefined,
    getActiveTools: () => [] as string[],
    getAllTools: () => [{ name: "bash" }, { name: "subagent" }],
    setActiveTools: () => undefined,
    setModel: async () => true,
    setThinkingLevel: () => undefined,
    sendMessage: () => undefined,
  };
  // no host pressure sampling: a loaded CI runner must not defer the launch (a missing pressure file reads as ok)
  coreAdapter(pi as never, { launchPkgRoot: pkgRoot, pressureRun: async () => ({ ok: true, text: "" }), spawner: probeSpawner() });
  const ctx = {
    sessionManager: { getSessionId: () => "lmodel-session", getSessionFile: () => undefined },
    cwd: project,
    model: { provider: "fake", id: "foreman" },
    mode: "tui",
    hasUI: true,
    isProjectTrusted: () => false,
    isIdle: () => true,
    modelRegistry: reviewAllowOpts().ctx.modelRegistry,
    ui: { notify: () => undefined, confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined },
  };
  await handlers.get("session_start")!({ reason: "startup" }, ctx);
  shutdown = async () => handlers.get("session_shutdown")?.({}, ctx);
  const input: Record<string, unknown> = { agent: "explorer", task: "look" };
  await handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "subagent", arguments: input }] } }, ctx);
  const refused = (await handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "c1", input }, ctx)) as { block?: boolean; reason?: string } | undefined;
  assert.equal(refused?.block, true, JSON.stringify(refused));
  assert.match(String(refused?.reason), /\[launch_refused:package_modules_missing\]/);
  assert.ok(String(refused?.reason).includes(pkgRoot), String(refused?.reason));
  const file = path.join(pkgRoot, ...RUNNER_PRELOAD);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "export {};\n");
  const input2: Record<string, unknown> = { agent: "explorer", task: "look again" };
  await handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "subagent", arguments: input2 }] } }, ctx);
  assert.equal(await handlers.get("tool_call")!({ toolName: "subagent", toolCallId: "c2", input: input2 }, ctx), undefined);
});
