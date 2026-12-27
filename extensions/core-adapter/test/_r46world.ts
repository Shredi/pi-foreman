// Shared rig of the R46 slice A tests: the real adapter over one temp world (project, agent dir, optional handoff dir)
// and a fake session file (`entries`, written by pi.appendEntry and read back through getBranch). A second `adapter()`
// call over the same world is a /reload (or a resume, or a fork: `reason`). `sharedWorld` lets the cases of one file start from one
// built state (a snapshot of the files and the session file, put back by a reset).
import assert from "node:assert/strict";
import { after } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import coreAdapter from "../index.ts";
import { planVersionHash } from "../checkpoint.ts";
import { rmTestTmp, waitQuiet } from "./_tmpbase.ts";
import { useGit } from "./_gitask.ts";
import { reportRigErrors, restoreRigEnv, rigTeardown, runRigCleanup } from "./_rig-teardown.ts";
import { plansNamed, runClaimCheck } from "./_claimcheck-rig.ts";
import { patientGit, patientSpawner } from "./_light-spawner.ts";
import { writeFromReport, writeSpec, type RecSpec } from "./_verdict-rig.ts";
import type { Spawner } from "../spawn.ts";
import type { TestRunStopper } from "../testrunowner.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
type Fn = (...a: unknown[]) => Promise<unknown>;
export type Block = { block?: boolean; reason?: string } | undefined;
type Entry = { type: "custom"; customType: string; data: unknown };

export const PLAN = "# Widget\n\n## For the owner\n\nGoal: ship the widget.\n\n## Goal\nShip it.\n\n## Where this belongs\nThe harness.\n";
// The session variables are the shared list (session-env.json); PI_FOREMAN_PYTHON is added here, the preload keeps it.
const SESSION = JSON.parse(fs.readFileSync(new URL("./session-env.json", import.meta.url), "utf8")) as { keys: string[] };
export const KEYS = [...SESSION.keys, "PI_FOREMAN_PYTHON"];
export const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));
let n = 0;

export interface WorldOpts {
  /** PI_FOREMAN_HANDOFF_DIR set (a session opened by another session). */
  handoff?: boolean;
  /** Also PI_FOREMAN_PARENT_INTERCOM: a session opened by a parent (its checkpoint is still the owner's dialog; no parent file approves). */
  parent?: boolean;
  ceremony?: Record<string, unknown>;
  /** Production wiring of the launch snapshot (no `worktreeSnapshot` dependency); by default the rig passes a no-op. */
  realSnapshot?: boolean;
  /** The session has no UI (a headless parent: no pane, no owner dialog). */
  headless?: boolean;
  /** More top-level keys of the agent's foreman.json (e.g. `gate: { childAsk: "deny" }`). */
  config?: Record<string, unknown>;
  /** The adapter's spawner (default: `patientSpawner` of _light-spawner.ts, every limit at least 60 s); a file whose cases do not test the python guards passes _light-spawner.ts. */
  spawner?: Spawner;
  /** Makes the calls of the default spawner; unused when `spawner` is given. */
  baseSpawner?: Spawner;
  /** The session's cwd is this subdirectory of the project (made when the world is built), not the project root. */
  subdir?: string;
  /** Collects the custom messages the adapter sends (`pi.sendMessage`) with their options. */
  sent?: { message: { customType: string; content: string }; options: unknown }[];
  /** Replaces the owner-tagged test-run stop calls (testrunowner.ts); by default the test preload's no-op. */
  testRunStopper?: TestRunStopper;
  /** Use real Git or answer simple gitask questions from the world’s repository files. Default: "none". */
  git?: "real" | "files";
}

export function world(t: { after(fn: () => void | Promise<void>): void }, o: WorldOpts = {}) {
  return makeWorld(t, o, rigTeardown);
}

function makeWorld(t: Parameters<typeof rigTeardown>[0], o: WorldOpts, teardown: typeof rigTeardown) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-r46-")));
  const endGit = useGit(t, root, o.git ?? "none");
  patientGit();
  const shutdowns: (() => Promise<unknown>)[] = [];
  teardown(t, saved, (restoreEnv) => [
    ...shutdowns,
    () => waitQuiet(path.join(root, "agent", "pi-foreman", "state")),
    () => rmTestTmp(`${root}-snap`),
    restoreEnv,
    () => rmTestTmp(root),
    endGit,
  ]);
  const project = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  for (const d of [".git", ".workflow/scratch"]) fs.mkdirSync(path.join(project, d), { recursive: true });
  const ps = path.join(agentDir, "npm", "node_modules", "@gotgenes", "pi-permission-system");
  fs.mkdirSync(path.join(ps, "src"), { recursive: true });
  fs.writeFileSync(path.join(ps, "package.json"), JSON.stringify({ name: "@gotgenes/pi-permission-system" }));
  fs.writeFileSync(path.join(ps, "src", "index.ts"), "export default () => undefined;\n");
  const roles = ["explorer", "builder", "reviewer"];
  fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ providers: { fake: { review: { model: "fake/review" }, roles: Object.fromEntries(roles.map((r) => [r, { model: `fake/${r}` }])) } }, trace: { enabled: true }, radar: { openPrs: { enabled: false } }, ceremony: { launchWait: "detach", default: "heavy", ...o.ceremony }, ...o.config }));
  const sessionId = `r46-${++n}`;
  const sessionFile = path.join(agentDir, "sessions", "--project--", `2026_${sessionId}.jsonl`);
  const handoff = path.join(agentDir, "pi-foreman", "handoffs", "round");
  fs.mkdirSync(handoff, { recursive: true });
  fs.writeFileSync(path.join(handoff, "child"), `${sessionId}\n`);
  fs.writeFileSync(path.join(handoff, "parent"), "parent-session\n");
  const applyEnv = () => {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_INTERCOM_SESSION_ID = sessionId;
    for (const k of ["PI_INTERCOM_STABLE_ID", "PI_SUBAGENT_CHILD", "PI_FOREMAN_PRESSURE_FIXTURE", "HERDR_PANE_ID", "HERDR_ENV"]) delete process.env[k];
    if (o.handoff) process.env.PI_FOREMAN_HANDOFF_DIR = handoff;
    else delete process.env.PI_FOREMAN_HANDOFF_DIR;
    if (o.parent) process.env.PI_FOREMAN_PARENT_INTERCOM = "parent-session";
    else delete process.env.PI_FOREMAN_PARENT_INTERCOM;
  };
  applyEnv();
  if (o.subdir) fs.mkdirSync(path.join(project, o.subdir), { recursive: true });
  const planFile = path.join(project, ".workflow", "scratch", "plan-widget.md");
  fs.writeFileSync(planFile, PLAN);
  fs.writeFileSync(path.join(handoff, "plan.md"), PLAN);
  /** The fake session file: custom entries appended by the adapter. */
  const entries: Entry[] = [];
  const notes: string[] = [];
  const state = { answer: "approve" as string | undefined };

  async function clockPastWorld() {
    const newest = Math.max(...[planFile, ...fs.readdirSync(handoff).map((f) => path.join(handoff, f))].map((f) => fs.statSync(f).mtimeMs));
    while (Date.now() <= Math.ceil(newest)) await tick(1);
  }

  async function adapter(reason = "reload", { independent = false, roleChild = false } = {}) {
    await clockPastWorld();
    const branch = independent ? [] as Entry[] : entries;
    const sid = independent ? `r46-${++n}` : sessionId;
    const file = independent ? path.join(path.dirname(sessionFile), `2026_${sid}.jsonl`) : sessionFile;
    const childFlag = process.env.PI_SUBAGENT_CHILD;
    if (roleChild) process.env.PI_SUBAGENT_CHILD = "1";
    const handlers = new Map<string, Handler>();
    const tools = new Map<string, { execute: Fn }>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const channels = new Map<string, (d: unknown) => unknown>();
    /** The input of every subagent launch that went through a `tool_call` of this adapter, by call id (any helper, the test's own too): once the hook has run, its binding names the record folder (`bindingOf`). */
    const inputs = new Map<string, Record<string, unknown>>();
    const pi = {
      events: { on: (c: string, h: (d: unknown) => void) => void channels.set(c, h), emit: () => undefined },
      on: (name: string, h0: Handler) => {
        const h: Handler = name !== "tool_call" ? h0 : async (e, c) => {
          const r = await h0(e, c);
          const ev = e as { toolName?: string; toolCallId?: string; input?: Record<string, unknown> };
          if (ev.toolName === "subagent" && ev.toolCallId && ev.input) inputs.set(ev.toolCallId, ev.input);
          return r;
        };
        const prev = handlers.get(name);
        handlers.set(name, !prev ? h : name === "tool_call" ? async (e, c) => (await prev(e, c)) ?? (await h(e, c)) : async (e, c) => { const r = await prev(e, c); const r2 = await h(e, c); return r ?? r2; });
      },
      registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(name, def),
      registerTool: (d: { name: string; execute: Fn }) => void tools.set(d.name, d),
      appendEntry: (customType: string, data: unknown) => void branch.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) }),
      getActiveTools: () => [] as string[],
      getAllTools: () => [{ name: "bash" }, { name: "subagent" }],
      setActiveTools: () => undefined,
      setModel: async () => true,
      setThinkingLevel: () => undefined,
      sendMessage: (message: { customType: string; content: string }, options?: unknown) => void o.sent?.push({ message, options }),
    };
    coreAdapter(pi as never, { env: {}, pressureNow: () => Date.now(), pressureRun: async () => ({ ok: true, text: "" }), spawner: o.spawner ?? patientSpawner(undefined, o.baseSpawner), ...(o.realSnapshot ? {} : { worktreeSnapshot: async () => null }), ...(o.testRunStopper ? { testRunStopper: o.testRunStopper } : {}) });
    const ctx = {
      sessionManager: { getSessionId: () => sid, getSessionFile: () => file, getEntries: () => branch, getBranch: () => branch },
      cwd: o.subdir ? path.join(project, o.subdir) : project,
      model: { provider: "fake", id: "foreman" },
      mode: "tui",
      hasUI: !o.headless,
      isProjectTrusted: () => false,
      isIdle: () => true,
      // the gate reviews the foreman's own subagent launches: the review model answers allow (no review model is a dialog)
      modelRegistry: { find: (_p: string, id: string) => (id === "review" ? { id } : undefined), getProviderAuthStatus: () => ({ configured: false }), complete: async () => ({ content: [{ type: "text", text: '{"verdict":"allow","entry":"read-only-inspection","reason":"stub"}' }], stopReason: "stop" }) },
      ui: { notify: (m: string) => void notes.push(m), confirm: async () => false, select: async () => state.answer, input: async () => undefined, setStatus: () => undefined, setWidget: () => undefined },
    };
    const down = async (reason?: string) => handlers.get("session_shutdown")?.(reason ? { reason } : {}, ctx);
    shutdowns.push(down);
    try {
      await handlers.get("session_start")!({ reason }, ctx);
    } finally {
      if (roleChild && childFlag === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else if (roleChild) process.env.PI_SUBAGENT_CHILD = childFlag;
    }
    let calls = 0;
    const checkpoint = async (): Promise<{ decision: string; text: string }> => {
      const r = (await tools.get("foreman_checkpoint")!.execute("ck", { path: ".workflow/scratch/plan-widget.md" }, undefined, undefined, ctx)) as { details: { decision: string }; content: { text: string }[] };
      return { decision: r.details.decision, text: r.content[0].text };
    };
    let checks = 0;
    /** The claim check a plan review needs (claimcheck.ts) on every plan `task` names, ended completed; the block reason when the harness refuses it (a task that names no readable plan). */
    const claimCheckFor = (task: string, extra: Record<string, unknown> = {}): Promise<string | undefined> => runClaimCheck(handlers, channels, ctx, `cc${++checks}`, task, extra);
    /** A simulated file-tool execution between Pi's matching call and result hooks. */
    const fileCall = async (toolName: string, input: Record<string, unknown>, effect?: () => void) => {
      const call = { toolName, toolCallId: `f${++calls}`, input };
      const blocked = await handlers.get("tool_call")!(call, ctx) as Block;
      assert.equal(blocked?.block, undefined, blocked?.reason);
      effect?.();
      return handlers.get("tool_result")!({ ...call, details: {}, content: [{ type: "text", text: "ok" }], isError: false }, ctx);
    };
    return {
      down,
      ctx,
      checkpoint,
      claimCheck: claimCheckFor,
      /** How many `review_recorded` trace events exist: each is emitted after the round record and the loop check of its review. */
      recordedReviews: async (): Promise<number> => (await traceEvents()).filter((e) => e.event === "review_recorded").length,
      /** How many review records the run ends wrote so far: `review_recorded` (normal review) plus `review_high_stakes` (high-stakes run). */
      recordTraces: async (): Promise<number> => (await traceEvents()).filter((e) => e.event === "review_recorded" || e.event === "review_high_stakes").length,
      tool: (name: string) => tools.get(name),
      /** The launch input of call `id` (its `extensionBindings` carry the launch id, record folder and items). */
      inputOf: (id: string): Record<string, unknown> | undefined => inputs.get(id),
      /** Leaves the record of call `id` (what the reviewer's `review_verdict` call writes); false when that launch has no record folder. */
      record: (id: string, spec: RecSpec): boolean => writeSpec(inputs.get(id), spec),
      /** The `[plan-review]` launch after its completed claim check (`extra`: more launch fields, e.g. `items`; `claimCheck: false` launches no claim check first): a block reason, or null once started (then `end` ends the run). */
      async reviewLaunch(task = "[plan-review] review .workflow/scratch/plan-widget.md", { claimCheck = true, ...extra }: Record<string, unknown> = {}): Promise<{ blocked: string | null; id: string; task: string }> {
        // a plan review follows its claim check (claimcheck.ts) unless the test passes `claimCheck: false`
        if (claimCheck !== false && plansNamed(task).length > 0) await claimCheckFor(task, "cwd" in extra ? { cwd: extra.cwd } : {});
        const id = `c${++calls}`;
        const input: Record<string, unknown> = { agent: "reviewer", task, ...extra };
        await handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } }, ctx);
        const blocked = (await handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input }, ctx)) as Block;
        if (blocked) return { blocked: blocked.reason ?? "blocked", id, task: String(input.task) };
        await handlers.get("tool_result")!({ toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false }, ctx);
        return { blocked: null, id, task: String(input.task) }; // the task as launched, facts block included
      },
      /** A full `[plan-review]` run ending with `verdict` (as a record); returns the block reason when the launch was refused. */
      async review(verdict: "PASS" | "FAIL"): Promise<string | null> {
        const r = await this.reviewLaunch();
        if (r.blocked) return r.blocked;
        this.endRun(r.id, `Overall verdict: ${verdict}`);
        await tick();
        return null;
      },
      async launch(agent: string): Promise<Block> {
        const id = `c${++calls}`;
        const input = { agent, task: `${agent} the widget` };
        await handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } }, ctx);
        return (await handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input }, ctx)) as Block;
      },
      /** A tool call then its result: the block reason, or the text the result gained (a read reminder). */
      async call(toolName: string, input: Record<string, unknown>): Promise<{ block: Block; note: string }> {
        const id = `k${++calls}`;
        const block = (await handlers.get("tool_call")!({ toolName, toolCallId: id, input }, ctx)) as Block;
        if (block) return { block, note: "" };
        const r = (await handlers.get("tool_result")!({ toolName, toolCallId: id, input, details: {}, content: [{ type: "text", text: "ok" }], isError: false }, ctx)) as { content?: { text: string }[] } | undefined;
        return { block: undefined, note: (r?.content ?? []).map((c) => c.text).join("\n") };
      },
      fileCall,
      /** Fires a Pi event (e.g. `session_compact`) at the adapter's handler. */
      fire: (name: string, event: unknown) => handlers.get(name)?.(event, ctx),
      /** The run-end event of a launch started by `reviewLaunch` (its callId), as the harness delivers it. A report that names a verdict (`Overall verdict: PASS`, `1. FAIL ...`) leaves its record first (`legacySpec`); one that names none leaves none. */
      endRun: (id: string, output: string) => {
        writeFromReport(inputs.get(id), output);
        return channels.get("subagent:async-complete")!({ runId: `run-${id}`, agent: "reviewer", success: true, status: "completed", results: [{ agent: "reviewer", status: "completed", success: true, output }] });
      },
      /** A raw `subagent:async-complete` event (the run end of a run no `reviewLaunch` id names, e.g. a resumed run). */
      endEvent: (data: Record<string, unknown>) => channels.get("subagent:async-complete")!(data),
      /** The run end of call `id` after the reviewer's `review_verdict` call `spec`; `output` is the report text (no verdict word needed). */
      endRunRecord: (id: string, spec: RecSpec, output = "report") => {
        writeSpec(inputs.get(id), spec);
        return channels.get("subagent:async-complete")!({ runId: `run-${id}`, agent: "reviewer", success: true, status: "completed", results: [{ agent: "reviewer", status: "completed", success: true, output }] });
      },
      /** The run-end event of a launch with one reviewer result per output, in order. */
      endRunMany: (id: string, outputs: string[]) => channels.get("subagent:async-complete")!({ runId: `run-${id}`, success: true, status: "completed", results: outputs.map((output) => ({ agent: "reviewer", status: "completed", success: true, output })) }),
      /** A launch of any `agent` that started (a run id came back), or the block reason; `endRunAs` ends it. */
      async agentLaunch(agent: string, task: string, extra: Record<string, unknown> = {}): Promise<{ blocked: string | null; id: string }> {
        const id = `c${++calls}`;
        const input = { agent, task, ...extra };
        await handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } }, ctx);
        const blocked = (await handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input }, ctx)) as Block;
        if (blocked) return { blocked: blocked.reason ?? "blocked", id };
        await handlers.get("tool_result")!({ toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false }, ctx);
        return { blocked: null, id };
      },
      /** The run-end event of one run with the given results (agent, output) in order, e.g. reviewer, builder, reviewer. */
      endRunResults: (id: string, results: { agent: string; output: string }[]) => channels.get("subagent:async-complete")!({ runId: `run-${id}`, success: true, status: "completed", results: results.map((r) => ({ ...r, status: "completed", success: true })) }),
      endRunAs: (id: string, agent: string, output: string, cwd?: string, summary?: string) => {
        writeFromReport(inputs.get(id), output);
        return channels.get("subagent:async-complete")!({ runId: `run-${id}`, agent, success: true, ...(summary ? { summary } : {}), status: "completed", results: [{ agent, status: "completed", success: true, output, ...(cwd ? { cwd } : {}) }] });
      },
      ownerPrompt: () => handlers.get("input")!({ source: "interactive", text: "next" }, ctx),
      command: (name: string, args: string) => commands.get(name)!.handler(args, ctx),
      /** A foreman write of the ledger (tool_call, file, tool_result) so the tier header is read. */
      async writeLedger(text: string): Promise<void> {
        const file = path.join(project, ".workflow", "LEDGER-x.md");
        // Triage or a harness note may have rewritten the ledger since the last model write.
        if (fs.existsSync(file)) await fileCall("read", { path: file }, () => { fs.readFileSync(file, "utf8"); });
        await fileCall("write", { path: file, content: text }, () => { fs.writeFileSync(file, text); });
      },
      checkCall: async (toolName: string, input: Record<string, unknown>): Promise<Block> => (await handlers.get("tool_call")!({ toolName, toolCallId: `t${++calls}`, input }, ctx)) as Block,
    };
  }

  /** Writes a verdict file whose ctime is newer than the plan file's. */
  const rule = (name: string, text: string) => {
    const f = path.join(handoff, name);
    const planCtime = Math.max(...[planFile, path.join(handoff, "plan.md")].map((p) => fs.statSync(p).ctimeMs));
    fs.writeFileSync(f, text);
    while (fs.statSync(f).ctimeMs <= planCtime) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      fs.writeFileSync(f, text);
    }
  };
  /** The adapter's trace events so far (state dir `trace-*.jsonl`). */
  const traceEvents = async (): Promise<Record<string, unknown>[]> => {
    await tick(50);
    const dir = path.join(agentDir, "pi-foreman", "state");
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith("trace-") && n.endsWith(".jsonl")) : [];
    return files.flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
  };
  const ceremonyEntries = () => entries.filter((e) => e.customType === "pi-foreman-ceremony-state");
  /** Shuts every adapter instance of the world down and waits until its state dir is quiet. */
  async function settle() {
    for (const s of shutdowns.splice(0)) {
      try { await s(); } catch { /* best effort */ }
    }
    await waitQuiet(path.join(agentDir, "pi-foreman", "state"));
  }
  /** A copy of the world (all instances shut down): its files with their mtimes, the session file, the notes and the dialog answer. */
  async function snapshot(): Promise<Snapshot> {
    await settle();
    const dir = `${root}-snap`;
    rmTestTmp(dir);
    fs.cpSync(root, dir, { recursive: true, preserveTimestamps: true });
    return { dir, entries: JSON.parse(JSON.stringify(entries)) as Entry[], notes: [...notes], answer: state.answer };
  }
  /** Puts `snap` back at the same paths (the instances of the case before are shut down first) and sets the env again. */
  async function reset(snap: Snapshot) {
    await settle();
    for (const name of fs.readdirSync(root)) rmTestTmp(path.join(root, name));
    fs.cpSync(snap.dir, root, { recursive: true, preserveTimestamps: true });
    entries.splice(0, entries.length, ...(JSON.parse(JSON.stringify(snap.entries)) as Entry[]));
    notes.splice(0, notes.length, ...snap.notes);
    state.answer = snap.answer;
    o.sent?.splice(0);
    applyEnv();
  }
  return { adapter, rule, traceEvents, entries, ceremonyEntries, notes, state, handoff, planFile, project, sessionFile, snapshot, reset, hash: () => planVersionHash(fs.readFileSync(planFile)) };
}

type Snapshot = { dir: string; entries: Entry[]; notes: string[]; answer: string | undefined };
export type World = ReturnType<typeof world>;

// The batch tracks reporting and the original environment, not which hook owns a world.
let sharedBatch: { remaining: number; original?: [string, string | undefined][]; errors: unknown[] } | undefined;

/**
 * One world for the cases of a file that start from the same state. Call it at the top level of the test file. `build` runs once, in the
 * first case that asks (its assertions with it); every later case gets the built state back through a reset: same paths and session id,
 * files and session file restored, earlier instances shut down. The world is removed when the file's cases are done.
 */
export function sharedWorld(o: WorldOpts, build: (w: World) => Promise<void>): () => Promise<World> {
  const batch = sharedBatch ??= { remaining: 0, errors: [] };
  batch.remaining++;
  const ends: (() => Promise<void>)[] = [];
  after(async () => {
    for (const end of ends) await end();
    // Node skips later hooks on failure. Even an unbuilt world's hook can be the last one.
    if (--batch.remaining !== 0) return;
    sharedBatch = undefined;
    if (batch.original) restoreRigEnv(batch.original);
    reportRigErrors(batch.errors);
  });
  let made: { w: World; snap: Snapshot } | undefined;
  return async () => {
    if (made) {
      await made.w.reset(made.snap);
      return made.w;
    }
    const w = makeWorld({ after }, o, (_hook, saved, steps) => {
      const entries = Object.entries(saved);
      batch.original ??= entries;
      ends.push(() => runRigCleanup(steps, entries, batch.errors));
    });
    await build(w);
    made = { w, snap: await w.snapshot() };
    return w;
  };
}

export const planRequired = (r: Block): boolean => r?.block === true && /\[launch_refused:plan_required\]/.test(r.reason ?? "");
export const planChanged = (r: Block): boolean => r?.block === true && /\[launch_refused:plan_changed\]/.test(r.reason ?? "");
