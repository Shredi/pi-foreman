// Shared rig of the held-intercom-*.test.ts files: the real adapter hooks (index.ts) with a session branch the test writes.
// `parent-1` is the parent recorded at spawn and the intercom id of the registry child `job`, so one sender reaches all three consumers:
// the adapter (a new pause window), session.ts (`foreman:result`) and close.ts (`foreman:close`).
import "./_hermetic-env.mjs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closePrompt, INTERCOM_OUTBOX_EVENT, INTERCOM_OUTBOX_RESULT_EVENT } from "../close.ts";
import { writeRegistry } from "../session.ts";
import { WaitRuntime } from "../wait.ts";
import { rmTestTmp } from "./_tmpbase.ts";
import { r11Rig } from "./_r11rig.ts";

type T = Parameters<typeof r11Rig>[0];
type Sent = { customType?: string; content: string; opts?: Record<string, unknown> };
type Tool = { execute: (...a: unknown[]) => Promise<{ details?: Record<string, unknown> }> };

export const RESULT = ".workflow/r.md";
export const PROMPT = closePrompt(RESULT);

/** An `intercom_message` as pi-intercom sends it; `id: undefined` leaves the id out. */
export function intercomMessage(text: string, id: string | undefined, customType = "intercom_message") {
  return { role: "custom" as const, customType, content: text, display: true, details: { from: { id: "parent-1", name: "p" }, bodyText: text, message: { ...(id === undefined ? {} : { id }), content: { text } } } };
}
export type Msg = ReturnType<typeof intercomMessage>;
export const closeMsg = (id: string | undefined = "c1") => intercomMessage(`foreman:close ${RESULT}`, id);
export const resultMsg = (id: string | undefined = "r1") => intercomMessage("foreman:result /h/result.md", id);

export async function heldRig(t: T, opts: { child?: boolean; briefWake?: boolean; config?: Record<string, unknown> } = {}) {
  const saved = [process.env.PI_FOREMAN_PARENT_INTERCOM, process.env.PI_FOREMAN_HANDOFF_DIR] as const;
  process.env.PI_FOREMAN_PARENT_INTERCOM = "parent-1";
  let handoff = "";
  if (opts.briefWake) {
    handoff = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-held-")));
    fs.mkdirSync(path.join(handoff, "wake-queue"));
    process.env.PI_FOREMAN_HANDOFF_DIR = handoff;
  }
  const branch: Record<string, unknown>[] = [];
  const state = { idle: true };
  const sent: Sent[] = [];
  const notes: string[] = [];
  const appended: { type: string; data: unknown }[] = [];
  const tools = new Map<string, Tool>();
  const shutdowns: number[] = [];
  const runtimes: WaitRuntime[] = [];
  const list = Reflect.get(WaitRuntime.prototype, "list") as (this: WaitRuntime) => ReturnType<WaitRuntime["list"]>;
  WaitRuntime.prototype.list = function (this: WaitRuntime) {
    if (!runtimes.includes(this)) runtimes.push(this);
    return list.call(this);
  };
  /** The event bus, with an intercom outbox that answers at once (a close waits for the answer to its replies). */
  const listeners = new Map<string, ((d: unknown) => void)[]>();
  const events = {
    on: (name: string, f: (d: unknown) => void) => {
      listeners.set(name, [...(listeners.get(name) ?? []), f]);
      return () => void listeners.set(name, (listeners.get(name) ?? []).filter((x) => x !== f));
    },
    emit: (name: string, d: unknown) => {
      for (const f of listeners.get(name) ?? []) f(d);
      if (name === INTERCOM_OUTBOX_EVENT) queueMicrotask(() => events.emit(INTERCOM_OUTBOX_RESULT_EVENT, { requestId: (d as { requestId: string }).requestId, status: "delivered" }));
    },
  };
  const sessionId = `held-${path.basename(handoff) || "s"}`;
  const r = await r11Rig(t, {}, {
    child: opts.child,
    config: opts.config,
    ctx: { isIdle: () => state.idle, shutdown: () => void shutdowns.push(1), ui: { notify: (m: string) => void notes.push(m), confirm: async () => false, select: async () => "approve", setStatus: () => undefined, setWidget: () => undefined }, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getEntries: () => branch, getBranch: () => branch } },
    piExtra: {
      events,
      sendMessage: (m: Sent, o?: Record<string, unknown>) => void sent.push({ ...m, opts: o }),
      sendUserMessage: (content: string, o?: Record<string, unknown>) => void sent.push({ content, opts: o }),
      registerTool: (d: { name: string } & Tool) => void tools.set(d.name, d),
      appendEntry: (type: string, data: unknown) => void appended.push({ type, data: JSON.parse(JSON.stringify(data)) }),
    },
  });
  t.after(() => {
    WaitRuntime.prototype.list = list;
    for (const [k, v] of [["PI_FOREMAN_PARENT_INTERCOM", saved[0]], ["PI_FOREMAN_HANDOFF_DIR", saved[1]]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (handoff) rmTestTmp(handoff);
  });
  writeRegistry(r.agentDir, { version: 1, sessions: [{ label: "job", child: "parent-1", status: "open", handoff: "/h" }, { label: "other", child: "other-1", status: "open", handoff: "/o" }] } as never);
  let n = 0;
  const persist = (role: string) => void branch.push({ type: "message", id: `e${++n}`, message: { role, content: [] } });
  const h = {
    r, branch, state, sent, notes, appended, shutdowns, handoff, runtimes,
    /** Pi appends a held or idle message to the branch: no extension event. */
    arrive: (m: Msg) => void branch.push({ type: "custom_message", id: `e${++n}`, customType: m.customType, content: m.content, display: true, details: m.details }),
    persist,
    beforeStart: (message?: Msg | { customType: string }) => r.fire("before_agent_start", { ...(message ? { messageType: "custom", message } : { messageType: "user", prompt: "go" }), systemPrompt: "", systemPromptOptions: { sections: {} } }),
    turnStart: () => r.turnStart(),
    messageEnd: async (m: Record<string, unknown>) => {
      await r.fire("message_end", { message: m });
      if (m.role === "custom") h.arrive(m as Msg);
      else persist(String(m.role));
    },
    /** An owner prompt up to its first tool result. */
    async run() {
      await r.ownerPrompt("go");
      await h.beforeStart();
      state.idle = false;
      await r.fire("agent_start", {});
      await h.turnStart();
      persist("user");
      persist("assistant");
      persist("toolResult");
    },
    /** The run the adapter's wake or prompt starts, up to and with its settle. */
    async nextRun(what: { customType?: string; content: string }) {
      if (what.customType) await h.beforeStart({ customType: what.customType });
      else {
        for (const f of r.handlersOf("input")) await f({ source: "extension", text: what.content }, r.ctx);
        await h.beforeStart();
      }
      state.idle = false;
      await r.fire("agent_start", {});
      await h.turnStart();
      persist("user");
      await r.fire("message_end", { message: { role: "assistant", content: [], stopReason: "stop" } });
      persist("assistant");
      await h.settle();
    },
    async settle(aborted = false) {
      await r.fire("agent_end", {});
      state.idle = true;
      await r.fire("agent_settled", { aborted });
      await h.flush();
    },
    beforeSettle: (outcome: "completed" | "error", context: { canContinue: boolean; contextMessages: unknown[]; pendingMessages?: unknown[] }) => r.fire("agent_before_settle", { outcome, entries: [], context: { pendingMessages: [], ...context } }) as Promise<{ continue?: boolean; entries?: unknown[] } | undefined>,
    /** Lets promises the adapter does not await finish (a mocked setTimeout stays untouched). */
    async flush() {
      for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res));
    },
    wait: async (params: Record<string, unknown>) => String((await tools.get("foreman_wait")!.execute("w", params, undefined, undefined, r.ctx)).details?.id),
    /** A wait on the child `other` ends without an intercom message (the registry pass): during a run its wake is held for the settle. */
    endOther: () => runtimes.at(-1)!.childNotice("other", "result", "/o/result.md"),
    queueBrief: () => fs.writeFileSync(path.join(handoff, "wake-queue", "1-a.json"), JSON.stringify({ v: 1, sender: "opener-1", path: path.join(handoff, "brief-1.md"), at: "x" })),
    edit: () => r.toolDoing("write", { path: path.join(r.project, `f${++n}.txt`), content: "x" }, () => undefined),
    closes: () => r.events("close").map((e) => String(e.decision)),
    results: () => notes.filter((x) => x === "pi-foreman session job: result /h/result.md").length,
    prompts: () => sent.filter((s) => s.content === PROMPT).length,
    wakes: () => sent.filter((s) => s.customType === "foreman_wake"),
    quiet: () => sent.filter((s) => s.customType === "foreman_wait_note"),
    /** The edits at the last pause window: the parent's message opens a new one, so it equals the edits so far exactly when the adapter just handled one. */
    async window(): Promise<{ at: number; now: number }> {
      await r.fire("agent_before_settle", { outcome: "completed", entries: [], context: { canContinue: false, contextMessages: [], pendingMessages: [] } });
      const last = appended.filter((a) => a.type === "pi-foreman-ceremony-state").at(-1)!.data as { pause: { work: { edits: number }; atPrompt: { edits: number } } };
      return { at: last.pause.atPrompt.edits, now: last.pause.work.edits };
    },
  };
  return h;
}
export type Held = Awaited<ReturnType<typeof heldRig>>;
