import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { PLAN, world, type WorldOpts } from "./_r46world.ts";
import { patientSpawner } from "./_light-spawner.ts";

const A = ".workflow/scratch/plan-widget.md", B = ".workflow/scratch/plan-other.md";
const REQUIRED = /\[plan_claim_check_required\]/, MODEL = /\[claim_check_model\]/;
const STRONG = "fake/explorer-strong";
const STUCK = "STATUS: stuck\nNeed more time.";
type Adapter = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;

async function fixture(t: TestContext, variant?: "none" | "same" | "rank") {
  const sent: NonNullable<WorldOpts["sent"]> = [];
  const roles = {
    explorer: { model: variant === "none" ? "fake/explorer" : ["fake/explorer", variant === "same" ? "fake/explorer:high" : STRONG] },
    builder: { model: "fake/builder" }, reviewer: { model: "fake/reviewer" },
  };
  const ranks = [{ match: "lead", tier: 0 }, { match: "foreman", tier: 1 }, { match: "explorer-strong", tier: 1 }, { match: "*", tier: 2 }];
  const w = world(t, { spawner: patientSpawner(), sent, config: { providers: { fake: { roles, ...(variant === "rank" ? { ranks } : {}) } } } });
  fs.writeFileSync(path.join(w.project, B), PLAN.replace("Widget", "Other"));
  return { a: await w.adapter("startup"), sent };
}

const check = (a: Adapter, plans = A, model?: string) => a.agentLaunch("explorer", `Check ${plans}.`, { occasion: "claim-check", ...(model ? { model } : {}) });
const review = (a: Adapter, plans = A) => a.reviewLaunch(`[plan-review] Review ${plans}`, { claimCheck: false });
function end(a: Adapter, l: { id: string; blocked: string | null }, report: string, extra?: Record<string, unknown>, wrappedOnly = false) {
  assert.equal(l.blocked, null, String(l.blocked));
  return a.endEvent({ runId: `run-${l.id}`, agent: "explorer", success: true, state: "complete", summary: `explorer:\n${report}`, results: [{ agent: "explorer", success: true, ...(wrappedOnly ? {} : { output: report }) }], ...extra });
}

test("STATUS: stuck in the child's own third nonempty line blocks review and proposes strong without a model field", async (t) => {
  const { a } = await fixture(t);
  assert.match((await check(a, A, "strong")).blocked ?? "", MODEL);
  const report = `Heading\n\nDetails\n${STUCK}`;
  await end(a, await check(a), report, { summary: "explorer:\nDifferent summary" });
  const missing = (await review(a)).blocked ?? "";
  assert.match(missing, REQUIRED);
  assert.doesNotMatch(missing, /model: "strong"/);
  assert.match((await check(a, A, STRONG)).blocked ?? "", MODEL);
  const retry = await check(a, A);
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
  const retry = await check(a, B);
  assert.equal(retry.blocked, null);
  const task = String(a.inputOf(retry.id)?.task);
  assert.ok(task.includes(report));
  assert.doesNotMatch(task, /\nexplorer:\n/);
});

test("a two-plan stuck check records neither and hands off its report only once", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a, `${A} and ${B}`), `${STUCK}\nShared handoff.`);
  for (const p of [A, B]) assert.match((await review(a, p)).blocked ?? "", REQUIRED);
  const retry = await check(a, `${A} and ${B}`);
  assert.equal(retry.blocked, null);
  assert.equal(String(a.inputOf(retry.id)?.task).split("Shared handoff.").length - 1, 1);
});

test("one completed two-plan check records both plan versions", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a, `${A} and ${B}`), "Answered the questions for both plans.");
  for (const p of [A, B]) assert.equal((await review(a, p)).blocked, null, p);
});

test("any named plan's stuck record raises the floor; distinct reports are both attached", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a), `${STUCK}\nReport for alpha.`);
  const first = await check(a, `${A} and ${B}`);
  assert.equal(first.blocked, null);
  assert.equal(a.inputOf(first.id)?.model, STRONG);
  assert.match(String(a.inputOf(first.id)?.task), /Report for alpha\./);
  await end(a, await check(a, B), "RUNG_UP: context\nReport for beta.");
  const retry = await check(a, `${A} and ${B}`);
  assert.equal(retry.blocked, null);
  assert.match(String(a.inputOf(retry.id)?.task), /Report for alpha\.[\s\S]*Report for beta\.[\s\S]*Check .*plan-widget\.md/);
});

const retryTask = (a: Adapter, task: string) => a.agentLaunch("explorer", task, { occasion: "claim-check" });

test("strong retry accepts two stuck plans with readable task delimiters and ignores non-boundary names", async (t) => {
  const { a } = await fixture(t);
  // The handoff can itself mention unreadable plan forms: only the raw task is checked.
  await end(a, await check(a), `${STUCK}\n**plan-missing.md** was unrelated.`);
  await end(a, await check(a, B), `${STUCK}\nThe other plan has its own report.`);
  for (const task of [
    `Check ${A} and ${B}`, `Check \`${A}\` and \`${B}\``, `Check '${A}' and "${B}"`,
    `Check [widget](${A}) and [other](${B})`, `Check ${A}, ${B}.`, `Check ${A}. Then ${B}, please.`,
    `Check ${A} and ${B}, not docs/my-plan-notes.md or my_plan-notes.md or my-plan-notes.md`,
    `Check ${path.normalize(A)} and ${path.normalize(B)}`,
  ]) {
    const retry = await retryTask(a, task);
    assert.equal(retry.blocked, null, task);
    const childTask = String(a.inputOf(retry.id)?.task);
    assert.ok(childTask.includes("**plan-missing.md** was unrelated."), task);
    assert.ok(childTask.includes("The other plan has its own report."), task);
  }
});

test("claim-check handoffs and ordinary explorer handoffs stay separate on both rungs", async (t) => {
  const { a } = await fixture(t);
  const other = () => a.agentLaunch("explorer", "Ordinary exploration");
  await end(a, await check(a), `RUNG_UP: context\nClaim-check report.`);
  const first = await other();
  assert.equal(first.blocked, null);
  assert.equal(a.inputOf(first.id)?.model, "fake/explorer");
  assert.doesNotMatch(String(a.inputOf(first.id)?.task), /Claim-check report/);
  await end(a, first, `${STUCK}\nOrdinary report.`);
  const retry = await check(a, A);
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
  const later = await other();
  assert.equal(later.blocked, null);
  assert.equal(a.inputOf(later.id)?.model, "fake/explorer");
  assert.doesNotMatch(String(a.inputOf(later.id)?.task), /Ordinary report/);
});

test("a counted claim check cannot publish an ordinary handoff from the wrapped summary", async (t) => {
  const { a } = await fixture(t);
  await end(a, await check(a), "Completed.", { summary: `explorer:\n${STUCK}` });
  assert.equal((await review(a)).blocked, null);
  const ordinary = await a.agentLaunch("explorer", "Ordinary exploration");
  assert.equal(ordinary.blocked, null);
  assert.equal(a.inputOf(ordinary.id)?.model, "fake/explorer");
  assert.doesNotMatch(String(a.inputOf(ordinary.id)?.task), /STATUS: stuck/);
});

test("a strong claim-check retry does not take an ordinary top-rung handoff", async (t) => {
  const { a } = await fixture(t);
  await end(a, await a.agentLaunch("explorer", "Ordinary exploration", { model: STRONG }), "RUNG_UP: context\nOrdinary top-rung report.");
  await end(a, await check(a), STUCK);
  const retry = await check(a, A);
  assert.equal(retry.blocked, null);
  const task = String(a.inputOf(retry.id)?.task);
  assert.ok(task.includes(STUCK));
  assert.doesNotMatch(task, /Ordinary top-rung report/);
  await end(a, retry, "Completed the check.");
  const ordinary = await a.agentLaunch("explorer", "Continue the ordinary task");
  assert.equal(ordinary.blocked, null);
  assert.match(String(a.inputOf(ordinary.id)?.task), /Ordinary top-rung report/);
});

test("stuck on strong counts with a note", async (t) => {
  const { a, sent } = await fixture(t);
  await end(a, await check(a), STUCK);
  await end(a, await check(a, A), STUCK);
  assert.equal((await review(a)).blocked, null);
  assert.ok(sent.some(({ message }) => /claim check.*stuck.*counts.*strong/i.test(message.content)));
});

test("stuck on a one-entry list counts with a note", async (t) => {
  const { a, sent } = await fixture(t, "none");
  await end(a, await check(a), STUCK);
  assert.equal((await review(a)).blocked, null);
  assert.ok(sent.some(({ message }) => /claim check.*stuck.*counts.*strong/i.test(message.content)));
});

for (const variant of ["same", "rank"] as const) test(`stuck on a weak entry does not count (${variant})`, async (t) => {
  const { a, sent } = await fixture(t, variant);
  if (variant === "rank") a.ctx.model.id = "lead";
  const started = await check(a);
  if (variant === "rank") a.ctx.model.id = "foreman";
  await end(a, started, STUCK);
  assert.match((await review(a)).blocked ?? "", REQUIRED);
  assert.ok(!sent.some(({ message }) => /claim check.*stuck.*counts/i.test(message.content)));
  const retry = await check(a);
  assert.equal(retry.blocked, null);
  assert.equal(a.inputOf(retry.id)?.model, variant === "same" ? "fake/explorer:high" : STRONG);
});

test("a weak in-flight claim check stays weak after the owner list makes its entry strong", async (t) => {
  const roles = { explorer: { model: ["fake/explorer", STRONG] }, reviewer: { model: "fake/reviewer" } };
  const w = world(t, { config: { providers: { fake: { roles } } } });
  const a = await w.adapter("startup");
  const started = await check(a);
  assert.equal(started.blocked, null);
  assert.equal(a.inputOf(started.id)?.model, "fake/explorer");

  const refreshed = { ...roles, explorer: { model: ["fake/explorer"] } };
  const configPath = path.join(w.project, "..", "agent", "foreman.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  fs.writeFileSync(configPath, JSON.stringify({ ...config, providers: { fake: { roles: refreshed }, other: { roles: refreshed } } }));
  a.ctx.model.provider = "other"; // A provider switch refreshes the owner list without restarting the adapter.
  const ordinary = await a.agentLaunch("explorer", "Read a file.", { size: { files: ["example.ts"] } });
  assert.equal(ordinary.blocked, null, String(ordinary.blocked));
  assert.deepEqual((await w.traceEvents()).filter((e) => e.event === "launch_sizing").map((e) => [e.model, e.rung]), [["fake/explorer", "strong"]]);

  await end(a, started, STUCK);
  assert.match((await review(a)).blocked ?? "", REQUIRED);
  const retry = await check(a);
  assert.equal(retry.blocked, null, String(retry.blocked));
  assert.match(String(a.inputOf(retry.id)?.task), /Need more time\./);
});

for (const [outcome, extra] of Object.entries({ failed: { success: false, state: "failed" }, "timed out": { timedOut: true }, stopped: { stopped: true } })) test(`a ${outcome} claim check never enters either ordinary handoff store`, async (t) => {
  const { a } = await fixture(t);
  const ordinary = () => a.agentLaunch("explorer", "Ordinary exploration");
  await end(a, await check(a), "RUNG_UP: context\nFailed default check.", extra);
  const first = await ordinary();
  assert.equal(a.inputOf(first.id)?.model, "fake/explorer");
  assert.doesNotMatch(String(a.inputOf(first.id)?.task), /Failed default check/);
  const next = await check(a);
  assert.equal(a.inputOf(next.id)?.model, "fake/explorer", "failed check did not leave a retry record");
  await end(a, await check(a), STUCK);
  await end(a, await check(a, A), "RUNG_UP: context\nFailed strong check.", extra);
  const last = await ordinary();
  assert.equal(a.inputOf(last.id)?.model, "fake/explorer");
  assert.doesNotMatch(String(a.inputOf(last.id)?.task), /Failed strong check/);
  const retry = await check(a, A);
  assert.equal(retry.blocked, null);
  assert.doesNotMatch(String(a.inputOf(retry.id)?.task), /Failed (default|strong) check/);
});

for (const [outcome, extra] of Object.entries({ failed: { success: false, state: "failed" }, "timed out": { timedOut: true }, stopped: { stopped: true } })) test(`a ${outcome} strong check never counts`, async (t) => {
  const { a, sent } = await fixture(t);
  await end(a, await check(a), STUCK);
  await end(a, await check(a, A), STUCK, extra);
  assert.match((await review(a)).blocked ?? "", REQUIRED);
  assert.ok(!sent.some(({ message }) => /claim check.*stuck.*counts/i.test(message.content)));
});
