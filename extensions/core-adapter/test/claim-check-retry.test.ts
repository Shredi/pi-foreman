import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { unreadableClaimCheckToken } from "../claimcheck.ts";
import { planReviewFiles } from "../findings.ts";
import { planPathsOf } from "../planreview.ts";
import { PLAN, world, type WorldOpts } from "./_r46world.ts";
import { patientSpawner } from "./_light-spawner.ts";

const A = ".workflow/scratch/plan-widget.md", B = ".workflow/scratch/plan-other.md";
const REQUIRED = /\[plan_claim_check_required\]/, MODEL = /\[claim_check_model\]/;
const STRONG = "fake/explorer-strong";
const STUCK = "STATUS: stuck\nNeed more time.";
type Adapter = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;

async function fixture(t: TestContext, variant?: "none" | "same" | "rank", scratchDir?: string) {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const roles = {
    explorer: { model: "fake/explorer", ...(variant === "none" ? {} : { strong: { model: variant === "same" ? "fake/explorer:high" : STRONG } }) },
    builder: { model: "fake/builder" }, reviewer: { model: "fake/reviewer" },
  };
  const ranks = [{ match: "lead", tier: 0 }, { match: "foreman", tier: 1 }, { match: "explorer-strong", tier: 1 }, { match: "*", tier: 2 }];
  const w = world(t, { spawner: patientSpawner(), sent, ...(scratchDir ? { ceremony: { scratchDir } } : {}), config: { providers: { fake: { roles, ...(variant === "rank" ? { ranks } : {}) } } } });
  fs.writeFileSync(path.join(w.project, B), PLAN.replace("Widget", "Other"));
  if (scratchDir) {
    fs.mkdirSync(path.join(w.project, scratchDir));
    fs.writeFileSync(path.join(w.project, scratchDir, "plan-widget.md"), PLAN);
    fs.writeFileSync(path.join(w.project, scratchDir, "plan-other.md"), PLAN.replace("Widget", "Other"));
  }
  return { a: await w.adapter("startup"), sent };
}

const check = (a: Adapter, plans = A, model?: string) => a.agentLaunch("explorer", `Check ${plans}.`, { occasion: "claim-check", ...(model ? { model } : {}) });
const review = (a: Adapter, plans = A) => a.reviewLaunch(`[plan-review] Review ${plans}`, { claimCheck: false });
function end(a: Adapter, l: { id: string; blocked: string | null }, report: string, extra?: Record<string, unknown>, wrappedOnly = false) {
  assert.equal(l.blocked, null, String(l.blocked));
  return a.endEvent({ runId: `run-${l.id}`, agent: "explorer", success: true, state: "complete", summary: `explorer:\n${report}`, results: [{ agent: "explorer", success: true, ...(wrappedOnly ? {} : { output: report }) }], ...extra });
}

test("STATUS: stuck in the child's own third nonempty line blocks review and allows strong without reason", async (t) => {
  const { a } = await fixture(t);
  assert.match((await check(a, A, "strong")).blocked ?? "", MODEL);
  const report = `Heading\n\nDetails\n${STUCK}`;
  await end(a, await check(a), report, { summary: "explorer:\nDifferent summary" });
  const missing = (await review(a)).blocked ?? "";
  assert.match(missing, REQUIRED);
  assert.match(missing, /model: "strong"/);
  assert.match((await check(a, A, STRONG)).blocked ?? "", MODEL);
  const retry = await check(a, A, "strong");
  assert.equal(retry.blocked, null);
  assert.equal(a.inputOf(retry.id)?.model, STRONG);
  assert.ok(String(a.inputOf(retry.id)?.task).includes(report));
  assert.doesNotMatch(String(a.inputOf(retry.id)?.task), /Different summary/);
  await end(a, retry, "Completed the check.");
  assert.equal((await review(a)).blocked, null);
  assert.match((await check(a, A, "strong")).blocked ?? "", MODEL, "a counted check drops its retry record");
});

test("wrapped summary fallback recognizes a RUNG_UP on report line three but not four", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a), "Heading\nBody\nDetails\nRUNG_UP: context", undefined, true);
  assert.match((await check(a, A, "strong")).blocked ?? "", MODEL);
  assert.equal((await review(a)).blocked, null);
  const report = "Heading\nBody\nRUNG_UP: context\nPrevious results";
  await end(a, await check(a, B), report, undefined, true);
  assert.match((await review(a, B)).blocked ?? "", REQUIRED);
  const retry = await check(a, B, "strong");
  assert.equal(retry.blocked, null);
  const task = String(a.inputOf(retry.id)?.task);
  assert.ok(task.includes(report));
  assert.doesNotMatch(task, /\nexplorer:\n/);
});

test("a two-plan stuck check records neither and hands off its report only once", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a, `${A} and ${B}`), `${STUCK}\nShared handoff.`);
  for (const p of [A, B]) assert.match((await review(a, p)).blocked ?? "", REQUIRED);
  const retry = await check(a, `${A} and ${B}`, "strong");
  assert.equal(retry.blocked, null);
  assert.equal(String(a.inputOf(retry.id)?.task).split("Shared handoff.").length - 1, 1);
});

test("one completed two-plan check records both plan versions", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a, `${A} and ${B}`), "Answered the questions for both plans.");
  for (const p of [A, B]) assert.equal((await review(a, p)).blocked, null, p);
});

test("each named plan needs a stuck record; the strong retry gets both distinct reports", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a), `${STUCK}\nReport for alpha.`);
  assert.match((await check(a, `${A} and ${B}`, "strong")).blocked ?? "", MODEL);
  assert.match((await check(a, `${A} and .workflow/scratch/plan-missing.md`, "strong")).blocked ?? "", MODEL);
  await end(a, await check(a, B), "RUNG_UP: context\nReport for beta.");
  const retry = await check(a, `${A} and ${B}`, "strong");
  assert.equal(retry.blocked, null);
  assert.match(String(a.inputOf(retry.id)?.task), /Report for alpha\.[\s\S]*Report for beta\.[\s\S]*Check .*plan-widget\.md/);
});

test("a strong claim-check retry is refused when a second, bold plan has no stuck record", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a, "plan-widget.md"), STUCK);
  assert.match((await check(a, "plan-widget.md and plan-other.md", "strong")).blocked ?? "", MODEL);
  assert.match((await check(a, "plan-widget.md and **plan-other.md**", "strong")).blocked ?? "", MODEL);
});

const retryTask = (a: Adapter, task: string) => a.agentLaunch("explorer", task, { occasion: "claim-check", model: "strong" });

const JOINED_PATH_TASK = "Check plan-widget.md and plan-other.md,docs/my-plan-notes.md.";
test("strong retry refuses a second plan in formatted, prefixed, joined or punctuated forms", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a, "plan-widget.md"), STUCK);
  const tasks = [
    ...[
      "**plan-other.md**", "*plan-other.md*", "_plan-other.md_", "***plan-other.md***", "~~plan-other.md~~",
      "plan:plan-other.md", "-plan-other.md", "1.plan-other.md", "docs/my-plan-notes.md,plan-other.md",
      "`plan-other.md`", "`**plan-other.md**`", "plan-other.md**", "plan-other.md,", "plan-other.md.",
      "plan-other.md;", "plan-other.md:", "dir/**plan-other.md**",
    ].map((token) => `Check plan-widget.md and ${token}`),
    ...[",", ".", "_", "-"].map((mark) => `Check plan-widget.md${mark}plan-other.md`),
    JOINED_PATH_TASK, `${JOINED_PATH_TASK} (context only)`,
  ];
  for (const task of tasks) await t.test(task, async () => {
    assert.match((await retryTask(a, task)).blocked ?? "", MODEL);
  });
});

for (const scratchDir of ["_drafts", "__drafts"]) test(`strong retry refuses an unchecked plan under ${scratchDir}, with trailing marks or plain`, async (t) => {
  const { a } = await fixture(t, undefined, scratchDir);
  await end(a, await check(a, "plan-widget.md"), STUCK);
  for (const mark of ["_", "__", ""]) {
    const task = `Check plan-widget.md and ${scratchDir}/plan-other.md${mark}`;
    assert.match((await retryTask(a, task)).blocked ?? "", MODEL, task);
  }
});

test("strong retry accepts two stuck plans with readable task delimiters and ignores non-boundary names", async (t) => {
  const { a } = await fixture(t);
  // The handoff can itself mention unreadable plan forms: only the raw task is checked.
  await end(a, await check(a), `${STUCK}\n**plan-missing.md** was unrelated.`);
  await end(a, await check(a, B), STUCK);
  for (const task of [
    `Check ${A} and ${B}`, `Check \`${A}\` and \`${B}\``, `Check '${A}' and "${B}"`,
    `Check [widget](${A}) and [other](${B})`, `Check ${A}, ${B}.`, `Check ${A}. Then ${B}, please.`,
    `Check ${A} and ${B}, not docs/my-plan-notes.md or my_plan-notes.md or my-plan-notes.md`,
    `Check ${path.normalize(A)} and ${path.normalize(B)}`,
  ]) {
    assert.equal((await retryTask(a, task)).blocked, null, task);
  }
});

test("an unreadable token gets a bounded plain-path example that passes when followed", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a), STUCK);
  await end(a, await check(a, B), STUCK);
  const plain = `Check ${A} and ${B}`;
  const token = "**plan-other.md**";
  const refusal = (await retryTask(a, `Check ${A} and ${token}`)).blocked ?? "";
  assert.match(refusal, MODEL);
  assert.ok(refusal.includes(JSON.stringify(token)), refusal);
  assert.ok(refusal.includes("Check .workflow/scratch/plan-a.md and .workflow/scratch/plan-b.md"), refusal);
  assert.match(refusal, /plain path.*separated by spaces.*no Markdown marks, prefix or comma/);
  assert.equal((await retryTask(a, plain)).blocked, null);
  const long = (await retryTask(a, `Check ${A} and \x1b${"*".repeat(500)}plan-other.md`)).blocked ?? "";
  assert.match(long, MODEL);
  assert.doesNotMatch(long, /\x1b|\\u001b|\*{160}/);
});

const pathsOf = (task: string) => planPathsOf(planReviewFiles(task, null), "scratch");

test("punctuation cannot hide a plan name at a boundary from a strong retry", () => {
  const ascii = Array.from({ length: 94 }, (_, i) => String.fromCharCode(i + 33)).filter((c) => !/[a-z\d]/i.test(c));
  const marks = [...ascii, "–", "—", "…", "“", "”", "„", "‚", "’"];
  const a = "plan-a.md", b = "plan-b.html";
  const both = [a, b].map((p) => path.join("scratch", p));
  for (const mark of marks) {
    for (const task of [`${mark}${a} ${b}`, `${a}${mark} ${b}`, `${a} ${mark}${b}`, `${a} ${b}${mark}`, `${a}${mark}${b}`]) {
      const refused = unreadableClaimCheckToken(task, pathsOf);
      if (task === `${a}${mark}${b}` && (mark === "_" || mark === "-")) {
        assert.equal(refused, null, task);
        assert.deepEqual(pathsOf(task), [path.join("scratch", task)], task);
      } else if (refused === null) {
        assert.deepEqual(pathsOf(task).map((p) => p.split(/[\\/]/).pop()), [a, b], task);
      }
    }
  }
  for (const p of [String.raw`C:\drafts\plan-b.html`, String.raw`_drafts\plan-b.html`, "_drafts/plan-b.html"]) {
    assert.equal(unreadableClaimCheckToken(`${a} ${p}`, pathsOf), null, p);
    assert.deepEqual(pathsOf(`${a} ${p}`), [both[0], p]);
  }
  for (const p of ["界__plan-b.html", "١--plan-b.html", "𐐀_plan-b.html"]) {
    assert.equal(unreadableClaimCheckToken(`${a} ${p}`, pathsOf), null, p);
    assert.deepEqual(pathsOf(`${a} ${p}`), [both[0]]);
  }
});

test("strict token check stays fast on long name-like and unmatched runs", (t) => {
  const cases = [
    ["letter then 16384 underscores", `x${"_".repeat(16_384)}plan-other.md`],
    ["3000 underscores then slash and name", `${"_".repeat(3_000)}/plan-other.md`],
    ["unmatched token", "x".repeat(16_384)],
    ["unmatched plan stems", "plan-a.".repeat(12_000)],
    ["name with unmatched plan stems after it", `plan-other.md!${"plan-a.".repeat(12_000)}`],
  ];
  for (const [label, task] of cases) {
    const start = performance.now();
    for (let i = 0; i < 12; i++) assert.equal(unreadableClaimCheckToken(task, pathsOf), null, label);
    const elapsed = performance.now() - start;
    t.diagnostic(`${label}: ${elapsed.toFixed(2)} ms for 12 scans`);
    assert.ok(elapsed < 1_000, `${label}: ${elapsed.toFixed(2)} ms for 12 scans`);
  }
});

test("claim-check handoffs and ordinary explorer handoffs stay separate on both rungs", async (t) => {
  const { a } = await fixture(t);
  const other = () => a.agentLaunch("explorer", "Ordinary exploration", { model: "strong" });
  await end(a, await check(a), `RUNG_UP: context\nClaim-check report.`);
  assert.match((await other()).blocked ?? "", /strong_no_reason/);
  await end(a, await a.agentLaunch("explorer", "Ordinary exploration"), `${STUCK}\nOrdinary report.`);
  const retry = await check(a, A, "strong");
  assert.equal(retry.blocked, null);
  const task = String(a.inputOf(retry.id)?.task);
  assert.match(task, /Claim-check report\./);
  assert.doesNotMatch(task, /Ordinary report\./);
  await end(a, retry, "RUNG_UP: context\nStrong claim-check report.");
  const ordinary = await other();
  assert.equal(ordinary.blocked, null);
  const ordinaryTask = String(a.inputOf(ordinary.id)?.task);
  assert.match(ordinaryTask, /Ordinary report\./);
  assert.doesNotMatch(ordinaryTask, /[Cc]laim-check report\./);
  assert.match((await other()).blocked ?? "", /strong_no_reason/);
});

test("a counted claim check cannot publish an ordinary handoff from the wrapped summary", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a), "Completed.", { summary: `explorer:\n${STUCK}` });
  assert.equal((await review(a)).blocked, null);
  const ordinary = await a.agentLaunch("explorer", "Ordinary exploration", { model: "strong" });
  assert.match(ordinary.blocked ?? "", /strong_no_reason/);
});

test("a strong claim-check retry does not take an ordinary top-rung handoff", async (t) => {
  const { a } = await fixture(t);
  await end(a, await a.agentLaunch("explorer", "Ordinary exploration", { model: "strong", reason: "Requires stronger reasoning" }), "RUNG_UP: context\nOrdinary top-rung report.");
  await end(a, await check(a), STUCK);
  const retry = await check(a, A, "strong");
  assert.equal(retry.blocked, null);
  const task = String(a.inputOf(retry.id)?.task);
  assert.ok(task.includes(STUCK));
  assert.doesNotMatch(task, /Ordinary top-rung report/);
  await end(a, retry, "Completed the check.");
  const ordinary = await a.agentLaunch("explorer", "Continue the ordinary task", { model: "strong" });
  assert.equal(ordinary.blocked, null);
  assert.match(String(a.inputOf(ordinary.id)?.task), /Ordinary top-rung report/);
});

test("stuck on strong counts with a note", async (t) => {
  const { a, sent } = await fixture(t);
  await end(a, await check(a), STUCK);
  await end(a, await check(a, A, "strong"), STUCK);
  assert.equal((await review(a)).blocked, null);
  assert.ok(sent.some(({ message }) => /claim check.*stuck.*counts.*strong/i.test(message.content)));
});

for (const variant of ["none", "same", "rank"] as const) test(`stuck counts with a note when the strong rung is unavailable (${variant})`, async (t) => {
  const { a, sent } = await fixture(t, variant);
  const started = await check(a);
  if (variant === "rank") a.ctx.model.id = "lead"; // the strong rung becomes usable only after the launch
  await end(a, started, STUCK);
  assert.equal((await review(a)).blocked, null);
  assert.ok(sent.some(({ message }) => /claim check.*stuck.*counts.*no strong/i.test(message.content)));
  assert.match((await check(a, A, "strong")).blocked ?? "", MODEL);
});

test("a later rank restriction does not make an earlier default-rung stuck check count", async (t) => {
  const { a, sent } = await fixture(t, "rank");
  a.ctx.model.id = "lead";
  const started = await check(a);
  a.ctx.model.id = "foreman";
  await end(a, started, STUCK);
  assert.match((await review(a)).blocked ?? "", REQUIRED);
  assert.match((await check(a, A, "strong")).blocked ?? "", /rank_policy/);
  assert.ok(!sent.some(({ message }) => /claim check.*stuck.*counts/i.test(message.content)));
  a.ctx.model.id = "lead";
  assert.equal((await check(a, A, "strong")).blocked, null, "rank refusal did not consume the handoff");
});

for (const [outcome, extra] of Object.entries({ failed: { success: false, state: "failed" }, "timed out": { timedOut: true }, stopped: { stopped: true } })) test(`a ${outcome} claim check never enters either ordinary handoff store`, async (t) => {
  const { a } = await fixture(t);
  const ordinary = () => a.agentLaunch("explorer", "Ordinary exploration", { model: "strong" });
  await end(a, await check(a), "RUNG_UP: context\nFailed default check.", extra);
  assert.match((await ordinary()).blocked ?? "", /strong_no_reason/, "no eligible bottom-rung handoff");
  assert.match((await check(a, A, "strong")).blocked ?? "", MODEL, "failed check did not leave a retry record");
  await end(a, await check(a), STUCK);
  await end(a, await check(a, A, "strong"), "RUNG_UP: context\nFailed strong check.", extra);
  assert.match((await ordinary()).blocked ?? "", /strong_no_reason/, "no top-rung handoff");
  const retry = await check(a, A, "strong");
  assert.equal(retry.blocked, null);
  assert.doesNotMatch(String(a.inputOf(retry.id)?.task), /Failed (default|strong) check/);
});

for (const [outcome, extra] of Object.entries({ failed: { success: false, state: "failed" }, "timed out": { timedOut: true }, stopped: { stopped: true } })) test(`a ${outcome} strong check never counts`, async (t) => {
  const { a, sent } = await fixture(t);
  await end(a, await check(a), STUCK);
  await end(a, await check(a, A, "strong"), STUCK, extra);
  assert.match((await review(a)).blocked ?? "", REQUIRED);
  assert.ok(!sent.some(({ message }) => /claim check.*stuck.*counts/i.test(message.content)));
});
