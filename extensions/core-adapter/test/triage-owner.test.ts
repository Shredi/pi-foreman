import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { world, type World } from "./_r46world.ts";
import { codeReview, FAIL_REPORT, stopLoop, type Adapter } from "./_loopstop.ts";
import { planWait } from "../roundstate.ts";
import { readOpenDialogs } from "../opendialog.ts";
import { TRIAGE_RULES } from "../triage.ts";
import { applyVariants } from "../ledgercall.ts";

const scope = { what: "Drop a planned change", why: "The remaining change has narrower reach" };
const call = async (a: Adapter, tier: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
  (await a.tool("foreman_triage")!.execute("tr", { tier, risk: [], reason: "Reassess the work", ...extra }, signal, undefined, a.ctx)) as { content: { text: string }[]; details: { decision: string }; isError?: boolean };
const entry = (w: World) => w.ceremonyEntries().at(-1)?.data as { risks?: string[]; tier: string; planPhase: boolean; plan?: unknown; loopStop?: unknown; gate?: unknown };
const select = (a: Adapter, fn: (text: string, choices: string[], opts?: { signal: AbortSignal }) => Promise<string | undefined>) => {
  (a.ctx.ui as unknown as { select: typeof fn }).select = fn;
};
const ledger = (w: World) => path.join(w.project, ".workflow", "LEDGER-x.md");
const ledgerAt = (tier: string) => `# Work\n\nTier: ${tier}\nDone: LEDGER-x.done.md | Log: LEDGER-x.log\n\n- [ ] 1. Work\n- [ ] V. Verify\n`;
async function risky(t: Parameters<typeof world>[0], risks = ["migration"], options: Parameters<typeof world>[1] = {}) {
  const w = world(t, options);
  const a = await w.adapter("startup");
  await call(a, "heavy", { risk: risks });
  return { w, a };
}

test("E.1/E.10: owner releases a floor in the current child session's pane", async (t) => {
  const { w, a } = await risky(t, ["migration"], { handoff: true, parent: true });
  let asks = 0;
  select(a, async (text, choices) => {
    asks++;
    assert.deepEqual(choices, ["keep", "lower"]);
    for (const fragment of [scope.what, scope.why, "below_floor", "migration", "heavy", "standard"]) assert.ok(text.includes(fragment), fragment);
    assert.match(w.notes.at(-1) ?? "", /below_floor/);
    return "lower";
  });
  const r = await call(a, "standard", { scope: { ...scope, risks: ["migration"] } });
  assert.equal(asks, 1);
  assert.equal(r.details.decision, "lowered");
  assert.deepEqual(entry(w).risks ?? [], []);
  const events = await w.traceEvents();
  assert.ok(events.some((e) => e.event === "triage_owner" && e.decision === "lower"));
  assert.ok(events.some((e) => e.event === "triage" && e.released === "below_floor" && e.droppedRisks === "migration"));
});

for (const answer of ["keep", "dismissed", "aborted", "no UI"]) {
  test(`E.3: ${answer} does not release a floor`, async (t) => {
    const { w, a } = await risky(t, ["migration"], { headless: answer === "no UI" });
    const abort = new AbortController();
    let asks = 0;
    select(a, async (_text, _choices, opts) => {
      asks++;
      if (answer === "aborted") {
        assert.equal(opts?.signal.aborted, false);
        abort.abort();
        assert.equal(opts?.signal.aborted, true);
        return "lower"; // a late answer after cancellation is not a release
      }
      return answer === "keep" ? answer : undefined;
    });
    const r = await call(a, "standard", { scope: { ...scope, risks: ["migration"] } }, abort.signal);
    assert.equal(asks, answer === "no UI" ? 0 : 1);
    assert.match(r.content[0].text, /\[below_floor\].*owner kept the tier/);
    assert.deepEqual(entry(w).risks, ["migration"]);
    assert.ok((await w.traceEvents()).some((e) => e.event === "triage_owner" && e.decision === (answer === "no UI" ? "no_ui" : "keep")));
  });
}

test("E.4/E.5: kept floors and hard refusals never open a dialog", async (t) => {
  const { a } = await risky(t, ["migration", "format"]);
  let asks = 0;
  select(a, async () => { asks++; return "lower"; });
  const extra = { scope: { ...scope, risks: ["format"] } };
  const kept = await call(a, "standard", extra);
  assert.match(kept.content[0].text, /\[below_floor\].*`migration`/);
  assert.match(kept.content[0].text, /call again with `scope`/i);
  assert.match((await call(a, "standard", { ...extra, risk: undefined })).content[0].text, /\[risk_required\]/);
  await a.command("ceremony", "heavy");
  assert.match((await call(a, "standard", extra)).content[0].text, /\[user_tier\]/);
  assert.equal(asks, 0);
});

test("E.4: default-tier first recording can release a checkpoint without risk", async (t) => {
  const w = world(t, { ceremony: { planReview: false } });
  const a = await w.adapter("startup");
  w.state.answer = undefined;
  assert.equal((await a.checkpoint()).decision, "pending");
  w.state.answer = "lower";
  assert.equal((await call(a, "standard", { scope, risk: undefined })).details.decision, "recorded");
  const e = (await w.traceEvents()).find((e) => e.event === "triage" && e.decision === "recorded");
  assert.deepEqual([e?.from, e?.to, e?.risksBefore, e?.risksAfter, e?.droppedRisks, e?.released], ["heavy", "standard", "", "", "", "checkpoint_pending"]);
  assert.match(String(e?.scope), /Drop a planned change/);
});

test("E.6: scope is closed, cleaned, bounded and cannot overlap risk", async (t) => {
  const { a } = await risky(t);
  for (const [invalid, risk] of [[null, []], [{ ...scope, what: "  \u0000 " }, []], [{ ...scope, why: "" }, []], [{ ...scope, what: "a".repeat(301) }, []], [{ ...scope, why: "a".repeat(301) }, []], [{ ...scope, unknown: true }, []], [{ ...scope, risks: ["unknown"] }, []], [{ ...scope, risks: ["migration"] }, ["migration"]]]) {
    const r = await call(a, "standard", { scope: invalid, risk });
    assert.match(r.content[0].text, /\[bad_args\].*scope/);
  }
});

for (const [status, answer] of [["pending", undefined], ["revise", "revise"], ["reject", "reject"], ["approve", "approve"]] as const) {
  test(`E.2: release a checkpoint in state ${status} without changing its record`, async (t) => {
    const { w, a } = await risky(t, [], { ceremony: { planReview: false } });
    w.state.answer = answer;
    assert.equal((await a.checkpoint()).decision, status);
    if (answer === "approve") fs.appendFileSync(w.planFile, "\nA changed step.\n");
    const before = entry(w).plan;
    w.state.answer = "lower";
    assert.equal((await call(a, "standard", { scope })).details.decision, "lowered");
    assert.deepEqual(entry(w).plan, before);
  });
}

test("E.2: multiple blocks release together without clearing review state or stopping the reviewer", async (t) => {
  const { w, a } = await risky(t, ["migration"], { ceremony: { planReview: false } });
  w.state.answer = undefined;
  assert.equal((await a.checkpoint()).decision, "pending");
  await a.writeLedger(ledgerAt("heavy"));
  assert.equal(await codeReview(a, FAIL_REPORT), null);
  const ongoing = await a.reviewLaunch("[pre-pr] Review a change");
  assert.equal(ongoing.blocked, null);
  const before = entry(w);
  w.state.answer = "lower";
  assert.equal((await call(a, "standard", { scope: { ...scope, risks: ["migration"] } })).details.decision, "lowered");
  assert.deepEqual(entry(w).gate, before.gate);
  assert.deepEqual(entry(w).plan, before.plan);
  assert.ok((await w.traceEvents()).some((e) => e.released === "below_floor,review_failed,review_running,checkpoint_pending"));
  const notesBefore = w.notes.length;
  select(a, async () => "keep");
  await call(a, "trivial", { scope });
  assert.ok(w.notes.slice(notesBefore).some((text) => text.includes(`review_running: run-${ongoing.id}`)), "the same reviewer still blocks another lowering");
  await a.endRunRecord(ongoing.id, { verdict: "incomplete", reason: "Stopped without a verdict" });
  const builder = await a.agentLaunch("builder", "Make the remaining change");
  assert.equal(builder.blocked, null);
  await a.endRunAs(builder.id, "builder", "Completed");
  const settle = () => a.fire("agent_before_settle", { outcome: "completed", entries: [] });
  const firstSettle = await settle();
  const secondSettle = await settle(); // the ledger stop guard may run once before the finish gate
  assert.match(JSON.stringify([firstSettle, secondSettle]), /finish refused: tier standard requires reviewer/);
  assert.equal(await codeReview(a, "Overall verdict: PASS"), null);
  assert.equal(await settle(), undefined, "the reviewer PASS still opens the finish gate");
});

test("E.2: release does not clear a review-loop stop", async (t) => {
  const { w, a } = await risky(t, [], { ceremony: { default: "standard" } });
  await call(a, "standard");
  await a.writeLedger(ledgerAt("standard"));
  await stopLoop(a);
  const stop = entry(w).loopStop;
  assert.ok(stop);
  w.state.answer = "lower";
  assert.equal((await call(a, "trivial", { scope })).details.decision, "lowered");
  assert.deepEqual(entry(w).loopStop, stop);
});

for (const block of ["review_failed", "review_running"]) for (const reviewer of [false, true]) {
  test(`E.4b/E.4g: trivial warning for ${block}, reviewer required=${reviewer}`, async (t) => {
    const w = world(t, { ceremony: { default: "standard", required: { trivial: reviewer ? ["builder", "reviewer"] : ["builder"] } } });
    const a = await w.adapter("startup");
    await call(a, "standard", { risk: ["guard", "design"] });
    await a.writeLedger(ledgerAt("standard"));
    if (block === "review_failed") assert.equal(await codeReview(a, FAIL_REPORT), null);
    else assert.equal((await a.reviewLaunch("Review a change")).blocked, null);
    select(a, async (title) => {
      for (const text of [title, w.notes.at(-1) ?? ""]) {
        for (const s of ["standard", "trivial", scope.what, scope.why, "below_floor", block, "guard", "design", "by default"]) assert.ok(text.includes(s), s);
        if (reviewer) assert.match(text, /reviewer step stays/);
        assert.doesNotMatch(text, /\u001b/);
      }
      return "lower";
    });
    const result = await call(a, "trivial", { scope: { what: `\u001b[31m ${scope.what} `, why: ` ${scope.why} `, risks: ["guard", "design"] } });
    assert.equal(result.details.decision, "lowered", result.content[0].text);
    assert.doesNotMatch(fs.readFileSync(ledger(w), "utf8"), /V\. Verify/);
  });
}

test("E.4g: a short TUI shows keep first and the full notify text stays above it", async (t) => {
  initTheme("dark");
  const { w, a } = await risky(t, ["migration", "design"]);
  const what = "A planned change drops. ".repeat(12).trim();
  const why = "The remaining reach is narrow. ".repeat(9).trim();
  const theme = { fg: (_token: string, value: string) => value };
  type Selector = { render(width: number): readonly string[]; handleInput(key: string): void };
  let lines: readonly string[] = [];
  Object.assign(a.ctx.ui, {
    theme,
    custom: (factory: (...args: unknown[]) => Selector) => new Promise((resolve) => {
      const selector = factory({ requestRender: () => undefined, terminal: { rows: 24, columns: 80 } }, theme, {}, resolve);
      lines = selector.render(80);
      selector.handleInput("\r"); // enter without moving must keep the tier
    }),
  });
  const r = await call(a, "standard", { scope: { what, why, risks: ["migration", "design"] } });
  assert.match(r.content[0].text, /owner kept the tier/);
  assert.ok(lines.length > 0 && lines.length <= 19, `${lines.length} rows`);
  assert.match(lines.join("\n"), /… \d+ more lines/);
  assert.match(lines.join("\n"), /keep[\s\S]*lower/);
  for (const fragment of [what, why, "below_floor", "migration", "design"]) assert.ok(w.notes.at(-1)?.includes(fragment), fragment);
});

for (const change of ["review PASS", "review FAIL", "new reviewer", "plan bytes", "new risk"]) {
  test(`E.4c: ${change} makes the lower answer stale`, async (t) => {
    const reviewCompletion = change.startsWith("review");
    const { w, a } = await risky(t, reviewCompletion ? [] : ["migration"], { ceremony: { planReview: false } });
    await a.writeLedger(ledgerAt("heavy"));
    if (!reviewCompletion) {
      w.state.answer = undefined;
      assert.equal((await a.checkpoint()).decision, "pending");
    }
    const ongoing = reviewCompletion || change === "new reviewer" ? await a.reviewLaunch("Review a change") : null;
    if (ongoing) assert.equal(ongoing.blocked, null);
    let asks = 0;
    select(a, async () => {
      asks++;
      if (ongoing && reviewCompletion) a.endRun(ongoing.id, change === "review FAIL" ? FAIL_REPORT : "Overall verdict: PASS");
      if (change === "new reviewer") assert.equal((await a.reviewLaunch("[pre-pr] Review another change")).blocked, null);
      if (change === "plan bytes") fs.appendFileSync(w.planFile, "\nA changed step.\n");
      if (change === "new risk") await a.agentLaunch("builder", "Make a change", { size: { files: ["item.ts"] }, risk: ["guard"] });
      return "lower";
    });
    assert.match((await call(a, "standard", { scope: { ...scope, risks: ["migration"] } })).content[0].text, /\[triage_changed\]/);
    assert.equal(asks, 1);
    assert.equal(entry(w).tier, "heavy");
    if (!reviewCompletion) assert.ok(entry(w).risks?.includes("migration"));
  });
}

test("E.4f: restart records an open triage dialog and re-asks instead of replaying it", async (t) => {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const { w, a } = await risky(t, ["migration"], { sent });
  const agentDir = path.dirname(path.dirname(path.dirname(w.sessionFile)));
  const sessionId = a.ctx.sessionManager.getSessionId();
  let asks = 0;
  select(a, async () => {
    asks++;
    assert.equal(readOpenDialogs(agentDir, sessionId)[0]?.kind, "triage");
    await a.down("reload");
    return "lower";
  });
  assert.equal((await call(a, "standard", { scope: { ...scope, risks: ["migration"] } })).isError, true);
  assert.equal(asks, 1);
  await w.adapter("reload");
  assert.ok(sent.some(({ message }) => /restart ended it.*nothing earlier is replayed[\s\S]*call foreman_triage again/.test(message.content)));
  assert.equal(entry(w).tier, "heavy");
});

for (const hasWait of [false, true]) {
  test(`E.4d: checkpoint release clears its wait unless a handoff wait is open (${hasWait})`, async (t) => {
    const { w, a } = await risky(t, [], { handoff: true, parent: true, ceremony: { planReview: false } });
    const settle = () => a.fire("agent_before_settle", { outcome: "completed", entries: [] });
    await a.writeLedger(ledgerAt("heavy").replaceAll("[ ]", "[x]"));
    w.state.answer = undefined;
    assert.equal((await a.checkpoint()).decision, "pending");
    assert.equal(await settle(), undefined);
    const waiting = async () => (await w.traceEvents()).filter((e) => e.reason === "waiting_for_parent").length;
    const count = await waiting();
    assert.equal(count, 1);
    const wait = a.tool("foreman_wait")!;
    let id: string | undefined;
    if (hasWait) {
      const result = await wait.execute("w", { action: "start", kind: "file", path: path.join(w.handoff, "result.md") }, undefined, undefined, a.ctx) as { details: { id?: string } };
      id = result.details.id;
      assert.ok(id);
    }
    const plan = entry(w).plan;
    w.state.answer = "lower";
    assert.equal((await call(a, "standard", { scope })).details.decision, "lowered");
    assert.deepEqual(entry(w).plan, plan);
    if (id) await wait.execute("w", { action: "cancel", id }, undefined, undefined, a.ctx);
    await settle();
    assert.equal(await waiting(), hasWait ? count + 1 : count);
    assert.equal((await w.traceEvents()).some((e) => e.event === "finish_refused"), !hasWait);
  });
}

for (const parent of [false, true]) {
  test(`E.7: checkpoint release ends only a parent-ordered phase (parent=${parent})`, async (t) => {
    const w = world(t, { handoff: parent, parent, ceremony: { planReview: false } });
    process.env.PI_FOREMAN_PLAN_PHASE = "1";
    const a = await w.adapter("startup");
    await call(a, "heavy");
    w.state.answer = undefined;
    assert.equal((await a.checkpoint()).decision, "pending");
    assert.equal(planWait(w.handoff).open, parent);
    const plan = entry(w).plan;
    w.state.answer = "lower";
    assert.equal((await call(a, "standard", { scope })).details.decision, "lowered");
    assert.equal(entry(w).planPhase, !parent);
    assert.deepEqual(entry(w).plan, plan);
    assert.equal(planWait(w.handoff).open, false);
    assert.equal((await w.traceEvents()).some((e) => e.event === "plan_phase" && e.decision === "off" && e.cause === "owner_lowered"), parent);
    await call(a, "heavy");
    assert.match((await a.launch("builder"))?.reason ?? "", /checkpoint_pending|plan_phase/);
  });
}

test("E.7: release without a checkpoint still requires a PASS to end a parent phase", async (t) => {
  const w = world(t, { handoff: true, parent: true });
  process.env.PI_FOREMAN_PLAN_PHASE = "1";
  const a = await w.adapter("startup");
  await call(a, "heavy", { risk: ["migration"] });
  w.state.answer = "lower";
  assert.equal((await call(a, "standard", { scope: { ...scope, risks: ["migration"] } })).details.decision, "lowered");
  assert.equal(entry(w).planPhase, true);
  assert.equal(planWait(w.handoff).open, true);
});

test("E.8: owner lower is not applied if the ledger write fails", async (t) => {
  const { w, a } = await risky(t);
  await a.writeLedger(ledgerAt("heavy"));
  const file = ledger(w);
  const saved = `${file}.saved`;
  select(a, async () => {
    fs.renameSync(file, saved);
    fs.mkdirSync(file);
    return "lower";
  });
  assert.match((await call(a, "standard", { scope: { ...scope, risks: ["migration"] } })).content[0].text, /\[ledger_write_failed\]/);
  assert.equal(entry(w).tier, "heavy");
  assert.deepEqual(entry(w).risks, ["migration"]);
  assert.equal(fs.readFileSync(saved, "utf8"), ledgerAt("heavy"));
});

for (const restore of ["reload", "resume", "fork"]) {
  test(`E.9/E.4e: ${restore} restores the kept kind; a fresh sized launch can raise the dropped kind again`, async (t) => {
    const { w, a } = await risky(t, ["migration", "guard"]);
    w.state.answer = "lower";
    assert.equal((await call(a, "standard", { scope: { ...scope, risks: ["migration"] } })).details.decision, "lowered");
    await a.down(restore);
    const b = await w.adapter(restore);
    assert.equal((await call(b, "standard")).details.decision, "recorded");
    assert.deepEqual(entry(w).risks, ["guard"]);
    assert.match((await call(b, "trivial")).content[0].text, /\[below_floor\].*`guard`/);
    await b.agentLaunch("builder", "Make a change", { size: { files: ["item.ts"] }, risk: ["migration"] });
    assert.equal(entry(w).tier, "heavy");
    assert.deepEqual(entry(w).risks, ["guard", "migration"]);
  });
}

for (const enabled of [false, true]) {
  test(`E.4e: after release only a fresh launch with sizing enabled re-adds the dropped kind (sizing=${enabled})`, async (t) => {
    const { w, a } = await risky(t, ["migration", "guard"], { config: { ladder: { sizing: { enabled } } }, ceremony: { planReview: false } });
    const sizedRisk = { size: { files: ["item.ts"] }, risk: ["migration"] };
    await a.writeLedger(ledgerAt("heavy"));
    w.state.answer = "approve";
    assert.equal((await a.checkpoint()).decision, "approve");
    const first = await a.agentLaunch("builder", "Make a change", sizedRisk);
    assert.equal(first.blocked, null);
    await a.endRunAs(first.id, "builder", "Completed");
    w.state.answer = "lower";
    assert.equal((await call(a, "standard", { scope: { ...scope, risks: ["migration"] } })).details.decision, "lowered");
    const resumed = await a.agentLaunch("builder", "Continue", { action: "resume", id: `run-${first.id}`, message: "Continue", ...sizedRisk });
    assert.equal(resumed.blocked, null);
    assert.equal(entry(w).tier, "standard");
    assert.deepEqual(entry(w).risks, ["guard"]);
    await a.endRunAs(resumed.id, "builder", "Completed");
    const fresh = await a.agentLaunch("builder", "Make a change", sizedRisk);
    assert.equal(fresh.blocked, null);
    assert.equal(entry(w).tier, enabled ? "heavy" : "standard");
    assert.deepEqual(entry(w).risks, enabled ? ["guard", "migration"] : ["guard"]);
  });
}

test("E.11: scoped trace masks quoted paths, caps scope at 320 and leaves unscoped releases absent", async (t) => {
  const { w, a } = await risky(t);
  w.state.answer = "lower";
  await call(a, "standard", { scope: { what: "rule 'internal/obsolete.txt'", why: scope.why, risks: ["migration"] } });
  await call(a, "heavy", { risk: ["migration"] });
  await call(a, "standard", { scope: { what: "a".repeat(300), why: "b".repeat(180), risks: ["migration"] } });
  await call(a, "trivial");
  const [scoped, long, unscoped] = (await w.traceEvents()).filter((e) => e.event === "triage" && e.decision === "lowered");
  assert.match(String(scoped?.scope), /rule '\[path\]'/);
  assert.equal(String(long?.scope).length, 320);
  assert.doesNotMatch(String(scoped?.scope), /internal\/obsolete\.txt/);
  assert.deepEqual([scoped?.risksBefore, scoped?.risksAfter, scoped?.droppedRisks, scoped?.released], ["migration", "", "migration", "below_floor"]);
  assert.deepEqual([unscoped?.risksBefore, unscoped?.risksAfter], ["", ""]);
  for (const k of ["scope", "droppedRisks", "released"]) assert.ok(!(k in unscoped));
});

test("E.13: scoped-lowering guidance names the owner decision and limits", async (t) => {
  const w = world(t);
  const a = await w.adapter("startup");
  const definition = a.tool("foreman_triage") as unknown as { description: string; parameters: { properties: { scope: unknown } } };
  assert.ok(definition.parameters.properties.scope);
  for (const text of [definition.description, TRIAGE_RULES]) {
    assert.match(text, /call again with `scope`/);
    assert.match(text, /owner decides in a dialog/);
    assert.match(text, /a failure alone is no reason/i);
  }
  const read = (file: string) => fs.readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
  assert.match(applyVariants(read("instructions/foreman.md"), {}), /scope.*owner.*dialog/);
  assert.match(read("docs/ceremony.md"), /`scope`.*keep.*lower/);
  assert.match(read("docs/gates.md"), /\| `triage_changed` \|/);
  assert.match(read("docs/orchestration-design.md"), /unless the owner releases it in a dialog/);
  assert.match(read("design/architecture.md"), /`triage_owner \{decision\}`/);
});
