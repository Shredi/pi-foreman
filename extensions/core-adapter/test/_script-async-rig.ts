// A rig for the asynchronous foreman_script tests (script-async.test.ts, script-detach.test.ts): the owner's dialog is answered by hand,
// messages the session sends are collected, and Pi events can be fired.
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp, rmTestTmp, waitQuiet } from "./_tmpbase.ts";
import coreAdapter from "../index.ts";
import { patientGit, patientSpawner } from "./_light-spawner.ts";
import type { Spawner } from "../spawn.ts";
import { openDialogFile } from "../opendialog.ts";

export type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
export type Result = { details?: Record<string, unknown>; content: { text: string }[]; isError?: boolean };
type Tool = { name: string; execute: (...a: unknown[]) => Promise<Result> };
export type Sent = { message: Record<string, unknown>; opts: Record<string, unknown> };

const KEYS = ["PI_FOREMAN_PYTHON", "PI_FOREMAN_STATE_DIR", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_CHILD", "PI_FOREMAN_HANDOFF_DIR", "PI_FOREMAN_PARENT_INTERCOM", "HERDR_ENV", "HERDR_PANE_ID"];
export const SCRIPT = ".workflow/scratch/set-key.sh";
export const TEXTS = { description: "Sets one key in the user config.", risk: "A wrong value in the user config.", undo: "Run the script again with the old value." };

export interface AsyncRigOpts {
  /** The script text; default: logs `mode:<arg>` per run into ran.txt and prints a line. */
  script?: (mark: string) => string;
  hasUI?: boolean;
  mode?: string;
  /** Makes the calls of the rig's spawner. */
  baseSpawner?: Spawner;
}

export async function asyncRig(t: import("node:test").TestContext, o: AsyncRigOpts = {}) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const root = fs.realpathSync(mkTestTmp("pf-scriptasync-"));
  patientGit();
  let shutdownDone = false;
  const handlers = new Map<string, Handler>();
  let ctxRef: unknown;
  t.after(async () => {
    try { if (!shutdownDone) await handlers.get("session_shutdown")?.({}, ctxRef); } catch { /* best effort */ }
    await waitQuiet(path.join(root, "agent", "pi-foreman", "state"));
    rmTestTmp(root);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  const project = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  const scratch = path.join(project, ".workflow", "scratch");
  for (const d of [scratch, path.join(project, ".git"), agentDir]) fs.mkdirSync(d, { recursive: true });
  const mark = path.join(root, "ran.txt");
  const file = path.join(project, SCRIPT);
  const text = o.script ? o.script(mark) : `# honours --dry-run\necho "mode:\${1:-real}" >> '${mark}'\necho "would set the key ($1)"\n`;
  fs.writeFileSync(file, text);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  for (const k of ["PI_SUBAGENT_CHILD", "PI_FOREMAN_HANDOFF_DIR", "PI_FOREMAN_PARENT_INTERCOM", "HERDR_PANE_ID"]) delete process.env[k];
  process.env.HERDR_ENV = "1";
  fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ trace: { enabled: true } }));
  const tools = new Map<string, Tool>();
  const blocked: { active: boolean; label?: string }[] = [];
  const sent: Sent[] = [];
  const state = { idle: true, sendThrows: false, staleIdle: false, ignoreAbort: false };
  const pi = {
    events: { on: () => undefined, emit: (ch: string, d: unknown) => { if (ch === "herdr:blocked") blocked.push(d as { active: boolean; label?: string }); } },
    on: (n: string, h: Handler) => {
      const prev = handlers.get(n);
      handlers.set(n, !prev ? h : n === "tool_call" ? async (e, c) => (await prev(e, c)) ?? (await h(e, c)) : async (e, c) => { const r = await prev(e, c); const r2 = await h(e, c); return r ?? r2; });
    },
    registerCommand: () => undefined,
    registerTool: (x: Tool) => void tools.set(x.name, x),
    getActiveTools: () => [] as string[],
    getAllTools: () => [{ name: "bash" }, { name: "subagent" }],
    setActiveTools: () => undefined,
    setModel: async () => true,
    setThinkingLevel: () => undefined,
    getThinkingLevel: () => "high",
    sendMessage: (m: unknown, opts: unknown) => {
      if (state.sendThrows) throw new Error("stale session");
      sent.push({ message: m as Record<string, unknown>, opts: opts as Record<string, unknown> });
    },
  };
  coreAdapter(pi as never, { pressureRun: async () => ({ ok: true, text: "" }), spawner: patientSpawner(undefined, o.baseSpawner) });
  const dialogs: { title: string; choices: string[]; signal?: AbortSignal; answer: (v: string | undefined) => void }[] = [];
  const notices: string[] = [];
  const ctx = {
    sessionManager: { getSessionId: () => "script-async-session", getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] },
    cwd: project,
    model: { provider: "fake", id: "foreman" },
    mode: o.mode ?? "tui",
    hasUI: o.hasUI ?? true,
    isProjectTrusted: () => false,
    isIdle: () => {
      if (state.staleIdle) throw new Error("stale context");
      return state.idle;
    },
    modelRegistry: { find: () => undefined, getProviderAuthStatus: () => ({ configured: false }) },
    ui: {
      notify: (m: string) => {
        if (state.staleIdle) throw new Error("stale context");
        notices.push(m);
      },
      confirm: async () => false,
      select: (title: string, choices: string[], opts?: { signal?: AbortSignal }) => {
        if (!title.startsWith("Run the owner script")) return Promise.resolve(undefined);
        return new Promise<string | undefined>((resolve) => {
          const d = { title, choices, signal: opts?.signal, answer: resolve };
          dialogs.push(d);
          if (!state.ignoreAbort) opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
        });
      },
      input: async () => undefined,
      setStatus: () => undefined,
      setWidget: () => undefined,
    },
  };
  ctxRef = ctx;
  await handlers.get("session_start")!({ reason: "startup" }, ctx);
  const raw = tools.get("foreman_script");
  const call = (params: Record<string, unknown>, signal?: AbortSignal): Promise<Result> => raw!.execute("c1", params, signal, undefined, ctx);
  const stateDir = path.join(agentDir, "pi-foreman", "state");
  const trace = (event: string): Record<string, unknown>[] => {
    const f = fs.existsSync(stateDir) ? fs.readdirSync(stateDir).find((n) => n.startsWith("trace-") && n.endsWith(".jsonl")) : undefined;
    const all = f ? fs.readFileSync(path.join(stateDir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
    return all.filter((r) => r.event === event);
  };
  const until = async (cond: () => boolean, ms = 8000): Promise<void> => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await new Promise((res) => setTimeout(res, 10));
    if (!cond()) throw new Error("condition not met in time");
  };
  return {
    call,
    propose: () => call({ action: "propose", path: SCRIPT, ...TEXTS }),
    dialogs,
    notices,
    sent,
    wakes: (): Sent[] => sent.filter((m) => m.message.customType === "foreman_wake"),
    blocked,
    state,
    trace,
    until,
    file,
    text,
    mark,
    agentDir,
    root,
    project,
    fire: (ev: string, payload: unknown = {}) => handlers.get(ev)!(payload, ctx),
    shutdown: async () => {
      shutdownDone = true;
      return handlers.get("session_shutdown")!({}, ctx);
    },
    runs: (): string[] => (fs.existsSync(mark) ? fs.readFileSync(mark, "utf8").split("\n").filter(Boolean) : []),
    /** The open-dialog file of the session when it exists (the restart re-ask reads it). */
    openDialogFile: (): string | null => {
      const f = openDialogFile(agentDir, "script-async-session");
      return fs.existsSync(f) ? f : null;
    },
  };
}

export type AsyncRig = Awaited<ReturnType<typeof asyncRig>>;
export const textOf = (r: Result): string => r.content[0]?.text ?? "";
export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
