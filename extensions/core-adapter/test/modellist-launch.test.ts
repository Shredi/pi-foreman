import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";
import { PLAN, world } from "./_r46world.ts";
import { pressurePath } from "../pressure.ts";

const weak = "fake/everyday:low";
const strong = "fake/strong:high";
const explorer = "fake/explore:low";
const explorerStrong = "fake/explore-more:high";
const offList = "fake/trial:high";
const ranks = [
  { match: "above", tier: 0 }, { match: "foreman", tier: 1 },
  { match: "strong", tier: 2 }, { match: "trial", tier: 2 }, { match: "everyday", tier: 3 }, { match: "explore-more", tier: 2 },
];
const roles = { builder: { model: [weak, strong] }, explorer: { model: [explorer, explorerStrong] }, reviewer: { model: "fake/reviewer" } };
const providers = { fake: { roles, ranks, review: { model: "fake/review" } } };
const kinds = ["guard", "permission", "security", "parser", "concurrency", "design"];
const b = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({ agent: "builder", task: "Build the item.", ...fields });
const e = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({ agent: "explorer", task: "Explore the item.", ...fields });
const fail = /^pi-foreman: .*\[model_below_floor\]/;
const off = /^pi-foreman: .*\[model_off_list\]/;
const content = (r: unknown): string => (r as { content?: { text: string }[] } | undefined)?.content?.map((c) => c.text).join("\n") ?? "";
const rig = (t: TestContext, config: Record<string, unknown> = {}, tier = "standard") => {
  const base = reviewAllowOpts();
  return r11Rig(t, { default: tier }, { ...base, config: { ...base.config, providers, ...config } });
};
type Rig = Awaited<ReturnType<typeof rig>>;
async function launched(a: Rig, input: Record<string, unknown>, model: string, runId?: string): Promise<string> {
  const { id, res } = await a.launch(input);
  assert.equal(res, undefined, res?.reason);
  assert.equal(input.model, model);
  return runId ? content(await a.started(id, input, runId)) : "";
}

// These are the real tool_call hooks and mutated arguments, not just the list picker.
test("D6: every builder risk refuses a weak pick, with or without a reason, in every guarded launch shape", async (t) => {
  const a = await rig(t);
  for (const kind of kinds) for (const reason of [undefined, "This is a small edit."]) {
    const make = () => b({ model: weak, reason, risk: [kind] });
    for (const input of [make(), { tasks: [make()] }, { chain: [make()] }, { chain: [{ parallel: [make()] }] }, { model: weak, reason, risk: [kind], tasks: [b()] }]) {
      const denied = (await a.launch(input)).res?.reason ?? "";
      assert.match(denied, fail, `${kind}: ${JSON.stringify(input)}`);
      assert.ok(denied.includes(weak) && denied.includes(strong), denied);
    }
  }
  await launched(a, b({ risk: kinds }), strong);
});

test("D3/D11: a thinking cap cannot make a weaker written level eligible for a risk floor", async (t) => {
  const differentLevels = { ...roles, builder: { model: [weak, "fake/everyday:high"] } };
  const a = await rig(t, { childMaxThinking: "low", providers: { fake: { ...providers.fake, roles: differentLevels } } });
  assert.match((await a.launch(b({ risk: ["parser"], model: weak, reason: "Small." }))).res?.reason ?? "", fail);
  await launched(a, b({ model: "everyday", risk: ["parser"] }), weak, "strong-under-cap");
  assert.equal((await a.launch({ action: "resume", id: "strong-under-cap", message: "Continue." })).res, undefined);
});

test("D5/D6: handoff proposes strong; a weak pick needs a reason; strong handoff has no higher entry", async (t) => {
  const a = await rig(t);
  await launched(a, b(), weak, "stopped-weak");
  a.end({ runId: "stopped-weak", agent: "builder", status: "completed", success: true, summary: "STATUS: stuck\nNeed help." });
  assert.match((await a.launch(b({ model: weak }))).res?.reason ?? "", fail);
  const resumedWork = b({ model: weak, reason: "The next item is small." });
  await launched(a, resumedWork, weak);
  assert.match(String(resumedWork.task), /Need help/);
  await launched(a, b({ model: strong }), strong, "stopped-strong");
  a.end({ runId: "stopped-strong", agent: "builder", status: "completed", success: true, summary: "STATUS: stuck\nTry a fresh run." });
  const retry = b();
  const receipt = await launched(a, retry, strong, "retry");
  assert.match(String(retry.task), /Try a fresh run/);
  assert.match(receipt, /builder on fake\/strong:high \(strong: handoff; picked by harness\)/);
  assert.match(receipt, /no stronger entry exists for builder; the earlier run was already strong\./);
});

function stuck(a: Rig, runId: string): void {
  a.end({ runId, agent: "builder", status: "completed", success: true, summary: `STATUS: stuck\nReport from ${runId}.` });
}

test("failed handoff launch restores the report and live model, including a grouped launch", async (t) => {
  for (const outcome of ["error", "no run id", "group error", "group start", "risk write throws", "later guard blocks"] as const) await t.test(outcome, async (st) => {
    const a = await rig(st);
    await launched(a, b(), weak, "source");
    stuck(a, "source");
    const entries = outcome.startsWith("group") ? [b(), b()] : [b(outcome === "risk write throws" ? { risk: ["parser"] } : {})];
    const input = entries.length === 1 ? entries[0] : { tasks: entries };
    if (outcome === "risk write throws") {
      const file = path.join(a.agentDir, "pi-foreman", "state", "sessions", a.sessionId, "builder-risk.json");
      fs.mkdirSync(file, { recursive: true });
      assert.match((await a.launch(input)).res?.reason ?? "", /adapter error.*builder-risk\.json/);
      fs.rmdirSync(file);
    } else {
      const result = await a.launch(input);
      assert.equal(result.res, undefined, result.res?.reason);
      if (outcome === "later guard blocks") await a.turnStart(); // Pi moved on without delivering a tool_result.
      else if (outcome === "no run id") await a.fire("tool_result", { toolName: "subagent", toolCallId: result.id, input, details: {}, content: [], isError: false });
      else if (outcome === "group start") await a.started(result.id, input, "group");
      else await a.errored(result.id, input);
    }
    for (const entry of entries) {
      assert.equal(entry.model, strong);
      assert.match(String(entry.task), /Report from source\./);
    }
    const next = b({ risk: [] });
    const climbs = a.events("rung_up").length;
    if (outcome === "group start") {
      await launched(a, next, weak);
      assert.doesNotMatch(String(next.task), /Report from source/);
    } else {
      await launched(a, next, strong, "retry");
      assert.match(String(next.task), /Report from source\./);
      assert.equal(a.events("rung_up")[climbs]?.from, weak);
      const after = b({ risk: [] });
      await launched(a, after, weak);
      assert.doesNotMatch(String(after.task), /Report from source/);
    }
  });
});

test("rolling back an earlier launch keeps newer handoffs and newer live writes", async (t) => {
  for (const consume of [false, true]) await t.test(consume ? "newer report already used" : "newer report still pending", async (st) => {
    const a = await rig(st);
    await launched(a, b(), weak, "old-source");
    await launched(a, b(), weak, "new-source");
    stuck(a, "old-source");
    const earlier = b();
    const first = await a.launch(earlier);
    assert.equal(first.res, undefined);
    assert.match(String(earlier.task), /Report from old-source/);
    const noDuplicate = b({ model: strong });
    await launched(a, noDuplicate, strong, "same-live-model");
    assert.doesNotMatch(String(noDuplicate.task), /Report from old-source/);
    stuck(a, "new-source");
    if (consume) {
      const next = b();
      await launched(a, next, strong, "used-newer");
      assert.match(String(next.task), /Report from new-source/);
    }
    await a.errored(first.id, earlier);
    const next = b(consume ? { risk: ["parser"] } : {});
    const tops = a.events("rung_top").length;
    await launched(a, next, strong);
    assert.equal(a.events("rung_top").length, tops + 1);
    if (!consume) assert.match(String(next.task), /Report from new-source/);
    else assert.doesNotMatch(String(next.task), /Report from/);
  });
});

test("a launch that never starts leaves the model-list change for the next receipt", async (t) => {
  const a = await rig(t);
  await a.noticeTurn(); // Capture the session-start list before switching provider.
  fs.writeFileSync(path.join(a.agentDir, "foreman.json"), JSON.stringify({ providers: { ...providers, next: { ...providers.fake, roles: { ...roles, builder: { model: ["fake/new:low", strong] } } } } }));
  a.setModel({ provider: "next", id: "foreman" });
  const next = b();
  const { res } = await a.launch(next);
  assert.equal(res, undefined, res?.reason);
  assert.equal(next.model, "fake/new:low");
  await a.turnStart();
  assert.match(await launched(a, b(), "fake/new:low", "new-model"), /model lists changed:\nbuilder: fake\/new:low/);
  assert.doesNotMatch(await launched(a, b(), "fake/new:low", "new-model-again"), /model lists changed/);
});

test("D6: a refused weak context retry traces once and leaves the report for the reasoned retry", async (t) => {
  const a = await rig(t);
  await launched(a, b(), weak, "context-source");
  a.end({ runId: "context-source", agent: "builder", status: "completed", success: true, summary: "RUNG_UP: context\nResume with the parser tests." });
  const denied = b({ model: weak });
  assert.match((await a.launch(denied)).res?.reason ?? "", fail);
  assert.equal(denied.task, "Build the item.");
  assert.deepEqual(a.events("launch_refused").map((row) => row.reason), ["model_below_floor"]);

  const accepted = b({ model: weak, reason: "Only the parser tests remain." });
  await launched(a, accepted, weak);
  assert.match(String(accepted.task), /^\[pi-foreman rung-up handoff\][\s\S]*Resume with the parser tests\./);
  assert.deepEqual(a.events("launch_refused").map((row) => row.reason), ["model_below_floor"]);
});

test("D5/D6: heavy and research propose strong and require a reason for a listed weak pick", async (t) => {
  const w = world(t, { ceremony: { planReview: false }, config: { providers, presence: { enabled: false } } });
  const a = await w.adapter("startup");
  assert.equal((await a.checkpoint()).decision, "approve");
  const launch = async (agent: string, task: string, extra: Record<string, unknown>, expected: string | RegExp) => {
    const run = await a.agentLaunch(agent, task, extra);
    if (expected instanceof RegExp) assert.match(run.blocked ?? "", expected);
    else {
      assert.equal(run.blocked, null, String(run.blocked));
      assert.equal(a.inputOf(run.id)?.model, expected);
    }
  };
  for (const [agent, task, low, high] of [["builder", "Build.", weak, strong], ["explorer", "[research] Verify a claim.", explorer, explorerStrong]]) {
    await launch(agent, task, { model: low }, fail);
    await launch(agent, task, { model: low, reason: "Only an index lookup." }, low);
    await launch(agent, task, {}, high);
  }
  await launch("explorer", "[fact-critical] Verify a claim.", {}, explorer);
});

test("D5/D6/D20: review FAIL requires strong on a revision and opens finish only for a live weak builder", async (t) => {
  for (const model of [weak, strong, null]) await t.test(model ?? "no live builder", async (st) => {
    const w = world(st, { git: "files", ceremony: { default: "standard", revisionRounds: { standard: 4 } }, config: { providers, presence: { enabled: false } } });
    const a = await w.adapter("startup");
    fs.writeFileSync(path.join(w.project, "change.ts"), "export {};\n");
    if (model) {
      const built = await a.agentLaunch("builder", "Build.", { model });
      assert.equal(built.blocked, null, String(built.blocked));
      await a.endRunAs(built.id, "builder", "Built.");
    }
    const r = await a.reviewLaunch("Review item 1.");
    assert.equal(r.blocked, null, String(r.blocked));
    await a.endRun(r.id, "Overall verdict: FAIL\n1. A case was missed.");
    await a.command("ceremony", "standard");
    await a.writeLedger("# Ledger\nTier: standard\n\n- [x] 1. Build the item.\n- [x] V. fresh-eyes verification passed\n");
    await a.fire("agent_before_settle", { outcome: "completed", entries: [] });
    const trace = await w.traceEvents();
    const finish = trace.findLast((x) => x.event === "finish_refused");
    assert.ok(finish, JSON.stringify(trace.slice(-12)));
    assert.equal(finish.climb_available === true, model === weak, JSON.stringify(trace.slice(-12)));
    if (model !== null) {
      assert.match((await a.agentLaunch("builder", "Fix.", { model: weak })).blocked ?? "", fail);
      const override = await a.agentLaunch("builder", "Fix one line.", { model: weak, reason: "A one-line change." });
      assert.equal(override.blocked, null, String(override.blocked));
      assert.equal(a.inputOf(override.id)?.model, weak);
      const fix = await a.agentLaunch("builder", "Fix the remaining cases.");
      assert.equal(fix.blocked, null, String(fix.blocked));
      assert.equal(a.inputOf(fix.id)?.model, strong);
    }
  });
});

test("D7: recorded risks persist, explicit risk lists stand, and explorers do not inherit builder risk", async (t) => {
  const w = world(t, { ceremony: { default: "standard", planReview: false }, config: { providers, presence: { enabled: false } } });
  let a = await w.adapter("startup");
  await a.writeLedger("# Ledger\nTier: standard\n\n- [ ] 1. Build the item.\n");
  const triaged = await a.tool("foreman_triage")!.execute("tr", { tier: "standard", risk: ["guard", "parser"], reason: "Changes a guard and parser." }, undefined, undefined, a.ctx);
  assert.match(content(triaged), /standard/);
  assert.match((await a.agentLaunch("builder", "Build.", { model: weak })).blocked ?? "", fail);
  await a.down();
  a = await w.adapter("reload");
  assert.match((await a.agentLaunch("builder", "Build.", { model: weak })).blocked ?? "", fail);
  const explore = await a.agentLaunch("explorer", "Read only.");
  assert.equal(a.inputOf(explore.id)?.model, explorer, explore.blocked ?? "");
  const omitted = await a.call("subagent", b({ risk: [], model: weak }));
  assert.equal(omitted.block, undefined);
  const omission = /builder launch omitted recorded floor risks: guard, parser\./;
  assert.match(omitted.note, omission);
  assert.equal((await a.checkpoint()).decision, "approve");
  const format = await a.call("subagent", b({ risk: ["format"], model: weak, reason: "Only serialization." }));
  assert.equal(format.block, undefined);
  assert.match(format.note, omission);
  const partial = await a.call("subagent", b({ risk: ["parser"], model: strong }));
  assert.equal(partial.block, undefined);
  assert.match(partial.note, /builder launch omitted recorded floor risks: guard\./);
});

test("D4/D8: free upward pick; a bare id takes the first match that meets the floor; keywords are not entries", async (t) => {
  const a = await rig(t, { providers: { fake: { ...providers.fake, roles: { ...roles, builder: { model: [weak, "fake/everyday:high"] } } } } });
  await launched(a, b({ model: "fake/everyday:high" }), "fake/everyday:high");
  await launched(a, b({ model: "everyday" }), weak);
  await launched(a, b({ model: "everyday", risk: ["guard"] }), "fake/everyday:high");
  for (const model of ["default", "strong", "top"]) {
    const denied = (await a.launch(b({ model, reason: "A reason." }))).res?.reason ?? "";
    assert.match(denied, off);
    assert.match(denied, /fake\/everyday:low.*fake\/everyday:high/);
  }
});

test("D9: off-list picks require a reason, a rank below the foreman, and the floor", async (t) => {
  const a = await rig(t);
  for (const [model, reason] of [[offList, undefined], ["fake/above:high", "Trial."], ["fake/unranked:high", "Trial."]]) {
    assert.match((await a.launch(b({ model, reason }))).res?.reason ?? "", off);
  }
  assert.match((await a.launch(b({ model: "fake/trial:low", reason: "Trial.", risk: ["security"] }))).res?.reason ?? "", fail);
  await launched(a, b({ model: offList, reason: "Trial.", risk: ["security"] }), offList);
  assert.match((await a.launch(e({ model: "fake/above:high", reason: "Trial." }))).res?.reason ?? "", off);
});

test("D17: a pressure-queued builder is checked against its risk floor when it starts", async (t) => {
  let wake = "";
  const base = reviewAllowOpts();
  const a = await r11Rig(t, { default: "standard" }, { ...base, config: { ...base.config, providers }, piExtra: { sendMessage: (m: { customType: string; content: string }) => { if (m.customType === "foreman_wake") wake = m.content; } } });
  const file = pressurePath(a.agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ level: "high", reasons: ["load"], at: new Date().toISOString().replace(/\.\d+Z$/, "Z"), host: {} }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = b({ model: weak, risk: ["security"], reason: "Small." });
  assert.equal((await a.launch({ tasks: [b(), original] })).res, undefined);
  t.mock.timers.tick(30_000);
  const payload = JSON.parse(wake.split("relaunch the queued launches one at a time with: ")[1]) as Record<string, unknown>;
  assert.match((await a.launch(Array.isArray(payload) ? payload[0] : payload)).res?.reason ?? "", fail);
});

test("D18: any stuck plan raises a claim check; no model field; ordering and reload keep their meanings", async (t) => {
  const w = world(t, { ceremony: { default: "standard" }, config: { providers, presence: { enabled: false } } });
  const plan = ".workflow/scratch/plan-widget.md", other = ".workflow/scratch/plan-other.md";
  fs.writeFileSync(path.join(w.project, other), PLAN);
  let a = await w.adapter("startup");
  const check = (task = plan, extra: Record<string, unknown> = {}) => a.agentLaunch("explorer", `Check ${task}.`, { occasion: "claim-check", ...extra });
  const begin = async (model: string, task = plan) => {
    const r = await check(task);
    assert.equal(r.blocked, null, String(r.blocked));
    assert.equal(a.inputOf(r.id)?.model, model);
    return r.id;
  };
  assert.match((await check(plan, { model: "strong" })).blocked ?? "", /claim_check_model/);
  const stuck = "STATUS: stuck\nOld report.";
  const end = (id: string, out: string) => a.endRunAs(id, "explorer", out);
  for (const completionFirst of [true, false]) {
    const left = await begin(explorer), right = await begin(explorer);
    for (const [id, out] of completionFirst ? [[left, "Checked."], [right, stuck]] : [[left, stuck], [right, "Checked."]]) await end(id, out);
    const id = await begin(completionFirst ? explorerStrong : explorer, `${plan} and ${other}`);
    if (completionFirst) assert.match(String(a.inputOf(id)?.task), /Old report/);
    await end(id, "Checked.");
  }
  await end(await begin(explorer), stuck);
  await a.down();
  a = await w.adapter("reload");
  await begin(explorer);
  const r = await a.reviewLaunch(`[plan-review] Review ${plan}`, { claimCheck: false });
  assert.equal(r.blocked, null, String(r.blocked));
});

test("D18: a stuck claim check counts immediately with a one-entry list", async (t) => {
  const config = { providers: { fake: { ...providers.fake, roles: { ...roles, explorer: { model: [explorer] } } } }, presence: { enabled: false } };
  const w = world(t, { ceremony: { default: "standard" }, config });
  const a = await w.adapter("startup");
  const r = await a.agentLaunch("explorer", "Check .workflow/scratch/plan-widget.md", { occasion: "claim-check" });
  assert.equal(r.blocked, null, String(r.blocked));
  assert.equal(a.inputOf(r.id)?.model, explorer);
  await a.endRunAs(r.id, "explorer", "STATUS: stuck\nOne claim remains uncertain.");
  const review = await a.reviewLaunch("[plan-review] Review .workflow/scratch/plan-widget.md", { claimCheck: false });
  assert.equal(review.blocked, null, String(review.blocked));
});

test("D19: a free strong pick stays trivial; a design risk raises the tier", async (t) => {
  const w = world(t, { ceremony: { default: "trivial", planReview: false }, config: { providers, presence: { enabled: false } } });
  const a = await w.adapter("startup");
  await a.writeLedger("# Ledger\nTier: trivial\n\n- [ ] 1. Build the item.\n");
  const first = await a.agentLaunch("builder", "Build item 1.", { model: strong });
  assert.equal(first.blocked, null, String(first.blocked));
  assert.ok(!(await w.traceEvents()).some((x) => x.event === "triage_escalated"));
  const next = await a.agentLaunch("builder", "Build item 1.", { risk: ["design"] });
  assert.equal(next.blocked, null, String(next.blocked));
  assert.ok((await w.traceEvents()).some((x) => x.event === "triage_escalated" && x.from === "trivial" && x.to === "standard"));
});

test("D15: resume accepts a listed or approved off-list pick and refuses a removed entry or a new risk on a weak run", async (t) => {
  const base = reviewAllowOpts();
  const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
  const a = await r11Rig(t, { default: "standard" }, { ...base, config: { ...base.config, providers }, piExtra: { registerTool: (d: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => void tools.set(d.name, d) } });
  const resume = async (id: string) => (await a.launch({ action: "resume", id, message: "Continue." })).res;
  await launched(a, b(), weak, "weak-run");
  await launched(a, b({ model: offList, reason: "Trial." }), offList, "trial-run");
  assert.equal(await resume("weak-run"), undefined);
  assert.equal(await resume("trial-run"), undefined);
  const other = { ...providers.fake, roles: { ...roles, builder: { model: ["fake/other:low", strong] } } };
  fs.writeFileSync(path.join(a.agentDir, "foreman.json"), JSON.stringify({ ...base.config, providers: { ...providers, other } }));
  a.setModel({ provider: "other", id: "foreman" });
  assert.match((await resume("weak-run"))?.reason ?? "", /launch a fresh builder/i);
  a.setModel({ provider: "fake", id: "foreman" });
  await tools.get("foreman_triage")!.execute("tr", { tier: "standard", risk: ["guard"], reason: "Changes a guard." }, undefined, undefined, a.ctx);
  assert.match((await resume("weak-run"))?.reason ?? "", /launch a fresh builder/i);
  assert.equal(await resume("trial-run"), undefined);
  await a.fire("session_shutdown", {});
  await a.restart();
  assert.match((await resume("weak-run"))?.reason ?? "", /not launched by this session/);
});

test("D3: a one-entry list serves both ordinary and floor launches", async (t) => {
  const a = await rig(t, { providers: { fake: { ...providers.fake, roles: { ...roles, builder: { model: [weak] } } } } });
  await launched(a, b(), weak);
  const receipt = await launched(a, b({ risk: ["guard"] }), weak, "single-entry");
  assert.match(receipt, /strong: risk guard/);
});

test("D14: outdated single models run ordinary launches but refuse floors, including through fallback", async (t) => {
  const legacy = { ...roles, builder: { model: weak, strong: { model: strong } }, explorer: { model: explorer, strong: { model: explorerStrong } } };
  const a = await rig(t, { providers: { fake: { ...providers.fake, roles: legacy }, alternate: { fallback: { provider: "fake" } } } });
  for (const provider of ["fake", "alternate"]) {
    a.setModel({ provider, id: "foreman" });
    await launched(a, b({ risk: [] }), weak);
    const denied = (await a.launch(b({ risk: ["guard"], model: weak, reason: "Small." }))).res?.reason ?? "";
    assert.equal(denied, 'pi-foreman: launch refused [model_list_outdated]: providers.fake.roles.builder: write "model": ["fake/everyday:low", "<strongest>:<level>"]; <strongest>:<level> is the model the old strong key named. Current list for builder: fake/everyday:low.');
    assert.match((await a.launch(e({ task: "[research] Verify the claim." }))).res?.reason ?? "", /\[model_list_outdated\].*providers\.fake\.roles\.explorer/);
  }
});

test("D14: refresh to an outdated map refuses every non-risk floor at launch and resume", async (t) => {
  for (const cause of ["heavy", "handoff", "review_fail", "research"] as const) await t.test(cause, async (st) => {
    const w = world(st, { git: cause === "review_fail" ? "files" : undefined, ceremony: { default: cause === "heavy" ? "heavy" : "standard", planReview: false }, config: { providers, presence: { enabled: false } } });
    const a = await w.adapter("startup");
    if (cause === "heavy") assert.equal((await a.checkpoint()).decision, "approve");
    if (cause === "handoff") {
      const stopped = await a.agentLaunch("builder", "Build.");
      assert.equal(stopped.blocked, null, String(stopped.blocked));
      await a.endRunAs(stopped.id, "builder", "STATUS: stuck\nNeed help.", undefined, "STATUS: stuck\nNeed help.");
    }
    if (cause === "review_fail") {
      fs.writeFileSync(path.join(w.project, "change.ts"), "export {};\n");
      const built = await a.agentLaunch("builder", "Build.");
      assert.equal(built.blocked, null, String(built.blocked));
      await a.endRunAs(built.id, "builder", "Built.");
      const r = await a.reviewLaunch("Review item 1.");
      assert.equal(r.blocked, null, String(r.blocked));
      await a.endRun(r.id, "Overall verdict: FAIL\n1. A case was missed.");
    }
    const role = cause === "research" ? "explorer" : "builder";
    const task = cause === "research" ? "[research] Verify a claim." : "Build.";
    const everyday = role === "explorer" ? explorer : weak;
    const strongest = role === "explorer" ? explorerStrong : strong;
    const run = await a.agentLaunch(role, task);
    assert.equal(run.blocked, null, String(run.blocked));
    assert.equal(a.inputOf(run.id)?.model, strongest);
    if (cause === "handoff") await a.endRunAs(run.id, role, "STATUS: stuck\nStill need help.", undefined, "STATUS: stuck\nStill need help.");
    const file = path.join(path.dirname(w.project), "agent", "foreman.json");
    const old = JSON.parse(fs.readFileSync(file, "utf8")) as { providers: Record<string, { roles: Record<string, unknown>; fallback?: { provider: string } }> };
    old.providers.fake.roles[role] = { model: everyday, strong: { model: strongest } };
    old.providers.other = { roles: {}, fallback: { provider: "fake" } };
    fs.writeFileSync(file, JSON.stringify(old));
    a.ctx.model = { provider: "other", id: "foreman" };
    const why = `providers.fake.roles.${role}: write "model": ["${everyday}", "<strongest>:<level>"]; <strongest>:<level> is the model the old strong key named. Current list for ${role}: ${everyday}.`;
    assert.equal((await a.checkCall("subagent", { action: "resume", id: `run-${run.id}`, message: "Continue." }))?.reason,
      `pi-foreman: resume refused [model_list_outdated]: ${why}`);
    assert.equal((await a.agentLaunch(role, task, { model: everyday, reason: "One small step." })).blocked,
      `pi-foreman: launch refused [model_list_outdated]: ${why}`);
  });
});

test("D10: doctor warns about role list order, not rank permission; an above-foreman shadow keeps its model", async (t) => {
  const config = {
    providers: { fake: { ...providers.fake, roles: { ...roles, builder: { model: ["fake/above:high", weak] } } } },
    ladder: { reviewPanel: { gates: ["pre-pr"], shadows: ["fake/above:high"] } },
    presence: { enabled: false },
  };
  const w = world(t, { ceremony: { default: "standard" }, config });
  const a = await w.adapter("startup");
  const launch = await a.reviewLaunch("[pre-pr] Review.");
  assert.equal(launch.blocked, null, String(launch.blocked));
  await a.endRun(launch.id, "Overall verdict: PASS");
  const shadow = await a.reviewLaunch("[panel-shadow:fake/above] [pre-pr] Review.");
  assert.equal(shadow.blocked, null, String(shadow.blocked));
  assert.equal(a.inputOf(shadow.id)?.model, "fake/above:high");
  await a.command("foreman", "doctor");
  const lines = w.notes.join("\n");
  assert.match(lines, /WARN.*builder.*last entry.*fake\/everyday:low.*fake\/above:high/);
  assert.doesNotMatch(lines, /not launchable|rank policy/);
});

test("D16: sizing trace pins a risk floor and the source of the model pick", async (t) => {
  const a = await rig(t);
  await launched(a, b({ risk: ["design"] }), strong);
  await launched(a, b({ risk: [], model: strong }), strong);
  await launched(a, e({ task: "[research] Verify the claim.", risk: [] }), explorerStrong);
  assert.deepEqual(a.events("launch_sizing").map(({ role, rule, rung, model, floor, picked }) => ({ role, rule, rung, model, floor, picked })), [
    { role: "builder", rule: "risk_strong", rung: "strong", model: strong, floor: "risk", picked: "harness" },
    { role: "builder", rule: "small", rung: "strong", model: strong, floor: undefined, picked: "foreman" },
    { role: "explorer", rule: "not_builder", rung: "strong", model: explorerStrong, floor: "research", picked: "harness" },
  ]);
  assert.ok(a.events("research_rung").every((r) => r.marker === "research"));
  assert.equal(a.events("launch_top").length, 0);
});

test("D14/D15: refresh to an outdated owner string blocks both original and newly applicable risk floors on resume", async (t) => {
  const a = await rig(t);
  await launched(a, b(), weak, "ordinary");
  await launched(a, b({ risk: ["guard"] }), strong, "guarded");
  const legacy = { ...roles, builder: { model: weak, strong: { model: strong } } };
  fs.writeFileSync(path.join(a.agentDir, "foreman.json"), JSON.stringify({ ...reviewAllowOpts().config, providers: { fake: { ...providers.fake, roles: legacy }, other: { fallback: { provider: "fake" } } } }));
  a.setModel({ provider: "other", id: "foreman" });
  for (const id of ["ordinary", "guarded"]) {
    const result = await a.launch({ action: "resume", id, message: "Continue." });
    // The ordinary run now also has a floor from the task's recorded guard risk.
    assert.match(result.res?.reason ?? "", /^pi-foreman: resume refused \[model_list_outdated\]: providers\.fake\.roles\.builder:/);
  }
});
