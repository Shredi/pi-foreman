// T5 (plan test-wait, Part 4.1-4.3 with Ruling 2): a child `test_run` call has one deadline, started in the tool_call hook before the gate. Every check before
// `execute` (each judge attempt and its retry, the protected check, the child-ask chain and the ask itself) shares it minus 10 s; a check still open at the
// deadline refuses the call, nothing starts, and an open ask ends with the call (its `ask.md` carries the deadline, so the parent's dialog closes with no ruling).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Classifier, ProtectedCache } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall, ProtectedCall, ProtectedCheckCtx } from "../classifier.ts";
import type { ProtectedMatch } from "../protected.ts";
import { ChildAskWatch, readChildAsk, type ChildAskEvent } from "../childask.ts";
import { r11Rig } from "./_r11rig.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";

type T = Parameters<typeof r11Rig>[0];
const realSetTimeout = setTimeout;
const sleep = (ms: number) => new Promise((r) => realSetTimeout(r, ms));
async function until<X>(f: () => X | undefined | false, ms = 4000): Promise<X> {
  for (let i = 0; i < ms / 10; i++) {
    const v = f();
    if (v) return v;
    await sleep(10);
  }
  throw new Error("timed out");
}

// ------------------------------------------------------------------ classifier: the deadline bounds every attempt

function hangRegistry() {
  const calls: number[] = [];
  const registry = { find: () => ({ id: "m" }), complete: () => (calls.push(Date.now()), new Promise<never>(() => undefined)) };
  return { registry, calls };
}
const config = { providers: { fake: { roles: { review: { model: "fake/m" } } } } };
const CALL: JudgeCall = { tool: "bash", payload: "bash s.sh", reason: "danger-inline-code: x", kind: "child", role: "builder", cwd: "/w", worktree: "/w", defaultBranch: "main" };
const entry = { id: "P2", kind: "host" as const, glob: "prod-*", note: "production", source: "user" };
const MATCH: ProtectedMatch = { entries: [entry], classes: ["read"], remoteClasses: [], opaque: false, remoteOpaque: false, kinds: ["host"] };
const PCALL: ProtectedCall = { tool: "bash", payload: "ls /srv/data", kind: "child", role: "builder", cwd: "/w", worktree: "/w", branch: "main", remotes: [] };

const jctx = (reg: ReturnType<typeof hangRegistry>, timeoutMs: number, deadlineAt: number | undefined, retries: string[] = []): ClassifierCtx =>
  ({ registry: reg.registry as never, config, provider: "fake", timeoutMs, ...(deadlineAt !== undefined ? { deadlineAt } : {}), onRetry: (r: string) => retries.push(r) }) as ClassifierCtx;

test("judge: a deadline bounds the first attempt, and no retry starts when less than 1 s is left", async () => {
  const reg = hangRegistry();
  const retries: string[] = [];
  const t0 = Date.now();
  const r = await new Classifier().judge(CALL, jctx(reg, 3000, t0 + 1500, retries));
  assert.equal(r.clear, false);
  assert.equal("cause" in r ? r.cause : null, "timeout");
  assert.equal(reg.calls.length, 1, "one attempt only");
  assert.deepEqual(retries, []);
  assert.ok(Date.now() - t0 < 2500, `ended at the deadline, not after the 3 s attempt (${Date.now() - t0} ms)`);
});

test("judge: the retry gets only the time left", async () => {
  const reg = hangRegistry();
  const retries: string[] = [];
  const t0 = Date.now();
  const r = await new Classifier().judge(CALL, jctx(reg, 2000, t0 + 3500, retries));
  assert.equal("cause" in r ? r.cause : null, "timeout");
  assert.equal(reg.calls.length, 2);
  assert.deepEqual(retries, ["timeout"]);
  assert.ok(Date.now() - t0 < 3900, `the retry was cut at the deadline, not after its own 2 s limit (${Date.now() - t0} ms)`);
});

test("judge: a deadline with less than 1 s left starts no model call", async () => {
  const reg = hangRegistry();
  const r = await new Classifier().judge(CALL, jctx(reg, 3000, Date.now() + 500));
  assert.equal("cause" in r ? r.cause : null, "timeout");
  assert.equal(reg.calls.length, 0);
});

test("protected check: the deadline bounds the attempts the same way", async () => {
  const reg = hangRegistry();
  const t0 = Date.now();
  const c = { ...jctx(reg, 3000, t0 + 1500), match: MATCH, task: "", denyEntries: [], checkMode: "model", version: 1, away: false } as ProtectedCheckCtx;
  const v = await new ProtectedCache().check(PCALL, c);
  assert.equal(v.accepted, "refuse");
  assert.equal(v.cause, "timeout");
  assert.equal(reg.calls.length, 1);
  assert.ok(Date.now() - t0 < 2500, `ended at the deadline (${Date.now() - t0} ms)`);
});

// ------------------------------------------------------------------ the gate: the call's deadline

const registry = (reply: string) => ({ find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: async () => ({ content: [{ type: "text", text: reply }], stopReason: "stop", usage: { input: 1, output: 1 } }) });
const hangingRegistry = () => ({ find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: () => new Promise<never>(() => undefined) });
const cfg = (extra: Record<string, unknown> = {}) => ({ providers: { fake: { review: { model: "m" }, roles: Object.fromEntries(["explorer", "builder", "reviewer"].map((r) => [r, { model: `fake/${r}` }])) } }, presence: { enabled: false }, ...extra });
const ASK = JSON.stringify({ verdict: "owner", class: "data-loss", reason: "cannot tell" });
const tmp = (t: T): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pf-call-deadline-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
async function childRig(t: T, askDir: string | null, reg: unknown, config: Record<string, unknown>) {
  const prev = process.env[BINDINGS_ENV];
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-s", workspace: "", role: "builder", launchId: "L9", kind: "first", model: null, ...(askDir ? { askDir } : {}) } });
  t.after(() => {
    if (prev === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = prev;
  });
  return r11Rig(t, {}, { ctx: { modelRegistry: reg }, config, child: true });
}
// `git branch -D` is a judge-first command: the test_run gate view sends it to the judge
const DANGER = { command: ["git", "branch", "-D", "old-topic"] };
/** Steps the mocked clock until `done` is true (a wait that began before the mock holds a real 250 ms timer, so each step also sleeps in real time). */
async function stepUntil(done: () => boolean, stepMs: number, limitMs: number): Promise<number> {
  let at = 0;
  while (!done() && at < limitMs) {
    mock.timers.tick(stepMs);
    at += stepMs;
    await sleep(25);
  }
  return at;
}

test("an unanswered child question ends with the call's deadline: ask.md carries it, the call is refused with the 150 s text, a new call asks again, and the parent's watch finds the first ask expired", async (t) => {
  const dir = tmp(t);
  const r = await childRig(t, dir, registry(ASK), cfg());
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const t0 = Date.now();
  let res: { reason?: string; block?: boolean } | undefined;
  try {
    const p = r.call("test_run", DANGER);
    void p.then((v) => void (res = v as typeof res));
    const ask = (await until(() => readChildAsk(dir)))!;
    assert.ok(ask.deadline <= t0 + 150_000, "the ask ends with the call, not after 15 minutes");
    assert.ok(ask.deadline > t0 + 100_000);
    // steps of 50 s: a jump of two minutes between the child's checks that the parent is alive resets its count (the live file of this rig does not exist)
    const used = await stepUntil(() => res !== undefined, 50_000, 160_000);
    assert.ok(res, "the call ended");
    assert.ok(used <= 150_000, `ended by the call's deadline (${used} ms)`);
    assert.equal(res.block, true);
    assert.match(res.reason ?? "", /permission question not answered within 150 s; nothing started; ask again with a new call/);
    assert.equal(fs.existsSync(path.join(dir, "ruling-1.md")), false, "nothing was ruled");
    // the parent's watch: the first ask's deadline has passed, so its dialog is never shown (or is closed with no ruling)
    const events: ChildAskEvent[] = [];
    let shown = 0;
    const w = new ChildAskWatch(async () => (shown++, { allow: false, noRuling: true }), (e) => events.push(e), { set: () => 0, clear: () => undefined }, () => ask.deadline + 1);
    w.add(dir);
    w.poll();
    await until(() => events.length === 1);
    assert.equal(events[0].kind, "expired");
    assert.equal(shown, 0);
    w.stop();
    // a new call: a new ask (n = 2)
    let res2: unknown;
    const p2 = r.call("test_run", DANGER);
    void p2.then((v) => void (res2 = v));
    await until(() => readChildAsk(dir)?.n === 2);
    await stepUntil(() => res2 !== undefined, 50_000, 160_000);
  } finally {
    mock.timers.reset();
  }
});

test("a slow judge: the call is refused by its deadline (140 s) although two attempts of the configured limit would take 200 s", async (t) => {
  const dir = tmp(t);
  const r = await childRig(t, dir, hangingRegistry(), cfg({ gate: { reviewTimeoutMs: 100_000 } }));
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let res: { reason?: string; block?: boolean } | undefined;
  try {
    const p = r.call("test_run", DANGER);
    void p.then((v) => void (res = v as typeof res));
    const used = await stepUntil(() => res !== undefined, 5000, 190_000);
    assert.ok(res, "the call ended");
    assert.ok(used <= 150_000, `refused by the 150 s call deadline (${used} ms)`);
    assert.equal(res.block, true);
    assert.match(res.reason ?? "", /did not answer in time/);
  } finally {
    mock.timers.reset();
  }
});
