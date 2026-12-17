// /foreman doctor and the compaction overrides setup wrote: drift per settings file, and the "Pi model data not found" line.
// Temp dirs only; PI_FOREMAN_PI_AI_DATA keeps the discovery hermetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { rmTestTmp, trackedTmp, waitQuiet } from "./_tmpbase.ts";
import { compactionLines } from "../doctorlines.ts";
import coreAdapter from "../index.ts";
import { probeSpawner } from "./_probe-memo.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
let sessions = 0;

function harness(t: { after(fn: () => unknown): void }, dataEnv: string) {
  const keys = ["PI_FOREMAN_PYTHON", "PI_FOREMAN_STATE_DIR", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_CHILD", "PI_FOREMAN_PI_AI_DATA"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const shutdowns: (() => Promise<unknown>)[] = [];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-cdoc-")));
  t.after(async () => {
    for (const s of shutdowns) try { await s(); } catch { /* best effort */ }
    await waitQuiet(path.join(root, "x", "agent", "pi-foreman", "state"));
    rmTestTmp(root);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  const project = path.join(root, "project");
  const agentDir = path.join(root, "x", "agent");
  fs.mkdirSync(path.join(project, ".workflow"), { recursive: true });
  fs.mkdirSync(path.join(agentDir, "pi-foreman"), { recursive: true });
  fs.mkdirSync(path.join(project, ".pi"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_CHILD;
  process.env.PI_FOREMAN_PI_AI_DATA = dataEnv === "present" ? root : path.join(root, "no-such-dir");
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const pi = {
    on: (n: string, h: Handler) => void handlers.set(n, h),
    registerCommand: (n: string, c: { handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(n, c),
    registerTool: () => undefined,
    getActiveTools: () => [] as string[],
    getAllTools: () => [{ name: "bash" }],
    setActiveTools: () => undefined,
    setModel: async () => true,
    setThinkingLevel: () => undefined,
    sendMessage: () => undefined,
  };
  coreAdapter(pi as never, { piVersion: async () => "1.2.0", spawner: probeSpawner() });
  const notes: { text: string; level: string }[] = [];
  const sessionId = `cdoc-session-${++sessions}`;
  const ctx = {
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
    cwd: project,
    model: undefined,
    mode: "tui",
    hasUI: true,
    isProjectTrusted: () => false,
    isIdle: () => true,
    modelRegistry: { find: () => undefined, getProviderAuthStatus: () => ({ configured: false }) },
    ui: { notify: (m: string, level: string) => void notes.push({ text: m, level }), confirm: async () => false },
  };
  const doctor = async (): Promise<string> => {
    await handlers.get("session_start")!({ reason: "startup" }, ctx);
    shutdowns.push(async () => handlers.get("session_shutdown")?.({}, ctx));
    await commands.get("foreman")!.handler("doctor", ctx);
    return notes.pop()!.text;
  };
  return { agentDir, project, doctor };
}

const settingsWith = (file: string, reserve: number): void =>
  fs.writeFileSync(file, JSON.stringify({ compaction: { modelOverrides: { "p/m": { reserveTokens: reserve } } } }));

test("doctor: compaction drift is checked in the global and the project settings file", async (t) => {
  const h = harness(t, "present");
  const globalFile = path.join(h.agentDir, "settings.json");
  const projectFile = path.join(h.project, ".pi", "settings.json");
  settingsWith(globalFile, 1000);
  settingsWith(projectFile, 2000);
  const managed = { entries: { [globalFile]: { compactionDerived: { "p/m": 1000 } }, [projectFile]: { compactionDerived: { "p/m": 2000 } } } };
  fs.writeFileSync(path.join(h.agentDir, "pi-foreman", "managed.json"), JSON.stringify(managed));
  const clean = await h.doctor();
  assert.ok(clean.includes(`compaction overrides written by setup in ${globalFile} are in sync`), clean);
  assert.ok(clean.includes(`compaction overrides written by setup in ${projectFile} are in sync`), clean);
  settingsWith(projectFile, 9999);
  const drifted = await h.doctor();
  assert.ok(drifted.includes(`compaction override in ${projectFile} differs from what setup wrote: p/m`), drifted);
  assert.ok(drifted.includes(`written by setup in ${globalFile} are in sync`), "the global file is still fine");
});

for (const layer of ["user", "project"]) {
  function bomSettings(reserveTokens: number) {
    const root = trackedTmp("pf-cdoc-bom-");
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "project");
    const projectBase = path.join(cwd, ".pi");
    fs.mkdirSync(path.join(agentDir, "pi-foreman"), { recursive: true });
    fs.mkdirSync(projectBase, { recursive: true });
    const file = path.join(layer === "user" ? agentDir : projectBase, "settings.json");
    fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ compaction: { modelOverrides: { "p/m": { reserveTokens } } } }));
    return { agentDir, cwd, file };
  }

  test(`doctor: managed compaction drift reads BOM ${layer} settings`, () => {
    const { agentDir, cwd, file } = bomSettings(1000);
    fs.writeFileSync(path.join(agentDir, "pi-foreman", "managed.json"), JSON.stringify({ entries: { [file]: { compactionDerived: { "p/m": 1000 } } } }));
    const out = compactionLines(agentDir, { cwd }).join("\n");
    assert.match(out, /^OK   compaction overrides written by setup/m, out);
  });

  test(`doctor: compaction reserve checks read BOM ${layer} settings`, () => {
    const { agentDir, cwd, file } = bomSettings(800000);
    const out = compactionLines(agentDir, { cwd, window: () => 200000 }).join("\n");
    assert.ok(out.includes(`FAIL compaction reserve 800000 for p/m (in ${file}) is at or above the window 200000 Pi lists for it`), out);
  });
}

test("doctor: prints a line when Pi model data cannot be found, none when it can", async (t) => {
  const missing = await harness(t, "missing").doctor();
  assert.ok(missing.includes("compaction: Pi model data not found; registry-derived overrides skipped (set PI_FOREMAN_PI_AI_DATA or PI_FOREMAN_PI_BIN)"), missing);
  const present = await harness(t, "present").doctor();
  assert.ok(!present.includes("Pi model data not found"), present);
});

test("doctor: a reserve at or above the window Pi lists for its model names the model, the reserve and the window", async (t) => {
  const h = harness(t, "present");
  const globalFile = path.join(h.agentDir, "settings.json");
  // the user's models.json lists p/m at 200K; the catalog says 1M (the registry file sits next to the data folder)
  fs.writeFileSync(path.join(h.agentDir, "models.json"), JSON.stringify({ providers: { p: { modelOverrides: { m: { contextWindow: 200000 } } } } }));
  fs.writeFileSync(path.join(h.agentDir, "..", "..", "p.json"), JSON.stringify({ "openai-completions": { "chat:m": { contextWindow: 1000000 } } }));
  settingsWith(globalFile, 800000);
  const out = await h.doctor();
  assert.ok(out.includes(`FAIL compaction reserve 800000 for p/m (in ${globalFile}) is at or above the window 200000 Pi lists for it`), out);
  assert.ok(out.includes("fix: run /foreman setup"), out);
  // a reserve below the window is fine
  settingsWith(globalFile, 50000);
  const ok = await h.doctor();
  assert.ok(!ok.includes("is at or above the window"), ok);
});
