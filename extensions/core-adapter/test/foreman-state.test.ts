// Fix 1 of round compact-size: the `pi-foreman` system section holds only fixed text (instructions + orientation). The tier line, the finish
// line and the compaction digest reach the model as a hidden `foreman_state` message (docs/cache.md "Stable prefix"). G1: a scripted session
// (ledger ops, hints, tier changes of every kind, compactions of every kind, a reload) renders byte-identical system text at every request,
// and the state message appears with the expected text at each point. T2: delivery details (no extra turn, one request late inside a run,
// no duplicate, none in a child, the triage hint still arrives).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";

type Msg = { role: string } & Record<string, unknown>;
type Opts = { triggerTurn?: boolean; deliverAs?: string } | undefined;
type Tool = { execute: (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<{ content: { text: string }[] }> };

const STATE = "foreman_state";
const TIER = /Current ceremony tier: (\w+) \(([^)]*)\)\./;

/**
 * A rig plus a small model of Pi's delivery: `pi.sendMessage(m, { triggerTurn: false })` is appended at once while idle and held while a run is
 * active until the next turn_end, the end of the run or the start of the next run (Pi 1.8 `agent-session.js` 871, 1526, 1556, 1660); a
 * `deliverAs` option is recorded because it would start an extra turn after a compaction at the end of a run.
 */
async function sim(t: Parameters<typeof r11Rig>[0], o: { child?: boolean; ceremony?: Record<string, unknown> } = {}) {
  const tools = new Map<string, Tool>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const session: Msg[] = [];
  const pending: Msg[] = [];
  const sentOptions: Opts[] = [];
  let running = false;
  const flush = () => void session.push(...pending.splice(0));
  const r = await r11Rig(t, { default: "standard" }, {
    child: o.child,
    config: { ceremony: { default: "standard", launchWait: "detach", heavySignals: ["ci"], ...o.ceremony } },
    piExtra: {
      appendEntry: () => undefined,
      registerTool: (d: { name: string; execute: Tool["execute"] }) => void tools.set(d.name, d as Tool),
      registerCommand: (name: string, d: { handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(name, d),
      sendMessage: (m: { customType: string; content: string; display?: boolean }, opts: Opts) => {
        sentOptions.push(opts);
        const msg: Msg = { role: "custom", customType: m.customType, content: m.content, display: m.display ?? true };
        if (running && opts?.triggerTurn === false) pending.push(msg);
        else session.push(msg);
      },
    },
  });

  // a late async write of the adapter can recreate the rig's folder after the rig removed it; this hook runs after the rig's own
  t.after(async () => {
    await new Promise((res) => setImmediate(res));
    fs.rmSync(path.dirname(r.agentDir), { recursive: true, force: true });
  });

  // one system options object per run, as Pi builds it (a copy of the base); the request renders the latest run's options
  let sections: Record<string, string> = {};
  const systems: { label: string; text: string }[] = [];
  let agentStarts = 0;

  const startPrompt = async (text: string) => {
    assert.deepEqual(await r.inputRun("interactive", text), { action: "continue" });
    running = true;
    flush(); // run start
    sections = {};
    agentStarts++;
    const extra: Msg[] = [];
    for (const h of r.handlersOf("before_agent_start")) {
      const event = { prompt: text, type: "before_agent_start", get systemPrompt() { return ""; }, systemPromptOptions: { sections, forceSystemPrompt: undefined } };
      const res = (await h(event, r.ctx)) as { message?: { customType: string; content: string; display?: boolean } } | undefined;
      if (res?.message) extra.push({ role: "custom", customType: res.message.customType, content: res.message.content, display: res.message.display ?? true });
    }
    session.push({ role: "user", content: [{ type: "text", text }] }, ...extra);
  };
  const turnEnd = async () => {
    await r.fire("turn_end", { message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
    flush();
  };
  const endRun = () => {
    flush(); // run end / before-settle boundary
    running = false;
  };
  /** One model request: the visible messages and the rendered system text (a system message's sections replace the options' ones, as Pi's replay does). */
  const request = async (label: string) => {
    let visible = structuredClone(session);
    for (const name of ["context", "context_with_system"]) {
      for (const h of r.handlersOf(name)) {
        const res = (await h({ type: name, messages: visible }, r.ctx)) as { messages?: Msg[] } | undefined;
        if (res?.messages) visible = res.messages;
      }
    }
    const rendered = { ...sections };
    for (const m of visible) if (m.role === "system" && m.sections && typeof m.sections === "object") for (const [k, v] of Object.entries(m.sections as Record<string, unknown>)) if (typeof v === "string") rendered[k] = v;
    const text = Object.entries(rendered).map(([k, v]) => `<${k}>\n${v}\n</${k}>`).join("\n");
    systems.push({ label, text });
    return { visible, text };
  };
  const compact = async (reason: "manual" | "threshold" | "overflow", summary = "summary") => {
    await r.fire("session_before_compact", { reason });
    await r.fire("session_compact", { compactionEntry: { summary }, reason });
    await new Promise((res) => setImmediate(res));
  };
  const states = () => session.filter((m) => m.customType === STATE).map((m) => String(m.content));
  const tool = (name: string): Tool => tools.get(name)!;
  const ledger = async (params: Record<string, unknown>) => (await tool("foreman_ledger").execute("id", params, undefined, undefined, r.ctx)).content.map((c) => c.text).join("\n");
  const command = (name: string, args: string) => commands.get(name)!.handler(args, r.ctx);
  const stable = () => {
    const first = systems[0];
    for (const s of systems) assert.equal(s.text, first.text, `the system text at "${s.label}" differs from the one at "${first.label}"`);
  };
  return { r, session, pending, sentOptions, systems, startPrompt, turnEnd, endRun, request, compact, states, tool, ledger, command, stable, agentStarts: () => agentStarts, running: () => running };
}

test("G1: the system text is byte-identical across ledger ops, hints, every kind of tier change, every kind of compaction and a reload; the state message follows", async (t) => {
  const w = await sim(t);
  const { r } = w;

  // first prompt of the process: the state message carries tier + finish line, the section carries neither
  await w.startPrompt("build the feature");
  const first = await w.request("first prompt");
  assert.ok(!first.text.includes("Current ceremony tier"), "no tier line in the system text");
  assert.ok(!first.text.includes("Before you finish"), "no finish line in the system text");
  assert.ok(first.text.includes("<pi-foreman>"), "the section is there");
  assert.equal(w.states().length, 1);
  assert.match(w.states()[0], TIER);
  assert.equal(TIER.exec(w.states()[0])![1], "standard");
  assert.match(w.states()[0], /Before you finish:/);
  await w.turnEnd();
  w.endRun();

  // ledger add and note, hints (a writeHint through a builder and a reviewer launch)
  assert.match(await w.ledger({ action: "init", topic: "g1", texts: ["one", "two"] }), /created/);
  await w.startPrompt("go on");
  assert.equal(w.states().length, 2, "the ledger header names the tier: the tier line changed");
  assert.match(w.states()[1], /from the ledger header/);
  w.endRun();
  await w.startPrompt("and on");
  assert.equal(w.states().length, 2, "an unchanged state is not sent again");
  await w.ledger({ action: "add", text: "three" });
  await w.ledger({ action: "note", item: 1, text: "a note" });
  const b = await r.launch({ agent: "builder", task: "build", items: [1] });
  assert.equal(b.res, undefined, "the builder launch passes");
  await r.started(b.id, { agent: "builder", task: "build", items: [1] }, "run-b");
  const v = await r.launch({ agent: "reviewer", task: "review", items: [1] });
  await r.started(v.id, { agent: "reviewer", task: "review", items: [1] }, "run-v");
  await w.request("ledger and hints");
  await w.turnEnd();
  w.endRun();

  // foreman_triage raises the tier: the tool result tells the model at once, the state message follows at the next prompt
  const triage = await w.tool("foreman_triage").execute("id", { tier: "heavy", reason: "big" }, undefined, undefined, r.ctx);
  assert.match(triage.content[0].text, /Current ceremony tier: heavy \(triaged by the foreman\)/);
  await w.startPrompt("after the triage");
  assert.deepEqual(w.states().map((s) => TIER.exec(s)![1]), ["standard", "standard", "heavy"]);
  await w.request("after triage");
  w.endRun();

  // /ceremony
  await w.command("ceremony", "trivial");
  await w.startPrompt("after /ceremony");
  assert.equal(TIER.exec(w.states().at(-1)!)![1], "trivial");
  await w.request("after /ceremony");
  w.endRun();

  // an automatic escalation: a non-explorer launch at trivial raises the tier; the next prompt carries it
  const e = await r.launch({ agent: "reviewer", task: "look at it" });
  assert.equal(e.res, undefined);
  await r.started(e.id, { agent: "reviewer", task: "look at it" }, "run-e");
  await w.startPrompt("after the escalation");
  assert.match(w.states().at(-1)!, /escalated automatically/);
  await w.request("after escalation");
  w.endRun();

  // a compaction between prompts: appended at once with the digest; the next prompt adds nothing
  const before = w.states().length;
  await w.compact("manual");
  assert.equal(w.states().length, before + 1, "appended at once while idle");
  assert.match(w.states().at(-1)!, /## Compaction digest/);
  assert.match(w.states().at(-1)!, /Open items: 4/);
  assert.match(w.states().at(-1)!, /builder launched \(run run-b\)/, "the hints are in the digest");
  assert.match(w.states().at(-1)!, TIER);
  await w.startPrompt("after the compaction");
  assert.equal(w.states().length, before + 1, "the prompt after a compaction repeats nothing");
  await w.request("after compaction between prompts");

  // a compaction inside a run (threshold): no before_agent_start follows; the message lands at the next turn_end, the next request goes without it
  const starts = w.agentStarts();
  await w.compact("threshold");
  assert.equal(w.states().length, before + 1, "held until the turn ends");
  await w.request("request right after the in-run compaction");
  assert.equal(w.states().length, before + 1, "that request goes without the new state");
  await w.turnEnd();
  assert.equal(w.states().length, before + 2, "lands at the turn_end flush");
  assert.match(w.states().at(-1)!, /## Compaction digest/);
  await w.request("next request of the run");
  assert.equal(w.agentStarts(), starts, "no new run started");

  // an overflow compaction with retry: the retry request goes without it, it lands at that request's turn_end
  await w.compact("overflow");
  await w.request("overflow retry");
  assert.equal(w.states().length, before + 2, "the retry request carries no state message");
  await w.turnEnd();
  assert.equal(w.states().length, before + 3);
  await w.request("after the retry turn");

  // a compaction at the end of a run: appended at the run end, no extra turn
  await w.compact("threshold");
  assert.equal(w.states().length, before + 3);
  w.endRun();
  assert.equal(w.states().length, before + 4, "appended when the run ends");
  assert.equal(w.agentStarts(), starts, "no model turn started by it");
  for (const o of w.sentOptions) {
    assert.equal(o?.deliverAs, undefined, "never deliverAs (a steer would start a turn after an end-of-run compaction)");
    assert.equal(o?.triggerTurn, false);
  }

  // a reload: the new session object sends the state again at its first prompt; the system text is the same bytes
  await r.restart();
  const afterReload = w.states().length;
  await w.startPrompt("after the reload");
  assert.equal(w.states().length, afterReload + 1, "first prompt of the new process");
  assert.match(w.states().at(-1)!, TIER);
  assert.ok(!w.states().at(-1)!.includes("## Compaction digest"), "the digest is gone with the old session object");
  await w.request("after reload");
  w.endRun();

  w.stable();
  assert.ok(w.systems.length >= 10);

  // a reload on a fresh adapter (a new extension factory instance, unchanged files): its first request renders the same bytes
  const fresh = await sim(t);
  await fresh.startPrompt("after a fresh adapter");
  const reloaded = await fresh.request("fresh adapter");
  assert.equal(reloaded.text, w.systems[0].text, "a fresh adapter renders the system text of the earlier bytes");
  assert.match(fresh.states()[0], TIER);
});

test("T2: a compaction before the first prompt sends the state once; the first prompt does not repeat it", async (t) => {
  const w = await sim(t);
  await w.ledger({ action: "init", topic: "t2", texts: ["one"] });
  await w.compact("manual");
  assert.equal(w.states().length, 1);
  assert.match(w.states()[0], /## Compaction digest/);
  await w.startPrompt("first");
  assert.equal(w.states().length, 1, "no duplicate");
  await w.request("first");
  w.stable();
});

test("T2: the triage hint still arrives next to the state message on the first prompt", async (t) => {
  const w = await sim(t);
  await w.startPrompt("please check this ci failure");
  assert.equal(w.session.filter((m) => m.customType === "foreman_triage_hint").length, 1);
  assert.equal(w.states().length, 1);
});

test("T2: a child gets no state message, at a prompt or after a compaction", async (t) => {
  const w = await sim(t, { child: true });
  await w.startPrompt("work");
  await w.compact("manual");
  await w.turnEnd();
  w.endRun();
  assert.deepEqual(w.states(), []);
});
