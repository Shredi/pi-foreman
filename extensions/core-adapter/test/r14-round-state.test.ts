// R14 item 6 (P2): reload-safe round state. `<handoff>/round-state.json` keeps the plan hash and the review counters;
// the checkpoint approval is never stored there. Since PR 4 (the child owns its plan) no parent file approves: after /reload the
// session's own dialog approval comes back from its ceremony-state entry (never from the approval store in a session with a handoff dir),
// while the plan version hash is unchanged, whatever ruling files the handoff dir holds. Each case runs the real adapter twice over the same dirs (a fresh instance = a reload).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { removeTreeWithRetry } from "../../../scripts/rm_retry.mjs";
import coreAdapter from "../index.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { planVersionHash } from "../checkpoint.ts";
import { restoreRoundState, ROUND_STATE_FILE } from "../roundstate.ts";
import { rmTestTmp, waitQuiet } from "./_tmpbase.ts";
import { KEYS } from "./_r46world.ts";
import { runClaimCheck } from "./_claimcheck-rig.ts";
import { PASS_SPEC, writeSpec } from "./_verdict-rig.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
type Fn = (...a: unknown[]) => Promise<unknown>;
type Block = { block?: boolean; reason?: string } | undefined;

const PLAN = "# Widget\n\n## For the owner\n\nGoal: ship the widget.\n\n## Goal\nShip it.\n\n## Where this belongs\nThe harness.\n";
const tick = () => new Promise((r) => setTimeout(r, 25)); // ctime steps apart
let n = 0;

/** The dirs of one session opened by another session: project with a plan, agent dir, and the handoff dir where this session is the child. */
function world(t: { after(fn: () => void | Promise<void>): void }, env = true) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k]; // a Pi session's own variables (parent intercom, herdr pane) must not reach the fixture
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-r14-rs-")));
  const shutdowns: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const s of shutdowns) {
      try { await s(); } catch { /* best effort */ }
    }
    await waitQuiet(path.join(root, "agent", "pi-foreman", "state"));
    rmTestTmp(root);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  const project = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  for (const d of [".git", ".workflow/scratch"]) fs.mkdirSync(path.join(project, d), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  const roles = ["explorer", "builder", "reviewer"];
  fs.writeFileSync(path.join(agentDir, "foreman.json"), JSON.stringify({ providers: { fake: { review: { model: "m" }, roles: Object.fromEntries(roles.map((r) => [r, { model: `fake/${r}` }])) } }, trace: { enabled: true }, radar: { openPrs: { enabled: false } }, ceremony: { launchWait: "detach", default: "heavy" } }));
  const sessionId = `r14-rs-${++n}`;
  const handoff = path.join(agentDir, "pi-foreman", "handoffs", "round");
  fs.mkdirSync(handoff, { recursive: true });
  fs.writeFileSync(path.join(handoff, "child"), `${sessionId}\n`);
  fs.writeFileSync(path.join(handoff, "parent"), "parent-session\n");
  const applyEnv = () => {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_INTERCOM_SESSION_ID = sessionId;
    delete process.env.PI_INTERCOM_STABLE_ID;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_FOREMAN_PRESSURE_FIXTURE;
    delete process.env.PI_FOREMAN_PLAN_PHASE; // a plan-phase session running the suite would refuse builders as plan_phase, not plan_required
    if (env) process.env.PI_FOREMAN_HANDOFF_DIR = handoff;
    else delete process.env.PI_FOREMAN_HANDOFF_DIR;
  };
  applyEnv();
  const planFile = path.join(project, ".workflow", "scratch", "plan-widget.md");
  fs.writeFileSync(planFile, PLAN);
  fs.writeFileSync(path.join(handoff, "plan.md"), PLAN);
  const stateFile = path.join(handoff, ROUND_STATE_FILE);
  /** The fake session file: the custom entries the adapter appends, read back through getBranch by the next instance (a reload). */
  const entries: unknown[] = [];
  let snapEntries = "[]";

  /**
   * Until the clock is past every file the session will read. steerwatch.ts baseline counts a file as seen only when its mtime is
   * before the session start (an integer ms): a ruling written in the same ms as the start would be delivered as new.
   */
  async function clockPastWorld() {
    const newest = Math.max(...[planFile, ...fs.readdirSync(handoff).map((n) => path.join(handoff, n))].map((f) => fs.statSync(f).mtimeMs));
    while (Date.now() <= Math.ceil(newest)) await new Promise((r) => setTimeout(r, 1));
  }

  /** One adapter instance (a session start; a second call over the same world is the reload). `settle: false` starts it without the clock wait. */
  async function adapter(settle = true) {
    if (settle) await clockPastWorld();
    const handlers = new Map<string, Handler>();
    const tools = new Map<string, { execute: Fn }>();
    const channels = new Map<string, (d: unknown) => void>();
    const pi = {
      events: { on: (c: string, h: (d: unknown) => void) => void channels.set(c, h), emit: () => undefined },
      on: (name: string, h: Handler) => {
        const prev = handlers.get(name);
        handlers.set(name, !prev ? h : name === "tool_call" ? async (e, c) => (await prev(e, c)) ?? (await h(e, c)) : async (e, c) => { const r = await prev(e, c); const r2 = await h(e, c); return r ?? r2; });
      },
      registerCommand: () => undefined,
      registerTool: (d: { name: string; execute: Fn }) => void tools.set(d.name, d),
      getActiveTools: () => [] as string[],
      getAllTools: () => [{ name: "bash" }, { name: "subagent" }],
      setActiveTools: () => undefined,
      setModel: async () => true,
      setThinkingLevel: () => undefined,
      sendMessage: () => undefined,
      appendEntry: (customType: string, data: unknown) => void entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) }),
    };
    coreAdapter(pi as never, { pressureNow: () => Date.now(), pressureRun: async () => ({ ok: true, text: "" }), worktreeSnapshot: async () => null, spawner: probeSpawner() });
    const ctx = {
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getEntries: () => entries, getBranch: () => entries },
      cwd: project,
      model: { provider: "fake", id: "foreman" },
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => false,
      isIdle: () => true,
      modelRegistry: {
        find: () => ({ id: "m" }),
        getProviderAuthStatus: () => ({ configured: false }),
        complete: async () => ({ content: [{ type: "text", text: JSON.stringify({ verdict: "allow", entry: "read-only-inspection", reason: "stub" }) }], stopReason: "stop", usage: { input: 1, output: 1 } }),
      },
      ui: { notify: () => undefined, confirm: async () => false, select: async () => "approve", input: async () => undefined, setStatus: () => undefined, setWidget: () => undefined },
    };
    await handlers.get("session_start")!({ reason: "reload" }, ctx);
    const down = async () => handlers.get("session_shutdown")?.({}, ctx);
    shutdowns.push(down);
    let calls = 0;
    return {
      down,
      /** A `[plan-review]` reviewer run on the plan that ends with PASS, then the owner's checkpoint approval. */
      async checkpoint(): Promise<string> {
        const id = `c${++calls}`;
        const input = { agent: "reviewer", task: "[plan-review] review .workflow/scratch/plan-widget.md" };
        const unchecked = await runClaimCheck(handlers, channels, ctx, `cc${++calls}`, input.task); // the plan review follows its claim check
        if (unchecked) return `claim check refused: ${unchecked}`;
        await handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } }, ctx);
        const blocked = (await handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input }, ctx)) as Block;
        if (blocked) return `plan review refused: ${blocked.reason}`;
        await handlers.get("tool_result")!({ toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false }, ctx);
        assert.ok(writeSpec(input, PASS_SPEC), "the plan reviewer's launch has a record folder"); // the reviewer's review_verdict call
        channels.get("subagent:async-complete")!({ runId: `run-${id}`, agent: "reviewer", success: true, status: "completed", results: [{ agent: "reviewer", status: "completed", success: true, output: "Overall verdict: PASS" }] });
        await tick();
        return this.recheck();
      },
      /** foreman_checkpoint alone. */
      async recheck(): Promise<string> {
        const r = (await tools.get("foreman_checkpoint")!.execute("ck", { path: ".workflow/scratch/plan-widget.md" }, undefined, undefined, ctx)) as { details: { decision: string }; content: { text: string }[] };
        return r.details.decision === "refused" ? `refused: ${r.content[0].text}` : r.details.decision;
      },
      async launch(agent: string): Promise<Block> {
        const id = `c${++calls}`;
        const input = { agent, task: `${agent} the widget` };
        await handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } }, ctx);
        return (await handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input }, ctx)) as Block;
      },
      ownerPrompt: () => handlers.get("input")!({ source: "interactive", text: "next" }, ctx),
    };
  }
  /** Writes a ruling; a ruling.md ctime must be strictly newer than both plan files (roundstate.ts): rewrite until the clock moved past them. */
  const rule = (name: string, text: string) => {
    const f = path.join(handoff, name);
    const planCtime = Math.max(...[planFile, path.join(handoff, "plan.md")].map((p) => fs.statSync(p).ctimeMs));
    fs.writeFileSync(f, text);
    while (fs.statSync(f).ctimeMs <= planCtime) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      fs.writeFileSync(f, text);
    }
  };
  /** Waits on the event itself: until a file written now has a ctime strictly greater than both plan files' (ctime cannot be set back), no fixed sleep. */
  const pastPlans = () => {
    const planCtime = Math.max(...[planFile, path.join(handoff, "plan.md")].map((p) => fs.statSync(p).ctimeMs));
    const probe = path.join(handoff, ".ctime-probe");
    try {
      do fs.writeFileSync(probe, "x"); while (fs.statSync(probe).ctimeMs <= planCtime);
    } finally {
      fs.rmSync(probe, { force: true });
    }
  };
  /** Same wait for a ruling file: until a file written now has a ctime strictly greater than the ruling's, so a later write is newer than it. */
  const pastRuling = (name = "ruling.md") => {
    const ruled = fs.statSync(path.join(handoff, name)).ctimeMs;
    const probe = path.join(handoff, ".ctime-probe");
    try {
      do fs.writeFileSync(probe, "x"); while (fs.statSync(probe).ctimeMs <= ruled);
    } finally {
      fs.rmSync(probe, { force: true });
    }
  };
  const stored = () => JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
  const forge = (data: Record<string, unknown>) => fs.writeFileSync(stateFile, JSON.stringify(data));
  const hash = () => planVersionHash(fs.readFileSync(planFile));
  /** Shuts every adapter instance of the world down and waits until its state dir is quiet. */
  async function settle() {
    for (const s of shutdowns.splice(0)) {
      try { await s(); } catch { /* best effort */ }
    }
    await waitQuiet(path.join(agentDir, "pi-foreman", "state"));
  }
  /** A copy of the world's files (all instances shut down), mtimes kept; `reset` puts it back at the same paths. */
  async function snapshot(): Promise<string> {
    await settle();
    const copy = `${root}-snap`;
    fs.cpSync(root, copy, { recursive: true, preserveTimestamps: true });
    snapEntries = JSON.stringify(entries);
    return copy;
  }
  /** Starts a case from `copy`: the instances of the case before are shut down, the files replaced, the env set again. */
  async function reset(copy: string) {
    await settle();
    // On Windows a just-ended process can still hold the folder. Node's first rmdir can throw EBUSY without retrying.
    for (const name of fs.readdirSync(root)) removeTreeWithRetry(path.join(root, name));
    fs.cpSync(copy, root, { recursive: true, preserveTimestamps: true });
    entries.splice(0, entries.length, ...(JSON.parse(snapEntries) as unknown[]));
    applyEnv();
  }
  t.after(() => rmTestTmp(`${root}-snap`));
  return { adapter, rule, pastPlans, pastRuling, stored, forge, hash, snapshot, reset, handoff, planFile, stateFile };
}

type World = ReturnType<typeof world>;
let approvedRound: { w: World; copy: string } | undefined;
const fileEnd: (() => void | Promise<void>)[] = [];
after(async () => {
  for (const fn of fileEnd) await fn();
});
/**
 * The world of the cases that start from one approved round: a session approved the plan by the owner's dialog, launched a builder and a
 * reviewer, and shut down. It is built once per file; each case gets it back through a reset (same paths and session id, files restored).
 */
async function fromApprovedRound(): Promise<World> {
  if (approvedRound) {
    await approvedRound.w.reset(approvedRound.copy);
    return approvedRound.w;
  }
  const w = world({ after: (fn) => void fileEnd.push(fn) }); // removed when the file's cases are done
  const a = await w.adapter();
  assert.equal(await a.checkpoint(), "approve");
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await a.launch("reviewer"), undefined);
  await a.down();
  approvedRound = { w, copy: await w.snapshot() };
  return w;
}

const planRequired = (r: Block): boolean => r?.block === true && /\[launch_refused:plan_required\]/.test(r.reason ?? "");

test("approve -> persist -> fresh adapter instance over the same handoff dir -> heavy builder launch allowed, counters intact", async (t) => {
  const w = world(t);
  const a = await w.adapter();
  assert.ok(planRequired(await a.launch("builder")), "heavy: no approval yet");
  assert.equal(await a.checkpoint(), "approve");
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await a.launch("reviewer"), undefined);
  assert.equal(await a.launch("builder"), undefined, "revision 1 of 2");
  assert.equal(await a.launch("reviewer"), undefined);
  const s = w.stored();
  assert.deepEqual(s.round, { built: true, reviewOpen: true, revisionAnswered: true });
  assert.equal((s.plan as { hash: string }).hash, w.hash());
  assert.equal("approved" in s || JSON.stringify(s).includes("approved"), false, "no approval is stored");
  await a.down();
  const b = await w.adapter();
  assert.equal(await b.recheck(), "approve", "the plan-review verdict came back with the approval: no plan_review_required");
  assert.equal(await b.launch("builder"), undefined, "the owner's dialog approval from the session entry; revision 2 of 2");
  assert.equal(await b.launch("reviewer"), undefined);
  assert.equal(await b.launch("builder"), undefined, "no revision limit: a third revision is allowed");
});

test("stale plan hash -> discarded, re-ceremony (builder refused plan_required)", async () => {
  const w = await fromApprovedRound();
  fs.appendFileSync(w.planFile, "\nOne more step.\n");
  fs.appendFileSync(path.join(w.handoff, "plan.md"), "\nOne more step.\n");
  w.pastPlans();
  w.rule("ruling.md", "APPROVED\n");
  w.pastRuling();
  const b = await w.adapter();
  assert.ok(planRequired(await b.launch("builder")));
  assert.equal(w.stored().plan, null, "the stale file is not brought back");
});

test("plan rewritten after a ruling.md with the same bytes -> same version: the dialog approval comes back, the round state too", async () => {
  const w = await fromApprovedRound();
  w.pastPlans();
  w.rule("ruling.md", "APPROVED\n");
  w.pastRuling();
  fs.writeFileSync(w.planFile, PLAN); // same bytes, same hash: only the ctime moved past the ruling
  const b = await w.adapter();
  assert.deepEqual(w.stored().round, { built: true, reviewOpen: true }, "dir and hash match: the round state comes back");
  assert.equal(await b.launch("builder"), undefined, "no ctime binding to a parent file: the owner's approval of this version comes back from the session entry");
});

test("handoff plan.md rewritten after the ruling -> the scratch plan's dialog approval still comes back (plan.md is information)", async () => {
  const w = await fromApprovedRound();
  w.pastPlans();
  w.rule("ruling.md", "APPROVED\n");
  w.pastRuling();
  fs.writeFileSync(path.join(w.handoff, "plan.md"), PLAN + "changed\n");
  const b = await w.adapter();
  assert.equal(await b.launch("builder"), undefined);
});

test("old APPROVED ruling -> plan edited -> session rewrites matching hash -> fresh adapter -> nothing granted", async () => {
  const w = await fromApprovedRound();
  w.pastPlans();
  w.rule("ruling.md", "APPROVED\n");
  w.pastRuling();
  fs.appendFileSync(w.planFile, "\nA step the parent never saw.\n");
  w.forge({ ...w.stored(), plan: { topic: "widget", hash: w.hash() }, approved: true });
  const b = await w.adapter();
  assert.ok(planRequired(await b.launch("builder")));
});

test("session-written round-state.json with approved: true and matching hash but NO parent APPROVED ruling -> nothing granted", async (t) => {
  const w = world(t);
  w.forge({ handoffDir: w.handoff, plan: { topic: "widget", hash: w.hash() }, approved: true, status: "approved", planReview: null, chain: "main", chains: {}, reviewCount: 0, planReviewCount: 0 });
  const b = await w.adapter();
  assert.ok(planRequired(await b.launch("builder")));
});

test("ruling-<n>.md APPROVED and ruling.md SHIP change nothing: the dialog approval comes back from the session entry", async () => {
  const w = await fromApprovedRound();
  w.pastPlans();
  w.rule("ruling-2.md", "APPROVED\n");
  w.rule("ruling.md", "SHIP\n");
  const b = await w.adapter();
  assert.equal(await b.launch("builder"), undefined);
});

test("scratch plan differs from the handoff plan.md -> the scratch plan's dialog approval comes back, no parent file needed", async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.handoff, "plan.md"), PLAN + "\nThe version the parent read.\n");
  const a = await w.adapter();
  assert.equal(await a.checkpoint(), "approve");
  w.pastPlans();
  w.rule("ruling.md", "APPROVED\n"); // newer than both plan files: only the hashes differ
  await a.down();
  assert.equal((w.stored().plan as { hash: string }).hash, w.hash(), "dir and scratch hash match");
  const b = await w.adapter();
  assert.equal(await b.launch("builder"), undefined);
});

test("different handoff dir -> discarded", async () => {
  const w = await fromApprovedRound();
  w.forge({ ...w.stored(), handoffDir: path.join(path.dirname(w.handoff), "other") });
  w.pastPlans();
  w.rule("ruling.md", "APPROVED\n");
  w.pastRuling();
  const b = await w.adapter();
  assert.equal(w.stored().handoffDir, w.handoff);
  assert.deepEqual(w.stored().round, { built: false, reviewOpen: false }, "no round state came back");
  const r = await b.launch("builder");
  assert.equal(r, undefined, "the approval is the owner's, from the session entry, not from round-state.json");
  assert.deepEqual(w.stored().round, { built: true, reviewOpen: false }, "a first build, not a revision of the discarded round");
});

test("no PI_FOREMAN_HANDOFF_DIR -> no file written", async (t) => {
  const w = world(t, false);
  const a = await w.adapter();
  assert.equal(await a.checkpoint(), "approve");
  assert.equal(await a.launch("builder"), undefined);
  assert.equal(await a.launch("reviewer"), undefined);
  await a.ownerPrompt();
  assert.equal(fs.existsSync(w.stateFile), false);
  assert.deepEqual(fs.readdirSync(w.handoff).filter((f) => f.includes("round-state")), []);
});

test("an owner prompt clears the round state in the file", async () => {
  const w = await fromApprovedRound(); // approved, a builder and a reviewer ran
  const a = await w.adapter();
  assert.equal(await a.launch("builder"), undefined);
  assert.deepEqual(w.stored().round, { built: true, reviewOpen: false, revisionAnswered: true });
  await a.ownerPrompt();
  assert.deepEqual(w.stored().round, { built: false, reviewOpen: false });
  await a.down();
  const b = await w.adapter();
  assert.equal(await b.launch("builder"), undefined, "the owner's approval restored from the session entry");
  assert.equal(await b.launch("reviewer"), undefined);
  assert.equal(await b.launch("builder"), undefined, "revision 1: the cleared count did not come back");
});

test("a file of the older shape (chains, counters) restores its main chain's state and drops the counters", async (t) => {
  const w = world(t);
  const chains = { main: { revisions: 7, exempt: 1, built: true, reviewOpen: true, secOpen: true }, P4: { revisions: 2, exempt: 1, built: false, reviewOpen: false } };
  w.forge({ handoffDir: w.handoff, plan: null, chain: "P4", chains, reviewCount: 9, planReviewCount: 4, refusal: { key: "P4", at: 1 } });
  const r = restoreRoundState(w.handoff, () => null);
  assert.ok(r);
  assert.deepEqual(r.round, { built: true, reviewOpen: true });
  assert.equal("approval" in r, false, "round-state.json never brings back an approval");
  // through the adapter: the counters are gone from the rewritten file
  const b = await w.adapter();
  assert.equal(await b.launch("reviewer"), undefined);
  assert.equal("reviewCount" in w.stored() || "chains" in w.stored(), false);
});

test("a ruling whose mtime is not before the session start is delivered before the launch, not as plan_required (flake cause)", async () => {
  const w = await fromApprovedRound();
  w.rule("ruling.md", "APPROVED\n");
  const future = (Date.now() + 60_000) / 1000;
  fs.utimesSync(path.join(w.handoff, "ruling.md"), future, future);
  const b = await w.adapter(false);
  const r = await b.launch("builder");
  assert.ok(r?.block && /a newer ruling arrived before this launch/.test(r.reason ?? ""), JSON.stringify(r));
  assert.equal(planRequired(r), false);
});
