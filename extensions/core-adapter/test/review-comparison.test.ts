import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { world, tick, untilComparisonIdle, type WorldOpts } from "./_r46world.ts";
import { bindingOf, type RecSpec } from "./_verdict-rig.ts";
import { latestCeremonyState } from "../planstate.ts";
import { MAX_REVIEWS } from "../reviews.ts";

const fail = (text: string, line = 1): RecSpec => ({ verdict: "fail", findings: [{ kind: "defect", file: "a.ts", class: "race", text, line }] });
const result = (runId: string, cwd?: string) => ({ runId, status: "completed", success: true, results: [{ agent: "reviewer", status: "completed", success: true, cwd, output: "not the structured evidence" }] });

function setup(t: Parameters<typeof world>[0], opts: WorldOpts = {}) {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const w = world(t, { ...opts, ceremony: { default: "standard", reviewPerRevision: false, ...opts.ceremony }, sent });
  const runGit = (...args: string[]) => execFileSync("git", ["-c", "user.name=Replay", "-c", "user.email=replay@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: w.project });
  runGit("init", "-q", "-b", "main");
  runGit("commit", "-q", "--allow-empty", "-m", "seed");
  runGit("checkout", "-q", "-b", "comparison");
  const git = (dir: string) => {
    runGit("worktree", "add", "-q", "-b", path.basename(dir), dir);
    return fs.realpathSync(dir);
  };
  const hints = () => sent.filter(({ message }) => message.customType === "pi-foreman-review-comparison");
  return { w, git, hints, sent };
}

type Adapter = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
async function record(a: Adapter, spec: RecSpec, cwd: string, actual = cwd) {
  const r = await a.reviewLaunch("[pre-pr] review the change", { cwd });
  assert.equal(r.blocked, null);
  assert.ok(a.record(r.id, spec));
  const run = `run-${r.id}`;
  const before = await a.recordedReviews(run);
  await untilComparisonIdle(a, async () => { // the comparison runs on its own chain after the record
    a.endEvent(result(run, actual));
    await waitFor(async () => await a.recordedReviews(run) > before, "review recording timed out");
  }, run);
  return run;
}

async function waitFor(done: () => boolean | Promise<boolean>, message: string) {
  const deadline = Date.now() + 10_000;
  while (!await done()) {
    assert.ok(Date.now() < deadline, message);
    await tick(25);
  }
}

test("recurrence, subset and a distinct same-file defect are data and never refuse urgent launches", async (t) => {
  const { w, git, hints } = setup(t);
  const a = await w.adapter();
  const first = fail("first failure");
  await record(a, { ...first, findings: [...first.findings!, ...fail("another failure").findings!] }, w.project);
  await record(a, first, w.project);
  await record(a, first, w.project);
  await record(a, fail("different failure", 14), w.project);
  assert.equal(hints().length, 3);
  const [subset, repeated, distinct] = hints();
  assert.match(subset.message.content, /Prior FAIL[\s\S]*another failure[\s\S]*Current FAIL/);
  assert.equal(repeated.message.content.split("first failure").length, 3);
  assert.match(distinct.message.content, /Prior FAIL[\s\S]*first failure[\s\S]*Current FAIL[\s\S]*a\.ts:14.*race.*different failure/);
  assert.doesNotMatch(distinct.message.content, /not the structured evidence/);
  for (const { message, options } of hints()) {
    assert.equal((message as { display?: boolean }).display, false);
    assert.deepEqual(options, { triggerTurn: false });
  }
  const urgent = git(path.join(path.dirname(w.project), "urgent"));
  const builder = await a.agentLaunch("builder", "urgent independent work", { cwd: urgent });
  assert.equal(builder.blocked, null);
  a.endRunAs(builder.id, "builder", "worked", urgent);
  assert.equal((await a.reviewLaunch("urgent independent review", { cwd: urgent })).blocked, null);
});

test("verified checkouts don't mix, PASS breaks a pair, and an ambiguous completion clears code only in record order", async (t) => {
  const { w, git, hints } = setup(t);
  const b = git(path.join(path.dirname(w.project), "sibling"));
  const a = await w.adapter();
  await record(a, fail("A first"), w.project);
  await record(a, fail("B first"), b);
  await record(a, fail("A second"), w.project);
  assert.match(hints()[0].message.content, /A first[\s\S]*A second/);
  assert.doesNotMatch(hints()[0].message.content, /B first/);
  await record(a, { verdict: "pass" }, w.project);
  await record(a, fail("A after PASS"), w.project);
  assert.equal(hints().length, 1);
  const gap = await a.reviewLaunch("review without a verdict", { cwd: b });
  assert.equal(gap.blocked, null);
  a.endRunMany(gap.id, ["one", "two"]);
  await record(a, fail("A after gap"), w.project);
  await record(a, fail("B after gap"), b);
  assert.equal(hints().length, 1);
  await record(a, fail("B paired"), b);
  await record(a, fail("wrong checkout"), b, w.project);
  await record(a, fail("B after mismatch"), b);
  assert.equal(hints().length, 2);
  const missing = await a.reviewLaunch("[pre-pr] no result cwd", { cwd: b });
  assert.equal(missing.blocked, null);
  assert.ok(a.record(missing.id, fail("result missing its checkout")));
  a.endEvent(result(`run-${missing.id}`));
  await record(a, fail("fresh after missing checkout"), b);
  assert.equal(hints().length, 2, "the recording fallback is not comparison evidence");
});

test("panel shadow FAILs cannot seed or replace the counting comparison sample", async (t) => {
  const { w, hints, sent } = setup(t, { config: { ladder: { reviewPanel: { gates: ["pre-pr"], shadows: ["fake/shadow"] } } } });
  const a = await w.adapter();
  const shadowFail = async (text: string) => {
    const r = await a.reviewLaunch("[panel-shadow:fake/shadow] [pre-pr]", { cwd: w.project });
    assert.equal(r.blocked, null);
    assert.ok(a.record(r.id, fail(text)));
    const runId = `run-${r.id}`;
    a.endEvent(result(runId, w.project));
    await waitFor(async () => (await w.traceEvents()).some((e) => e.event === "review_done" && e.runId === runId && e.kind === "shadow" && e.decision === "fail"), "shadow verdict not consumed");
  };
  const panelCount = () => sent.filter(({ message }) => message.customType === "pi-foreman-panel").length;
  await record(a, { verdict: "pass" }, w.project);
  await waitFor(() => panelCount() >= 1, "first panel did not open");
  await shadowFail("shadow without a sample");
  await record(a, fail("first counting failure"), w.project);
  assert.equal(hints().length, 0, "the first shadow did not seed a comparison");
  await waitFor(() => panelCount() >= 2, "second panel did not open");
  await shadowFail("shadow between counting failures");
  assert.equal(hints().length, 0, "a shadow never publishes a comparison");
  await record(a, fail("second counting failure"), w.project);
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /first counting failure[\s\S]*second counting failure/);
  assert.doesNotMatch(hints()[0].message.content, /shadow/);
});

test("rejected verdicts cannot seed a comparison and break a pending pair", async (t) => {
  const { w, hints, sent } = setup(t);
  const a = await w.adapter();
  const rejected = async (n: number) => {
    const r = await a.reviewLaunch("[pre-pr] rejected record", { cwd: w.project });
    assert.equal(r.blocked, null);
    const b = bindingOf(a.inputOf(r.id));
    assert.ok(b?.verdictDir);
    assert.ok(a.record(r.id, fail("invalid evidence")));
    const file = path.join(b.verdictDir, "verdict.json");
    const verdict = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...verdict, launchId: "unexpected-launch-id" }));
    a.endEvent(result(`run-${r.id}`, w.project));
    await waitFor(() => sent.filter(({ message }) => message.customType === "pi-foreman-review-record-rejected").length === n, "expected a rejected record");
  };
  await rejected(1);
  await record(a, fail("valid before the gap"), w.project);
  assert.equal(hints().length, 0, "the rejected record did not seed a comparison");
  await rejected(2);
  assert.equal(hints().length, 0, "the rejected record did not publish a comparison");
  await record(a, fail("first after the gap"), w.project);
  assert.equal(hints().length, 0, "the rejected record broke the pending pair");
  await record(a, fail("second after the gap"), w.project);
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /first after the gap[\s\S]*second after the gap/);
});

test("an intervening PASS still breaks its pair after eviction from persistent reviews", async (t) => {
  const { w, git, hints } = setup(t);
  const sibling = git(path.join(path.dirname(w.project), "filler"));
  const a = await w.adapter();
  await record(a, fail("earlier FAIL"), w.project);
  const pass = await record(a, { verdict: "pass" }, w.project);
  const saved = () => latestCeremonyState(w.entries)?.reviews ?? [];
  assert.ok(saved().some((r) => r.run === pass && r.verdict === "pass"), "the PASS was persisted");
  for (let i = 0; i < MAX_REVIEWS; i++) await record(a, { verdict: "pass" }, sibling);
  assert.equal(saved().length, MAX_REVIEWS);
  assert.ok(saved().every((r) => r.cwd === sibling), "unrelated PASSes evicted the intervening PASS without filling the FAIL-sample map");
  await record(a, fail("fresh FAIL after eviction"), w.project);
  assert.equal(hints().length, 0, "eviction did not resurrect the earlier FAIL");
  await record(a, fail("paired FAIL after eviction"), w.project);
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /fresh FAIL after eviction[\s\S]*paired FAIL after eviction/);
});

test("ordinary resume without original checkout evidence records a verdict but omits the comparison", async (t) => {
  const { w, hints } = setup(t);
  const a = await w.adapter();
  const outside = path.join(path.dirname(w.project), "outside-git");
  fs.mkdirSync(outside);
  const original = await a.reviewLaunch("review without a git checkout", { cwd: outside });
  assert.equal(original.blocked, null);
  a.endEvent(result(`run-${original.id}`, outside));
  await record(a, fail("verified seed"), w.project);
  const resumed = await a.reviewLaunch("continue review", { action: "resume", id: `run-${original.id}`, cwd: w.project });
  assert.equal(resumed.blocked, null);
  assert.ok(a.record(original.id, fail("resumed without original root")));
  const run = `run-${resumed.id}`;
  await untilComparisonIdle(a, async () => {
    a.endEvent(result(run, w.project));
    await waitFor(async () => await a.recordedReviews(run) === 1, "resumed verdict was not recorded");
  }, run);
  assert.equal(hints().length, 0, "the result cwd does not substitute for original launch evidence");
  await record(a, fail("fresh after uncertain resume"), w.project);
  assert.equal(hints().length, 0, "the uncertain resume did not seed a comparison");
  await record(a, fail("paired after uncertain resume"), w.project);
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /fresh after uncertain resume[\s\S]*paired after uncertain resume/);
});

test("owner input or tier change resets the comparison, but dialog results alone do not", async (t) => {
  const { w, hints } = setup(t);
  const a = await w.adapter();
  await record(a, fail("first"), w.project);
  await a.fire("tool_execution_end", { toolName: "ask_user_question", toolCallId: "ask", isError: false, result: { details: { cancelled: false, answers: [{ question: "Proceed?", answer: "Yes" }] } } });
  await record(a, fail("after answer"), w.project);
  assert.equal(hints().length, 1);
  await a.ownerPrompt();
  await record(a, fail("after owner input"), w.project);
  assert.equal(hints().length, 1);
  await record(a, fail("paired after input"), w.project);
  assert.equal(hints().length, 2);
  await a.writeLedger("# Review comparison\n\n- [ ] 1. Review the change\n");
  await a.command("ceremony", "heavy");
  await record(a, fail("after user tier change"), w.project);
  assert.equal(hints().length, 2);
});

test("a parent brief breaks comparisons on detection, not on file arrival", async (t) => {
  const { w, hints } = setup(t, { handoff: true });
  const a = await w.adapter("startup");
  await record(a, fail("before file"), w.project);
  const pending = await a.reviewLaunch("[pre-pr] pending completion", { cwd: w.project });
  assert.equal(pending.blocked, null);
  assert.ok(a.record(pending.id, fail("before detection")));
  await tick(25);
  fs.writeFileSync(path.join(w.handoff, "brief-1.md"), "New work.\n");
  await untilComparisonIdle(a, async () => {
    a.endEvent(result(`run-${pending.id}`, w.project));
    const deadline = Date.now() + 10_000;
    while (await a.recordedReviews() < 2) {
      assert.ok(Date.now() < deadline);
      await tick(25);
    }
  }, `run-${pending.id}`);
  assert.equal(hints().length, 1);
  await a.call("grep", { pattern: "new", path: "." });
  assert.deepEqual((await w.traceEvents()).filter((r) => r.event === "cap_reset").map((r) => [r.by, r.count]), [["brief", 1]]);
  await record(a, fail("after detection"), w.project);
  assert.equal(hints().length, 1);
  await record(a, fail("paired after detection"), w.project);
  assert.equal(hints().length, 2);
});

test("a verdict queued before reset cannot publish or become the next comparison sample", async (t) => {
  const { w, hints } = setup(t);
  const a = await w.adapter("startup");
  await record(a, fail("prior"), w.project);
  const pending = await a.reviewLaunch("[pre-pr] pending completion", { cwd: w.project });
  assert.equal(pending.blocked, null);
  assert.ok(a.record(pending.id, fail("delayed old verdict")));
  a.endEvent(result(`run-${pending.id}`, w.project));
  await a.ownerPrompt();
  // The next tool launch waits for the pending recorder through the existing review machinery.
  await record(a, fail("new first"), w.project);
  assert.equal(hints().length, 0);
  await record(a, fail("new second"), w.project);
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /new first[\s\S]*new second/);
});

test("a throwing delivery still records the verdict and retains it as the latest sample", async (t) => {
  const { w, hints, sent } = setup(t);
  const a = await w.adapter("startup");
  let dropped = false;
  const push = sent.push.bind(sent);
  sent.push = (...messages) => {
    if (!dropped && messages.some(({ message }) => message.customType === "pi-foreman-review-comparison")) {
      dropped = true;
      throw new Error("synthetic delivery failure");
    }
    return push(...messages);
  };
  await record(a, fail("first"), w.project);
  await record(a, fail("undelivered"), w.project);
  assert.ok(dropped);
  await record(a, fail("next"), w.project);
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /undelivered[\s\S]*next/);
});

test("an in-flight code verdict cannot publish during shutdown or seed the replacement session", async (t) => {
  const { w, hints } = setup(t);
  const a = await w.adapter("startup");
  await record(a, fail("old seed"), w.project);
  const pending = await a.reviewLaunch("[pre-pr] ending before shutdown", { cwd: w.project });
  assert.equal(pending.blocked, null);
  assert.ok(a.record(pending.id, fail("late from old session")));
  a.endEvent(result(`run-${pending.id}`, w.project));
  await a.down("reload");
  const b = await w.adapter("reload");
  await record(b, fail("first in replacement"), w.project);
  assert.equal(hints().length, 0);
  await record(b, fail("second in replacement"), w.project);
  assert.equal(hints().length, 1);
  assert.match(hints()[0].message.content, /first in replacement[\s\S]*second in replacement/);
});
