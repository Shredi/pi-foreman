// Plan claim check (claimcheck.ts): a `[plan-review]` launch is refused until an explorer launched with `occasion: "claim-check"` completed on the current plan
// version. The harness reads neither the plan nor the report: a launch field and a run end decide. Every case runs the real adapter over the r46 world.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { world, tick, PLAN } from "./_r46world.ts";
import type { World } from "./_r46world.ts";
import { CLAIM_CHECKS_MAX, CLAIM_CHECK_ENTRY, ClaimChecks, claimCheckCompleted, claimCheckInstructions, latestClaimChecks, takeClaimCheck } from "../claimcheck.ts";
import { claimsHintLine, planReviewLostNotice, planReviewRefusalText } from "../planreview.ts";
import { launchRefusalText, parentPhaseCheckpointText } from "../checkpoint.ts";
import { extendedParameters } from "../launchschema.ts";
import { takeLaunchFlags } from "../sizing.ts";
import { createSubagentParamsSchema } from "../../../node_modules/pi-subagents/src/extension/schemas.js";

type Adapter = Awaited<ReturnType<World["adapter"]>>;
const REL = ".workflow/scratch/plan-widget.md";
const REVIEW = `[plan-review] review ${REL}`;
const CHECK = `Check the code claims of ${REL}.`;
const REQUIRED = /\[plan_claim_check_required\]/;
const PAGE = "<html><body><h1>Widget</h1><section><h2>For the owner</h2><p><strong>Goal:</strong> ship the widget.</p><ol><li>Ship it.</li></ol></section><h2>Where this belongs</h2><p>The harness.</p><h2>Work</h2><p>x</p></body></html>";
const hash = (n: number): string => n.toString(16).padStart(64, "0");

/** The review launch without the helper's own claim check. */
const bare = (a: Adapter, task = REVIEW) => a.reviewLaunch(task, { claimCheck: false });
const END = (id: string, extra: Record<string, unknown> = {}) => ({ runId: `run-${id}`, agent: "explorer", success: true, status: "completed", results: [{ agent: "explorer", status: "completed", success: true, output: "ok" }], ...extra });
/** A claim-check explorer launch that started; `done()` ends it with `data` (default: completed). */
async function check(a: Adapter, task = CHECK, extra: Record<string, unknown> = {}) {
  const l = await a.agentLaunch("explorer", task, { occasion: "claim-check", ...extra });
  return { ...l, end: (data: Record<string, unknown> = {}) => a.endEvent(END(l.id, data)) };
}
const appendRuling = (w: World): void => fs.appendFileSync(w.planFile, "\n## Ruling\nGo on.\n");

test("1: a plan review without a claim check is refused with the launch to make; traced, no role launch", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const r = await bare(a);
  assert.match(r.blocked ?? "", REQUIRED);
  assert.match(r.blocked ?? "", /agent: "explorer"/);
  assert.match(r.blocked ?? "", /occasion: "claim-check"/);
  assert.ok((r.blocked ?? "").includes(fs.realpathSync.native(w.planFile)), "names the plan path");
  assert.match(r.blocked ?? "", /without a model field/);
  const trace = await w.traceEvents();
  assert.ok(trace.some((e) => e.event === "launch_refused" && e.reason === "plan_claim_check_required"));
  assert.ok(!trace.some((e) => e.event === "role_launch" && e.role === "reviewer"));
});

test("2: a completed claim check lets the plan review launch", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  assert.equal(await a.claimCheck(REVIEW), undefined);
  assert.equal((await bare(a)).blocked, null);
});

test("3: a failed, timed-out or stopped claim-check run does not count", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  for (const data of [{ success: false, status: "failed", results: [{ agent: "explorer", status: "failed", success: false }] }, { timedOut: true }, { results: [{ agent: "explorer", status: "completed", success: true, timedOut: true }] }, { stopped: true, success: false }, { error: "boom" }]) {
    const c = await check(a);
    assert.equal(c.blocked, null);
    await c.end(data);
    assert.match((await bare(a)).blocked ?? "", REQUIRED, JSON.stringify(data));
  }
  assert.equal(claimCheckCompleted(END("x")), true);
  assert.equal(claimCheckCompleted(END("x", { timedOut: true })), false);
});

test("4: a body edit needs a new check; an appended ruling does not; an html page needs one per byte change", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  assert.equal(await a.claimCheck(REVIEW), undefined);
  fs.writeFileSync(w.planFile, PLAN.replace("Ship it.", "Ship it twice."));
  assert.match((await bare(a)).blocked ?? "", REQUIRED, "body edit");
  assert.equal(await a.claimCheck(REVIEW), undefined);
  appendRuling(w);
  assert.equal((await bare(a)).blocked, null, "ruling below the body keeps the version");
  // html: any byte of the page is a new version
  const w2 = world(t);
  const scratch = path.dirname(w2.planFile);
  const b = await w2.adapter("startup");
  fs.rmSync(w2.planFile);
  fs.writeFileSync(path.join(scratch, "plan-widget.html"), PAGE);
  const html = "[plan-review] review .workflow/scratch/plan-widget.html";
  assert.equal(await b.claimCheck(html), undefined);
  assert.equal((await bare(b, html)).blocked, null);
  fs.writeFileSync(path.join(scratch, "plan-widget.html"), `${PAGE}\n`);
  assert.match((await bare(b, html)).blocked ?? "", REQUIRED, "html byte change");
});

test("5: check and review in one batch: the review is refused; a plan edit after the check launch is the checked version; a new plan is refused for the check", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  // one assistant message with the check and the review: the check has not finished
  const calls = [
    { type: "toolCall", id: "b1", name: "subagent", arguments: { agent: "explorer", occasion: "claim-check", task: CHECK } },
    { type: "toolCall", id: "b2", name: "subagent", arguments: { agent: "reviewer", task: REVIEW } },
  ];
  await a.fire("message_end", { message: { role: "assistant", content: calls } });
  assert.equal(await a.fire("tool_call", { toolName: "subagent", toolCallId: "b1", input: calls[0].arguments }), undefined);
  await a.fire("tool_result", { toolName: "subagent", toolCallId: "b1", input: calls[0].arguments, details: { runId: "run-b1" }, content: [{ type: "text", text: "started" }], isError: false });
  const second = (await a.fire("tool_call", { toolName: "subagent", toolCallId: "b2", input: calls[1].arguments })) as { reason?: string };
  assert.match(second.reason ?? "", REQUIRED);
  await a.endEvent(END("b1"));
  assert.equal((await bare(a)).blocked, null, "after the check ended, the review of the same version starts");

  // a plan edit in the batch of the check launch, after it: the explorer reads the edited bytes
  const edited = PLAN.replace("Ship it.", "Ship it in one batch.");
  const input = { agent: "explorer", occasion: "claim-check", task: CHECK };
  const write = { path: REL, content: edited };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "subagent", arguments: input }, { type: "toolCall", id: "e2", name: "write", arguments: write }] } });
  assert.equal(await a.fire("tool_call", { toolName: "subagent", toolCallId: "e1", input }), undefined);
  await a.fire("tool_result", { toolName: "subagent", toolCallId: "e1", input, details: { runId: "run-e1" }, content: [{ type: "text", text: "started" }], isError: false });
  await a.fire("tool_call", { toolName: "write", toolCallId: "e2", input: write });
  fs.writeFileSync(w.planFile, edited);
  await a.fire("tool_result", { toolName: "write", toolCallId: "e2", input: write, details: {}, content: [{ type: "text", text: "ok" }], isError: false });
  await a.endEvent(END("e1"));
  assert.equal((await bare(a)).blocked, null, "the review of the edited version is allowed");

  // a plan written for the first time in the batch of the launch does not exist at launch
  const fresh = await a.agentLaunch("explorer", "Check the code claims of .workflow/scratch/plan-fresh.md.", { occasion: "claim-check" });
  assert.match(fresh.blocked ?? "", /\[claim_check_no_plan\]/);
  assert.match(fresh.blocked ?? "", /later step/);
});

test("6: claim-check launch refusals, the prepended instructions, and no research climb", async (t) => {
  const roles = { explorer: { model: "fake/explorer", strong: { model: "fake/explorer-strong" } }, builder: { model: "fake/builder" }, reviewer: { model: "fake/reviewer" } };
  const w = world(t, { config: { providers: { fake: { review: { model: "fake/review" }, roles } } } });
  const a = await w.adapter("startup");
  for (const agent of ["reviewer", "builder"]) assert.match((await a.agentLaunch(agent, CHECK, { occasion: "claim-check" })).blocked ?? "", /\[claim_check_role\]/, agent);
  const group = (key: "tasks" | "chain") => a.checkCall("subagent", { [key]: [{ agent: "explorer", occasion: "claim-check", task: CHECK }] });
  for (const key of ["tasks", "chain"] as const) assert.match((await group(key))?.reason ?? "", /\[claim_check_single\]/, key);
  assert.match((await a.agentLaunch("explorer", CHECK, { occasion: "claim-check", model: "fake/explorer-strong" })).blocked ?? "", /\[claim_check_model\]/);
  assert.match((await a.agentLaunch("explorer", "Check the code claims of the plan.", { occasion: "claim-check" })).blocked ?? "", /\[claim_check_no_plan\]/);
  const trace = await w.traceEvents();
  for (const reason of ["claim_check_role", "claim_check_single", "claim_check_model", "claim_check_no_plan"]) assert.ok(trace.some((e) => e.event === "launch_refused" && e.reason === reason), reason);
  // the instructions head the explorer's task; the field is gone
  const ok = await a.agentLaunch("explorer", CHECK, { occasion: "claim-check" });
  assert.equal(ok.blocked, null);
  const sent = a.inputOf(ok.id)!;
  assert.match(String(sent.task), /^Read .*plan-widget\.md\. A claim check ends when you cover its scope\./);
  assert.ok(String(sent.task).includes(`\n\n${CHECK}`), String(sent.task));
  assert.equal(sent.occasion, undefined);
  // [research] raises a plain explorer to its strong rung (precondition), not a claim check
  const plain = await a.agentLaunch("explorer", "[research] look at the code");
  assert.equal(plain.blocked, null);
  assert.equal(a.inputOf(plain.id)!.model, "fake/explorer-strong", "precondition: the research floor raises a plain explorer");
  const marked = await a.agentLaunch("explorer", `[research] ${CHECK}`, { occasion: "claim-check" });
  assert.equal(marked.blocked, null, String(marked.blocked));
  assert.notEqual(a.inputOf(marked.id)!.model, "fake/explorer-strong");
});

test("7: the gate follows the tier and the session kind, not the planReview setting", async (t) => {
  // standard, planReview off by default: a voluntary plan review is gated
  const std = world(t, { ceremony: { default: "standard" } });
  assert.match((await bare(await std.adapter("startup"))).blocked ?? "", REQUIRED, "standard");
  // trivial: no gate
  const triv = world(t, { ceremony: { default: "trivial" } });
  assert.doesNotMatch((await bare(await triv.adapter("startup"))).blocked ?? "", REQUIRED, "trivial");
  // a session a parent opened (plan-first): gate on
  const parented = world(t, { handoff: true, parent: true });
  assert.match((await bare(await parented.adapter("startup"))).blocked ?? "", REQUIRED, "parent-opened");
  // a remote session: gate on
  const remote = world(t);
  process.env.PI_FOREMAN_REMOTE_PARENT = "1";
  t.after(() => { delete process.env.PI_FOREMAN_REMOTE_PARENT; });
  assert.match((await bare(await remote.adapter("startup"))).blocked ?? "", REQUIRED, "remote");
  delete process.env.PI_FOREMAN_REMOTE_PARENT;
  // a subagent child run: no gate
  const child = world(t);
  process.env.PI_SUBAGENT_CHILD = "1";
  t.after(() => { delete process.env.PI_SUBAGENT_CHILD; });
  const c = await child.adapter("startup");
  assert.doesNotMatch((await bare(c)).blocked ?? "", REQUIRED, "child");
  delete process.env.PI_SUBAGENT_CHILD;
});

test("8: completed checks are restored (reload, resume); hostile values and notes in flight are not; 32 newest kept", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  assert.equal(await a.claimCheck(REVIEW), undefined);
  assert.ok(w.entries.some((e) => e.customType === CLAIM_CHECK_ENTRY), "a check is persisted when recorded");
  for (const reason of ["reload", "resume"]) {
    if (reason === "reload") await a.down();
    const b = await w.adapter(reason);
    assert.equal((await bare(b)).blocked, null, reason);
    await b.down();
  }
  // a note in flight at the reload: its run end records nothing
  const w2 = world(t);
  const c = await w2.adapter("startup");
  const flying = await check(c);
  await c.down();
  const d = await w2.adapter("reload");
  await d.endEvent(END(flying.id));
  assert.match((await bare(d)).blocked ?? "", REQUIRED, "in flight at the reload");
  // hostile stored values are dropped, never trusted
  const w3 = world(t);
  const real = fs.realpathSync.native(w3.planFile);
  w3.entries.push({ type: "custom", customType: CLAIM_CHECK_ENTRY, data: { v: 1, checks: [{ path: real, hash: "not-a-hash" }, { path: 5, hash: hash(1) }, null, { path: real }] } });
  assert.match((await bare(await w3.adapter("startup"))).blocked ?? "", REQUIRED, "hostile entry");
  // unit: entry parse and the 32 cap
  const rows = Array.from({ length: 40 }, (_, i) => ({ path: `/p/${i}`, hash: hash(i) }));
  const kept = latestClaimChecks([{ type: "custom", customType: CLAIM_CHECK_ENTRY, data: { v: 1, checks: rows } }]);
  assert.equal(kept.length, CLAIM_CHECKS_MAX);
  assert.equal(kept[0].path, "/p/8");
  assert.deepEqual(latestClaimChecks([{ type: "custom", customType: CLAIM_CHECK_ENTRY, data: { v: 2, checks: rows } }]), []);
  const cc = new ClaimChecks();
  for (let i = 0; i < 40; i++) {
    cc.noteLaunch(`k${i}`, [{ path: `/p/${i}`, hash: hash(i) }], 1);
    cc.bindRun(`k${i}`, `r${i}`);
    cc.onRunEnd(`r${i}`, true);
  }
  assert.equal(cc.all().length, CLAIM_CHECKS_MAX);
  assert.equal(cc.isChecked("/p/39", hash(39)), true);
  assert.equal(cc.isChecked("/p/0", hash(0)), false, "the oldest were dropped");
});

test("9: a resumed claim-check run records nothing", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const c = await check(a);
  await c.end({ success: false, status: "failed", results: [{ agent: "explorer", status: "failed", success: false }] });
  // the same run id ends again, completed, as a resumed run does: no note is left for it
  await a.endEvent(END(c.id));
  assert.match((await bare(a)).blocked ?? "", REQUIRED);
});

test("10: two plans in one review: each needs its own check", async (t) => {
  const w = world(t);
  const other = path.join(path.dirname(w.planFile), "plan-other.md");
  fs.writeFileSync(other, PLAN.replace("Widget", "Other"));
  const a = await w.adapter("startup");
  const both = `[plan-review] review ${REL} and .workflow/scratch/plan-other.md`;
  assert.equal(await a.claimCheck(`check ${REL}`), undefined);
  const r = await bare(a, both);
  assert.match(r.blocked ?? "", REQUIRED);
  assert.match(r.blocked ?? "", /plan-other\.md/);
  assert.equal(await a.claimCheck(both), undefined);
  assert.equal((await bare(a, both)).blocked, null);
});

test("11: the other harness texts name the claim check; the advice line has the new wording", () => {
  const claim = /claim check/;
  assert.match(planReviewRefusalText("plan_review_required", "plan-x.md", "heavy", false), claim);
  assert.match(planReviewRefusalText("plan_revision_required", "plan-x.md", "heavy", false), claim);
  assert.match(parentPhaseCheckpointText(true), claim);
  assert.match(launchRefusalText("plan_phase", null, ".workflow/scratch", true), claim);
  assert.match(planReviewLostNotice([], [], 0) ?? "", /a body edit since needs a new claim check first/);
  const hint = claimsHintLine("plan-x.md");
  assert.match(hint, /refused until an explorer with occasion: claim-check completed on this plan version/);
  assert.match(hint, /subagent\(\{agent: "explorer", occasion: "claim-check", task: "Check the code claims of plan-x\.md\."\}\)/);
});

test("12: takeClaimCheck finds and strips the field; takeLaunchFlags still refuses another unknown occasion; the schema names the value", () => {
  const single: Record<string, unknown> = { agent: "explorer", occasion: "claim-check", task: "t" };
  const got = takeClaimCheck(single);
  assert.deepEqual(got.entries, [single]);
  assert.equal(got.group, false);
  assert.equal(single.occasion, undefined);
  const quoted: Record<string, unknown> = { agent: "explorer", occasion: '"claim-check"', task: "t" };
  assert.equal(takeClaimCheck(quoted).entries.length, 1, "JSON-quoted text is read like takeLaunchFlags reads it");
  assert.equal(takeLaunchFlags(quoted).occasionError, undefined);
  const e1: Record<string, unknown> = { agent: "explorer", occasion: "claim-check", task: "t" };
  const e2: Record<string, unknown> = { agent: "reviewer", occasion: "pre-pr", task: "t" };
  for (const key of ["tasks", "chain"]) {
    const call: Record<string, unknown> = { [key]: [structuredClone(e1), structuredClone(e2)] };
    const r = takeClaimCheck(call);
    assert.equal(r.group, true, key);
    assert.equal(r.entries.length, 1, key);
    assert.equal((call[key] as Record<string, unknown>[])[1].occasion, "pre-pr", "another occasion is left");
  }
  const top: Record<string, unknown> = { tasks: [{ agent: "explorer", task: "t" }], occasion: "claim-check" };
  assert.equal(takeClaimCheck(top).entries[0], top);
  assert.equal(top.occasion, undefined);
  assert.match(takeLaunchFlags({ agent: "reviewer", occasion: "claim-chek", task: "t" }).occasionError ?? "", /review_occasion_unknown/);
  assert.match(takeLaunchFlags({ agent: "explorer", occasion: "claim-check", task: "t" }).occasionError ?? "", /review_occasion_unknown/, "unstripped, the value is no review kind");
  const text = String(((extendedParameters(createSubagentParamsSchema() as never, { sizing: true, mcp: true }) as { properties: Record<string, { description: string }> }).properties.occasion).description);
  assert.match(text, /Explorer launches: `claim-check`/);
});

test("13: a plan review that names no readable plan passes this gate", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  assert.equal((await bare(a, "[plan-review] review the plan in the ledger")).blocked, null);
  await tick(1);
});

test("14: claim-check instructions define scope, completion and when to report stuck", () => {
  const text = claimCheckInstructions(".workflow/scratch/plan-widget.md");
  assert.match(text, /A claim check ends when you cover its scope\./);
  assert.match(text, /If the task names questions, those are the whole scope apart from \(e\)\. Answer each named question for every plan the task names/);
  assert.match(text, /"not decidable from the code" with the reason is an answer; skipping a question is not/);
  assert.match(text, /If the task names no questions, do the general inventory\. Start with the claims the plan's parts depend on/);
  assert.match(text, /^- In the general inventory and in \(e\), list claims, names, premises, failure cases or leftovers you did not reach under `unread`\. A report with that list is complete/m);
  assert.match(text, /Check four areas:/);
  assert.match(text, /Start with `STATUS: stuck` only if you could not read the plan or the code, or left a named question of any plan unanswered/);
  assert.match(text, /\(a\) Summary against parts:[^]*Summary section says something its later parts, or the ledger, do not say or say otherwise/);
  assert.match(text, /the ledger is the LEDGER-\*\.md file the task names, else the only LEDGER-\*\.md in the plan's \.workflow folder/);
  assert.match(text, /\(b\) Changed names:[^]*callers, consumers and pinning tests found by a search \(file:line\), marking each one the plan does not name/);
  assert.match(text, /\(c\) Platform premises:[^]*Windows, macOS, Linux, paths, shells, file locks, processes or file-system behaviour[^]*quote it/);
  assert.match(text, /\(d\) Failure cases:[^]*resume, reload, feature off, child session, remote session, timeout and two at once, where that case can occur\? List each gap in one line\./);
  assert.match(text, /^- \(e\) Leftovers: when the task carries earlier findings, quote for each one every passage in the Summary, parts, tests and ledger that still says the old thing\./m);
  assert.match(text, /one search per changed name, no test runs/);
});

test("the claim check inspects the session checkout, not other checkouts or the installed package", () => {
  assert.match(claimCheckInstructions(".workflow/scratch/plan-widget.md"),
    /Check the claims in this session's checkout \(the current working directory\), not in other checkouts or the installed package\./);
});

const EARLIER = "[pi-foreman earlier findings]";
const OTHER_REL = ".workflow/scratch/plan-other.md";

/** A plan review of `rel` that ends FAIL (one defect with `text`) or PASS. */
async function reviewed(a: Adapter, verdict: "pass" | "fail", text = "the goal is vague", rel = REL): Promise<void> {
  const r = await a.reviewLaunch(`[plan-review] review ${rel}`);
  assert.equal(r.blocked, null, String(r.blocked));
  await a.endRunRecord(r.id, { verdict, findings: verdict === "fail" ? [{ kind: "defect", text, file: "plan.md", line: 1, class: "off-by-one" }] : [] });
  await tick();
}
/** The task a claim-check launch is sent with. */
async function checkTask(a: Adapter, task = CHECK): Promise<string> {
  const l = await a.agentLaunch("explorer", task, { occasion: "claim-check" });
  assert.equal(l.blocked, null, String(l.blocked));
  return String(a.inputOf(l.id)!.task);
}

test("15: a claim check after a FAIL carries the findings block, also after a reload; a first check and a check after a PASS carry none", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const first = await checkTask(a);
  assert.ok(!first.includes(EARLIER), first);
  assert.ok(first.startsWith("Read "), "no FAIL: the task starts with the instructions");
  await reviewed(a, "fail");
  const after = await checkTask(a);
  assert.ok(after.startsWith(EARLIER), after);
  assert.match(after, /- plan\.md:1: the goal is vague\n```\n\[end of earlier findings\]\nRead /);
  assert.ok(!after.includes("Findings of the plan"), "one plan: no name line");
  await a.down();
  const b = await w.adapter("reload");
  assert.match(await checkTask(b), /^\[pi-foreman earlier findings\][^]*the goal is vague/, "after a reload");
  fs.writeFileSync(w.planFile, PLAN.replace("Ship it.", "Ship it twice."));
  assert.equal(await b.claimCheck(REVIEW), undefined);
  await reviewed(b, "pass");
  assert.ok(!(await checkTask(b)).includes(EARLIER), "after a PASS");
});

test("16: findings that name another ledger file and an item change neither the ledger nor the cited items of a claim check", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const dir = path.join(w.project, ".workflow");
  const other = "# LEDGER other\nTier: heavy\n\n- [ ] 1. Other\n- [ ] V. fresh-eyes verification passed\n";
  fs.writeFileSync(path.join(dir, "LEDGER-other.md"), other);
  await a.writeLedger("# LEDGER x\nTier: heavy\n\n- [ ] 1. Widget\n- [ ] V. fresh-eyes verification passed\n");
  await reviewed(a, "fail", "item 1 is missing in .workflow/LEDGER-other.md");
  const log = path.join(dir, "LEDGER-x.log");
  const seen = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  assert.match(await checkTask(a), /item 1 is missing in \.workflow\/LEDGER-other\.md/);
  await tick();
  const added = fs.readFileSync(log, "utf8").slice(seen.length).split("\n").filter((l) => l.includes("explorer launched"));
  assert.equal(added.length, 1, added.join("\n"));
  assert.match(added[0], /\bV\b/);
  assert.doesNotMatch(added[0], /(^|\s|#)1(\s|:|,|\.)/);
  assert.ok(!fs.existsSync(path.join(dir, "LEDGER-other.log")));
  assert.equal(fs.readFileSync(path.join(dir, "LEDGER-other.md"), "utf8"), other);
});

test("17: a claim check of two plans that both failed carries one named block per plan", async (t) => {
  const w = world(t);
  const otherFile = path.join(path.dirname(w.planFile), "plan-other.md");
  fs.writeFileSync(otherFile, PLAN.replace("Widget", "Other"));
  const a = await w.adapter("startup");
  await reviewed(a, "fail", "the goal is vague");
  await reviewed(a, "fail", "the scope is unclear", OTHER_REL);
  const task = await checkTask(a, `Check the code claims of ${REL} and ${OTHER_REL}.`);
  assert.equal(task.split(EARLIER).length, 3, task);
  const name = (p: string): string => `Findings of the plan ${fs.realpathSync.native(p)}:`;
  assert.ok(task.includes(`${name(w.planFile)}\n${EARLIER}`), task);
  assert.ok(task.includes(`${name(otherFile)}\n${EARLIER}`), task);
  assert.ok(task.indexOf("the goal is vague") < task.indexOf(name(otherFile)));
});
