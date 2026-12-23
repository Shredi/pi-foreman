import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { causeOfCustom } from "../usage.ts";
import { checkRunId, checkWaitPath, ghRunView, Governor, parseStart, resolveBin, resolveGh, WaitRuntime, wakeMessage } from "../wait.ts";
import { parseGhRunView } from "../waitci.ts";
import type { Outcome, Timers, WaitLimits } from "../wait.ts";
import { rmTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-wait-")));
const ws = path.join(root, "ws");
const agentDir = path.join(root, "agent");
const outside = path.join(root, "outside");
for (const d of [ws, path.join(ws, ".workflow"), path.join(ws, ".git"), path.join(agentDir, "pi-foreman", "state", "wait"), outside]) fs.mkdirSync(d, { recursive: true });
execFileSync("git", ["init", "-q", ws]);
fs.symlinkSync(outside, path.join(ws, "out-link"), "dir");
const roots = { worktree: ws, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child: false, role: "foreman", tmpAccess: true, agentDir, home: root, pkgRoot: PKG } as never;
const bound = { cwd: ws, home: root, agentDir, platform: process.platform, roots };
const LIMITS: WaitLimits = { batchWindowSeconds: 300, maxSeconds: 86400, maxActive: 2, ci: true };

test("wait: file path bound (workspace, .workflow, state/wait allowed; escapes and protected refused)", () => {
  for (const p of ["build/done.flag", ".workflow/ready", path.join(agentDir, "pi-foreman", "state", "wait", "x")]) {
    assert.ok("path" in checkWaitPath(p, bound), p);
  }
  for (const p of [path.join(outside, "x"), "../outside/x", "out-link/x", ".git/HEAD", path.join(agentDir, "pi-foreman", "state", "marker.json")]) {
    const r = checkWaitPath(p, bound);
    assert.ok("error" in r && r.error.includes("refused"), p);
  }
  assert.match((checkWaitPath(".git/HEAD", bound) as { error: string }).error, /write protection/);
  assert.match((checkWaitPath("a.txt", { ...bound, roots: null }) as { error: string }).error, /gate roots are unavailable/);
});

test("wait: runId validation and kind arguments", () => {
  assert.deepEqual(checkRunId("12345678901"), { runId: "12345678901" });
  for (const bad of ["", "12a", "1; rm", "-1", "123456789012345678901", "1\n2", null]) assert.ok("error" in checkRunId(bad), String(bad));
  assert.ok("error" in parseStart({ kind: "ci", runId: "1" }, { ...LIMITS, ci: false }, bound));
  assert.ok("kind" in parseStart({ kind: "timer", seconds: 86401 }, LIMITS, bound), "a timer within the 10-year bound is accepted");
  assert.ok("error" in parseStart({ kind: "timer", seconds: 0 }, LIMITS, bound));
  assert.ok("error" in parseStart({ kind: "pid", pid: 1 }, LIMITS, bound));
  assert.deepEqual(parseStart({ kind: "timer", seconds: 5, note: "a\nb" }, LIMITS, bound), { kind: "timer", seconds: 5, note: "a b" });
});

/** Fake clock: one-shot timers fired by advance(). */
function fakeClock() {
  let now = 0;
  let next = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    set(fn, ms) {
      due.set(++next, { at: now + ms, fn });
      return next;
    },
    clear(h) {
      due.delete(h as number);
    },
  };
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const [id, t] = [...due.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0] ?? [];
      if (id === undefined) break;
      due.delete(id);
      now = t!.at;
      t!.fn();
    }
    now = end;
  };
  return { timers, advance, now: () => now, pending: () => due.size };
}

function runtime(limits: WaitLimits, files: Set<string> = new Set()) {
  const clock = fakeClock();
  const wakes: Outcome[][] = [];
  const trace: Record<string, unknown>[] = [];
  const rt = new WaitRuntime({ timers: clock.timers, now: clock.now, limits: () => limits, stat: (p) => (files.has(p) ? 7 : null), alive: () => true, gh: () => Promise.reject(new Error("unused")), wake: (o) => wakes.push(o), trace: (r) => trace.push(r) });
  return { rt, clock, wakes, trace };
}

test("wait: maxActive refuses one wait too many", () => {
  const { rt, trace } = runtime(LIMITS);
  assert.ok("id" in rt.start({ kind: "file", path: "/a", note: "" }));
  assert.ok("id" in rt.start({ kind: "pid", pid: 4242, note: "" }));
  const r = rt.start({ kind: "file", path: "/b", note: "" });
  assert.ok("error" in r && r.error.includes("wait.maxActive 2"));
  assert.deepEqual(trace.map((t) => t.decision), ["start", "start", "refused"]);
  rt.dispose();
});

test("wait: governor sends the first trigger at once and batches the later ones of the window into one wake", () => {
  const files = new Set<string>();
  const { rt, clock, wakes, trace } = runtime({ ...LIMITS, maxActive: 8, batchWindowSeconds: 60 }, files);
  rt.start({ kind: "timer", seconds: 10, note: "t" });
  rt.start({ kind: "file", path: "/f", note: "f" });
  rt.start({ kind: "timer", seconds: 3600, note: "late" });
  clock.advance(10_000);
  assert.equal(wakes.length, 1, "the first outcome goes out at once");
  assert.deepEqual(wakes[0].map((o) => [o.kind, o.outcome]), [["timer", "elapsed"]]);
  files.add("/f");
  clock.advance(5_000);
  assert.equal(wakes.length, 1, "inside the window: batched");
  clock.advance(54_000);
  assert.equal(wakes.length, 1, "window opened at 10 s, closes at 70 s");
  clock.advance(1_000);
  assert.equal(wakes.length, 2);
  assert.deepEqual(wakes[1].map((o) => [o.kind, o.outcome]), [["file", "exists, 7 bytes"]]);
  const m = wakeMessage(wakes[1]);
  assert.equal(m.customType, "foreman_wake");
  assert.deepEqual(m.details, { kinds: ["file"], ids: ["w2"] });
  assert.equal(m.content.split("\n").length, 1);
  assert.deepEqual(trace.filter((t) => t.decision === "wake").map((t) => t.wakeKinds), ["timer", "file"]);
  assert.equal(rt.active, 1);
  rt.dispose();
  assert.equal(clock.pending(), 0, "dispose clears every timer");
});

test("wait: zero window wakes at once; the window closes early when no wait remains", () => {
  const a = runtime({ ...LIMITS, batchWindowSeconds: 0 });
  a.rt.start({ kind: "timer", seconds: 1, note: "" });
  a.rt.start({ kind: "timer", seconds: 100, note: "" });
  a.clock.advance(1000);
  assert.equal(a.wakes.length, 1);
  a.rt.dispose();

  const b = runtime({ ...LIMITS, batchWindowSeconds: 300 });
  b.rt.start({ kind: "timer", seconds: 1, note: "" });
  b.rt.start({ kind: "timer", seconds: 20, note: "" });
  b.clock.advance(1000);
  assert.equal(b.wakes.length, 1, "the first outcome goes out at once");
  b.clock.advance(19_000);
  assert.equal(b.wakes.length, 2, "last wait resolved: no need to wait out the window");
  assert.equal(b.wakes[1].length, 1);
  b.rt.start({ kind: "timer", seconds: 1, note: "" });
  b.clock.advance(1000);
  assert.equal(b.wakes.length, 3, "a later trigger with no window open goes out at once");

  const c = runtime({ ...LIMITS, maxActive: 8, batchWindowSeconds: 300 });
  c.rt.start({ kind: "timer", seconds: 1, note: "" });
  c.rt.start({ kind: "timer", seconds: 2, note: "" });
  c.rt.start({ kind: "timer", seconds: 100, note: "" });
  c.clock.advance(2000);
  assert.equal(c.wakes.length, 1, "first at once, the second is batched");
  assert.ok(c.rt.cancel("w3"));
  assert.equal(c.wakes.length, 2, "a cancel that leaves no wait closes the window");
  const g = new Governor({ windowMs: () => 0, active: () => 0, timers: c.clock.timers, send: () => assert.fail("nothing pending") });
  g.check();
});

test("wait: an event wait has no timeout; a pressure wait keeps min(boundSeconds, maxSeconds)", () => {
  const { rt, clock, wakes } = runtime({ ...LIMITS, maxSeconds: 30, batchWindowSeconds: 0 });
  rt.start({ kind: "pid", pid: 4242, note: "" });
  clock.advance(86_400_000 * 2);
  assert.equal(wakes.length, 0, "still open after two days, past wait.maxSeconds");
  assert.equal(rt.active, 1);
  assert.equal(rt.list()[0].leftSeconds, 0, "no deadline: 0 on the wire");
  rt.dispose();
  const p = runtime({ ...LIMITS, maxSeconds: 30, batchWindowSeconds: 0 });
  p.rt.start({ kind: "pressure", mode: "critical", args: [1], pollMs: 3_600_000, boundSeconds: Infinity, note: "" });
  p.clock.advance(30_000);
  assert.equal(p.wakes.length, 1, "the pressure wait ends at wait.maxSeconds");
  p.rt.dispose();
});

test("wait: causeOfCustom maps foreman_wake to the wake cause", () => {
  assert.equal(causeOfCustom("foreman_wake"), "wake");
});

test("wait: a file poll keeps a bounded number of timer handles", () => {
  const { rt, clock } = runtime(LIMITS);
  rt.start({ kind: "file", path: "/never", note: "" });
  clock.advance(2000 * 500);
  assert.ok(clock.pending() <= 2, `pending timers: ${clock.pending()}`);
  rt.dispose();
  assert.equal(clock.pending(), 0);
});

test("wait: ci start is refused when ghRefusal reports no gh", () => {
  const clock = fakeClock();
  const rt = new WaitRuntime({ timers: clock.timers, now: clock.now, limits: () => LIMITS, stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("unused")), ghRefusal: () => "gh missing", wake: () => {}, trace: () => {} });
  const r = rt.start({ kind: "ci", runId: "1", note: "" });
  assert.ok("error" in r && r.error.includes("gh missing"));
  assert.equal(rt.active, 0);
});

const CI_URL = "https://example.invalid/run/1";
const CI_STARTED = Date.parse("2026-01-02T03:04:05.000Z");
const ciAnswer = (attempt: number, status: string, completedAt: number | null = null, conclusion = "success") => ({ attempt, status, completedAt, conclusion, url: CI_URL });
const old = ciAnswer(1, "completed", CI_STARTED - 60_000, "failure");
const justBefore = { ...old, completedAt: CI_STARTED - 1 };
const fresh = ciAnswer(2, "completed", CI_STARTED + 1);
const ciResult = (attempt: number) => `success (attempt ${attempt}) ${CI_URL}`;
const noCompletion = (attempt: number, conclusion: string) => `no new completion confirmed: attempt ${attempt} is completed (${conclusion}), but no job end after the start of this wait was found ${CI_URL}`;
const ghError = new Error("gh unavailable");

function scriptedCi(gh: (now: number) => Promise<ReturnType<typeof ciAnswer>>) {
  const clock = fakeClock();
  clock.advance(CI_STARTED);
  const wakes: Outcome[][] = [];
  const polled: number[] = [];
  const rt = new WaitRuntime({ timers: clock.timers, now: clock.now, limits: () => LIMITS, stat: () => null, alive: () => true,
    gh: () => { polled.push(clock.now() - CI_STARTED); return gh(clock.now() - CI_STARTED); }, wake: (o) => wakes.push(o), trace: () => {} });
  rt.start({ kind: "ci", runId: "1", note: "" });
  return { rt, wakes, polled, advance: async (ms: number) => {
    clock.advance(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
    return wakes.flatMap((o) => o.map((w) => w.outcome));
  } };
}

type CiCase = [name: string, replies: (ReturnType<typeof ciAnswer> | Error)[], outcome: string];
const ciCases: CiCase[] = [
  ["confirms no new completion after two old answers", [old, old], noCompletion(1, "failure")],
  ["accepts a newer attempt with a new job end", [old, fresh], ciResult(2)],
  ["rechecks a newer attempt that also ended before the wait", [old, { ...old, attempt: 2 }, { ...old, attempt: 2 }], noCompletion(2, "failure")],
  ["queued on the same number does not make an old end new", [ciAnswer(1, "queued"), old, fresh], ciResult(2)],
  ["an accepted queued answer resets the unconfirmed attempt", [old, ciAnswer(1, "queued"), old, fresh], ciResult(2)],
  ["accepts a new job end after a running answer", [ciAnswer(2, "in_progress"), fresh], ciResult(2)],
  ["accepts a first answer already proven new", [fresh], ciResult(2)],
  ["does not confirm a cancelled attempt with no job end", [ciAnswer(2, "completed", null, "cancelled"), ciAnswer(2, "completed", null, "cancelled")], noCompletion(2, "cancelled")],
  ["accepts a job ending exactly at the start", [ciAnswer(1, "completed", CI_STARTED)], ciResult(1)],
  ["does not accept a job ending 1 ms before the start", [justBefore, justBefore], noCompletion(1, "failure")],
  ["ignores a lower completed attempt even with a new job end", [ciAnswer(2, "in_progress"), { ...fresh, attempt: 1 }, fresh], ciResult(2)],
  ["ignores a lower queued attempt without resetting the unconfirmed one", [{ ...old, attempt: 2 }, ciAnswer(1, "queued"), { ...old, attempt: 2 }], noCompletion(2, "failure")],
  ["treats a first poll error as no answer", [ghError, old, old], noCompletion(1, "failure")],
  ["keeps the unconfirmed attempt across a poll error", [old, ghError, old], noCompletion(1, "failure")],
];
for (const [name, replies, outcome] of ciCases) {
  test(`wait: ci ${name}`, async () => {
    let i = 0;
    const h = scriptedCi(() => {
      const answer = replies[i++];
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    });
    for (let n = 0; n < replies.length - 1; n++) assert.deepEqual(await h.advance(n === 0 ? 0 : 60_000), []);
    assert.deepEqual(await h.advance(replies.length === 1 ? 0 : 60_000), [outcome]);
    assert.deepEqual(h.polled, replies.map((_, n) => n * 60_000));
    assert.equal(wakeMessage(h.wakes[0]).content, `foreman_wait w1 (ci): ${outcome}`);
    h.rt.dispose();
  });
}

test("wait: ci recheck at 60 s ends before a rerun visible at 61 s", async () => {
  const h = scriptedCi((now) => Promise.resolve(now < 61_000 ? old : fresh));
  assert.deepEqual(await h.advance(0), []);
  assert.deepEqual(await h.advance(59_999), []);
  assert.deepEqual(await h.advance(1), [noCompletion(1, "failure")]);
  await h.advance(1000);
  assert.deepEqual(h.polled, [0, 60_000]);
  h.rt.dispose();
});

test("wait: ci three answers without a run attempt end with poll-error", async () => {
  const h = scriptedCi(() => new Promise((resolve) => resolve(parseGhRunView(JSON.stringify({ status: "completed", conclusion: "failure", url: CI_URL })))));
  assert.deepEqual(await h.advance(0), []);
  assert.deepEqual(await h.advance(60_000), []);
  assert.deepEqual(await h.advance(60_000), ["poll-error: gh run view: no run attempt"]);
  h.rt.dispose();
});

const completedJob = (time: number) => ({ status: "completed", completedAt: new Date(time).toISOString() });
const ciSummaryArgs = ["run", "view", "1", "--json", "status,conclusion,url,attempt"];
const ciPinnedArgs = (attempt: string) => ["run", "view", "1", "--attempt", attempt, "--json", "status,conclusion,url,attempt,jobs"];

function ciGhJson({ completedAt, ...run }: typeof old, jobEnd = completedAt) {
  return JSON.stringify(jobEnd === null ? run : { ...run, jobs: [completedJob(jobEnd)] });
}

function racingGh() {
  const calls: string[][] = [];
  const view = (now: number) => ghRunView("1", ws, (args) => {
    calls.push(args);
    if (args.includes("--attempt")) return Promise.resolve(ciGhJson(args[4] === "1" ? old : fresh));
    const latest = now === 0 ? old : fresh;
    // The unpinned run read still sees the old failure, but the unpinned jobs read sees the rerun.
    return Promise.resolve(ciGhJson({ ...latest, url: `${CI_URL}/latest` }, args.at(-1)?.endsWith(",jobs") ? fresh.completedAt : null));
  });
  return { calls, view };
}

test("wait: ci gh pins the jobs read to the completed attempt", async () => {
  const { calls, view } = racingGh();
  const answer = await view(0);
  assert.equal(answer.completedAt, old.completedAt, "attempt 1 must not have attempt 2's job end");
  assert.deepEqual(answer, old, "only the pinned answer is returned");
  assert.deepEqual(calls, [ciSummaryArgs, ciPinnedArgs("1")]);
});

test("wait: ci gh leaves an old pinned result unconfirmed and reports the rerun on the next poll", async (t) => {
  const { calls, view } = racingGh();
  const h = scriptedCi(view);
  t.after(() => h.rt.dispose());
  assert.deepEqual(await h.advance(0), [], "the old failure must not wake the wait");
  assert.deepEqual(calls, [ciSummaryArgs, ciPinnedArgs("1")]);
  assert.equal(h.rt.active, 1);
  assert.deepEqual(await h.advance(60_000), [ciResult(2)]);
  assert.deepEqual(calls, [ciSummaryArgs, ciPinnedArgs("1"), ciSummaryArgs, ciPinnedArgs("2")]);
});

test("wait: ci gh reads only the summary for an incomplete run", async () => {
  const calls: string[][] = [];
  const running = ciAnswer(2, "in_progress", null, "");
  assert.deepEqual(await ghRunView("1", ws, (args) => {
    calls.push(args);
    return Promise.resolve(ciGhJson(running, fresh.completedAt));
  }), running);
  assert.deepEqual(calls, [ciSummaryArgs]);
});

const ghExit = Object.assign(new Error("attempt read failed"), { code: 1 });
for (const [name, replies, message] of [
  ["rejects a failed pinned read", [ciGhJson(old, null), ghExit], ghExit.message],
  ["rejects a summary without an attempt", [JSON.stringify({ status: "in_progress" })], "gh run view: no run attempt"],
  ["rejects a pinned answer without a valid attempt", [ciGhJson(old, null), ciGhJson({ ...old, attempt: 0 })], "gh run view: no run attempt"],
] as const) {
  test(`wait: ci gh ${name}`, async (t) => {
    const calls: string[][] = [];
    const view = () => {
      let i = 0;
      return ghRunView("1", ws, (args) => {
        calls.push(args);
        const reply: string | Error = replies[i++];
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      });
    };
    const expectedCalls = replies.length === 2 ? [ciSummaryArgs, ciPinnedArgs("1")] : [ciSummaryArgs];
    await assert.rejects(view, { message });
    assert.deepEqual(calls, expectedCalls);
    const h = scriptedCi(view);
    t.after(() => h.rt.dispose());
    assert.deepEqual(await h.advance(0), []);
    assert.deepEqual(await h.advance(60_000), []);
    assert.deepEqual(await h.advance(60_000), [`poll-error: ${message}`]);
  });
}

for (const [name, jobs, last] of [
  ["takes the latest end among jobs carried over from earlier attempts", [completedJob(CI_STARTED), completedJob(CI_STARTED - 60_000)], CI_STARTED],
  ["returns no proof if a job is still open", [completedJob(CI_STARTED), { status: "in_progress", completedAt: "0001-01-01T00:00:00Z" }], null],
  ["returns no proof without jobs", [], null],
  ["returns no proof with an unreadable job end", [completedJob(CI_STARTED), { status: "completed", completedAt: "not a date" }], null],
] as const) {
  test(`wait: ci gh answer ${name}`, () => {
    assert.deepEqual(parseGhRunView(JSON.stringify({ status: "completed", attempt: 2, conclusion: "success", url: CI_URL, jobs })), ciAnswer(2, "completed", last));
  });
}

test("wait: ci gh answer rejects non-positive, non-integer and non-numeric attempts", () => {
  for (const attempt of [0, -1, 1.5, "2"]) assert.throws(() => parseGhRunView(JSON.stringify({ attempt })), /gh run view: no run attempt/);
});

test("resolveGh: skips empty, relative and workspace PATH entries, so a planted gh is not picked", { skip: posixOnly }, () => {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const d of [ws, bin]) {
    fs.writeFileSync(path.join(d, "gh"), "#!/bin/sh\n");
    fs.chmodSync(path.join(d, "gh"), 0o755);
  }
  const env = (p: string): NodeJS.ProcessEnv => ({ PATH: p });
  assert.equal(resolveGh(ws, env([ "", ".", "bin", ws, bin].join(":")), "linux"), path.join(bin, "gh"));
  assert.equal(resolveGh(ws, env(["", ".", "bin", ws, path.join(ws, "sub")].join(":")), "linux"), null);
  assert.equal(resolveGh(ws, env(""), "linux"), null);
  fs.unlinkSync(path.join(bin, "gh"));
  assert.equal(resolveGh(ws, env([ws, bin].join(":")), "linux"), null);
});

test("resolveBin: glab and gh are found outside the workspace only, with explicit extensions on win32", { skip: posixOnly }, () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "pf-bin-ws-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pf-bin-"));
  try {
    for (const d of [ws, bin]) fs.writeFileSync(path.join(d, "glab"), "#!/bin/sh\n");
    assert.equal(resolveBin("glab", ws, { PATH: [ws, bin].join(":") }, "linux"), path.join(bin, "glab"));
    assert.equal(resolveBin("glab", ws, { PATH: ws }, "linux"), null);
    fs.writeFileSync(path.join(bin, "gh.cmd"), "");
    assert.equal(resolveBin("gh", ws, { PATH: bin }, "linux"), null);
  } finally {
    rmTestTmp(ws);
    rmTestTmp(bin);
  }
});

test("wait: changed hook fires on start and on resolve", () => {
  const clock = fakeClock();
  let n = 0;
  const rt = new WaitRuntime({ timers: clock.timers, now: clock.now, limits: () => LIMITS, stat: () => null, alive: () => true, gh: () => Promise.reject(new Error("unused")), wake: () => {}, trace: () => {}, changed: () => n++ });
  rt.start({ kind: "timer", seconds: 10, note: "t" });
  assert.equal(n, 1);
  assert.equal(rt.list()[0].note, "t");
  clock.advance(11_000);
  assert.equal(n, 2);
  assert.equal(rt.list().length, 0);
  rt.dispose();
});
