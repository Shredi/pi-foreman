import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { providerSessions } from "../providersession.ts";
import { build, end, endWith, launch, persisted, pr, settle, setup, traces, worktree, type Rig } from "./_hsrig.ts";
import { patientSpawner } from "./_light-spawner.ts";
import { FAIL_SPEC, writeSpec } from "./_verdict-rig.ts";

const LIMIT = "Codex error: The usage limit has been reached";
const LOGIN = "OAuth session expired and could not be refreshed";
const SAFETY = "This content was flagged for possible cybersecurity risk. If authorized, see support.";
const POLICY = "Invalid prompt: your prompt was flagged as potentially violating our usage policy.";
const noticeType = "pi-foreman-parts-not-done";
const fixture = async (t: Parameters<typeof setup>[0], list: string[], catalog = list, noRepo = false) => {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const f = await setup(t, {
    cfg: { providers: { fake: { review: { model: "fake/review" }, roles: { foreman: { model: "fake/foreman" }, builder: { model: "fake/builder" }, explorer: { model: "fake/explorer", strong: { model: "fake/other-explorer" } }, reviewer: { model: list } } } } },
    ceremony: { highStakes: {}, reviewPerRevision: false }, world: { sent }, noRepo,
  });
  const getAvailable = () => catalog.map((ref) => ({ provider: ref.slice(0, ref.indexOf("/")), id: ref.slice(ref.indexOf("/") + 1) }));
  Object.assign(f.a.ctx.modelRegistry, { getAvailable });
  return { ...f, getAvailable, notices: () => sent.filter((s) => s.message.customType === noticeType) };
};
const review = (a: Rig, extra: Record<string, unknown> = {}) => launch(a, "reviewer", "Review the changes", extra);
const choose = async (a: Rig, expected: string, extra: Record<string, unknown> = {}) => {
  const r = await review(a, extra);
  assert.equal(r.blocked, null);
  assert.equal(r.input.model, expected);
  return r;
};
const jsonl = (file: string, ...records: Record<string, unknown>[]) => fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\r\n") + "\r\n");
const assistant = (errorMessage: string, provider = "openai", model = "gpt-4o", stopReason = "error") => ({ type: "message", message: { role: "assistant", provider, model, stopReason, errorMessage, content: [] as Record<string, unknown>[] } });
const outcome = (a: Rig, id: string, file?: string, more: Record<string, unknown> = {}, agent = "reviewer") => a.endEvent({
  runId: `run-${id}`, agent, success: false, state: "failed", results: [{ agent, sessionFile: file, output: "Report" }], ...more,
});

for (const [label, error, expectedNotice] of [["usage limit", LIMIT, /provider openai.*usage limit/], ["login", LOGIN, /provider openai.*login/], ["safety", SAFETY, /openai\/gpt-4o refused this review for safety/]] as const) {
  test(`routed entry is noted by launch text after ${label}; one quiet notice says what failed`, async (t) => {
    const { a, root, notices } = await fixture(t, ["router/auto:low", "openai-codex/backup"], ["router/auto", "openai-codex/backup"], error !== SAFETY);
    const r = await choose(a, "router/auto:low");
    const file = path.join(root, "child session.jsonl");
    jsonl(file, assistant(error));
    outcome(a, r.id, file);
    outcome(a, r.id, file);
    assert.equal(notices().length, 1);
    assert.match(notices()[0].message.content, expectedNotice);
    assert.deepEqual(notices()[0].options, { triggerTurn: false });
    await choose(a, "openai-codex/backup");
  });
}

test("safety matches a model, not its provider; checkout isolation, and only a verdict of that checkout clears it", async (t) => {
  const { w, a, root } = await fixture(t, ["openai/gpt-4o-2024-08-06", "openai/gpt-4o-2024-11-20", "different/backup"]);
  const other = worktree(w, "other-review");
  const r = await choose(a, "openai/gpt-4o-2024-08-06");
  const file = path.join(root, "child.jsonl");
  jsonl(file, assistant(POLICY, "openai", "gpt-4o-2024-08-06"));
  outcome(a, r.id, file);
  await choose(a, "openai/gpt-4o-2024-11-20");
  await choose(a, "openai/gpt-4o-2024-08-06", { cwd: other });
  await end(a, await launch(a, "reviewer", "[pre-pr] Review", { cwd: other }), "reviewer", "Overall verdict: PASS", other);
  await choose(a, "openai/gpt-4o-2024-11-20");
  await end(a, await launch(a, "reviewer", "[pre-pr] Review"), "reviewer", "Overall verdict: PASS", w.project);
  await choose(a, "openai/gpt-4o-2024-08-06");
});

test("failure of openai skips exact openai siblings but not openai-codex; an in-list named model still wins", async (t) => {
  const { a, root } = await fixture(t, ["openai/gpt-4o", "openai/alternate", "openai-codex/backup"], undefined, true);
  const r = await choose(a, "openai/gpt-4o");
  const file = path.join(root, "child.jsonl");
  jsonl(file, assistant(LIMIT));
  outcome(a, r.id, file);
  await choose(a, "openai-codex/backup");
  const named = await choose(a, "openai/alternate", { model: "openai/alternate", reason: "different perspective" });
  // Completion clears by the provider that actually ran, not the requested model.
  jsonl(file, assistant("", "openai", "alternate", "stop"));
  outcome(a, named.id, file, { success: true, state: "complete" });
  await choose(a, "openai/gpt-4o");
});

test("only the last assistant error is evidence, not prose, tool output, envelope strings, a cut file or an abandoned run", async (t) => {
  const { a, root, notices, w } = await fixture(t, ["openai/gpt-4o", "another/backup"], undefined, true);
  const file = path.join(root, "child.jsonl");
  const run = async (events: Record<string, unknown> = {}, sessionFile: string | undefined = file) => outcome(a, (await choose(a, "openai/gpt-4o")).id, sessionFile, events);
  const clean = assistant(LIMIT, "openai", "gpt-4o", "stop");
  clean.message.content = [{ type: "text", text: `${LIMIT} ${SAFETY}` }];
  jsonl(file, assistant(LIMIT), clean, { type: "message", message: { role: "toolResult", output: `${LIMIT} ${SAFETY}` } });
  await run({ summary: LIMIT, error: LIMIT, results: [{ agent: "reviewer", sessionFile: file, error: LIMIT, output: SAFETY }] });
  await run({ error: POLICY }, path.join(root, "missing.jsonl"));
  assert.equal((await traces(w, "child_policy_block")).length, 1, "old top-level policy marker still records the stop, but adds no skip");
  fs.appendFileSync(file, '{"type":');
  await run();
  for (const text of ["ECONNRESET", "Our servers are currently overloaded", "Agent start timed out"]) {
    jsonl(file, assistant(text));
    await run();
  }
  jsonl(file, assistant(LIMIT));
  await run({ state: "aborted" });
  await run({ state: "stopped" });
  await run({ state: "paused", interrupted: true });
  await run({ results: [{ agent: "reviewer", sessionFile: file, processSignal: "SIGINT" }] });
  await choose(a, "openai/gpt-4o");
  assert.equal(notices().length, 0);
});

test("a run ending in a timeout or signal does not use a previous assistant error as the cause", async (t) => {
  const { a, root, notices } = await fixture(t, ["openai/gpt-4o", "other/backup"], undefined, true);
  const file = path.join(root, "child.jsonl");
  jsonl(file, assistant(LIMIT));
  for (const flags of [{ timedOut: true }, { processSignal: "SIGINT" }]) {
    for (const step of [false, true]) {
      const picked = await choose(a, "openai/gpt-4o");
      outcome(a, picked.id, file, step ? { results: [{ agent: "reviewer", sessionFile: file, ...flags }] } : flags);
      assert.equal(notices().length, 0, JSON.stringify({ flags, step }));
    }
  }
  await choose(a, "openai/gpt-4o");
});

test("the bounded evidence tail finds a complete assistant record with LF or CRLF and ignores a partial boundary line", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-tail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "bounded.jsonl");
  const envelope = { results: [{ agent: "reviewer", sessionFile: file }] };
  const error = JSON.stringify(assistant(LIMIT));
  for (const eol of ["\n", "\r\n"]) {
    const tool = JSON.stringify({ type: "message", message: { role: "toolResult", text: "é".repeat(140 * 1024) } });
    fs.writeFileSync(file, [tool, error, ""].join(eol));
    assert.equal(providerSessions(envelope)[0]?.error, LIMIT, JSON.stringify(eol));
    fs.writeFileSync(file, [error, tool, ""].join(eol));
    assert.deepEqual(providerSessions(envelope), [], "error located before the tail");
    const padded = " ".repeat(256 * 1024 - Buffer.byteLength(error + eol));
    fs.writeFileSync(file, `not a complete JSON record: ${padded}${error}${eol}`);
    assert.deepEqual(providerSessions(envelope), [], "a parseable suffix of the cut boundary is not a record");
    // The assistant line starts right at the tail boundary, followed by a blank line.
    fs.writeFileSync(file, [tool, error, padded.slice(eol.length), ""].join(eol));
    assert.equal(providerSessions(envelope)[0]?.error, LIMIT, "a complete record at the boundary");
  }
});

test("a changed live reviewer list clears failure notes; rollout after a headless reload starts empty", async (t) => {
  const { a, w, root } = await fixture(t, ["openai/gpt-4o", "another/backup"], undefined, true);
  const file = path.join(root, "child.jsonl");
  jsonl(file, assistant(LIMIT));
  outcome(a, (await choose(a, "openai/gpt-4o")).id, file);
  await choose(a, "another/backup");
  const config = path.join(root, "agent", "foreman.json");
  const before = fs.readFileSync(config, "utf8");
  fs.writeFileSync(config, before.replace('"another/backup"', '"another/new-backup"'));
  const first = await choose(a, "openai/gpt-4o");
  outcome(a, first.id, file);
  await choose(a, "another/new-backup");
  await a.down();
  await choose(await w.adapter("reload"), "openai/gpt-4o");
});

test("a duplicate failure event after a list edit does not re-add the failure or its notice", async (t) => {
  const { a, root, notices } = await fixture(t, ["openai/gpt-4o", "other/backup"], undefined, true);
  const file = path.join(root, "child.jsonl");
  jsonl(file, assistant(LIMIT));
  const failed = await choose(a, "openai/gpt-4o");
  outcome(a, failed.id, file);
  await choose(a, "other/backup");
  const config = path.join(root, "agent", "foreman.json");
  fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace('"other/backup"', '"other/new-backup"'));
  await choose(a, "openai/gpt-4o");
  outcome(a, failed.id, file);
  assert.equal(notices().length, 1);
  await choose(a, "openai/gpt-4o");
});

const repeatFixture = async (t: Parameters<typeof setup>[0], task: string, noRepo = false) => {
  const f = await fixture(t, ["router/auto", "openai/gpt-4o", "openai/sibling", "other/backup"], undefined, noRepo);
  // Keep the reviewed directory distinct from the project: provider outages apply in both.
  const cwd = noRepo ? path.join(f.root, "reviewed") : worktree(f.w, "reviewed", true);
  if (noRepo) fs.mkdirSync(cwd);
  if (task.startsWith("[high-stakes]")) await build(f.a, {}, cwd);
  const start = (rig: Rig) => launch(rig, "reviewer", task, { cwd });
  const first = await start(f.a);
  assert.equal(first.blocked, null);
  assert.equal(first.input.model, "router/auto");
  return { ...f, cwd, start, first };
};
const resumeRun = (rig: Rig, id: string) => launch(rig, "reviewer", "Continue", { action: "resume", id: `run-${id}` });

for (const task of ["Review item 1", "[pre-pr] Review the branch"]) {
  test(`${task}: a reload refuses the resume of the run`, async (t) => {
    const { a, w, getAvailable, notices, start, first } = await repeatFixture(t, task, true);
    outcome(a, first.id);
    await a.down();
    const rig = await w.adapter("reload");
    Object.assign(rig.ctx.modelRegistry, { getAvailable });
    const r = await resumeRun(rig, first.id);
    assert.match(r.blocked ?? "", /was not launched by this session; launch a fresh <role> instead/);
    assert.equal(notices().length, 0);
    assert.equal((await start(rig)).input.model, "router/auto");
  });
}

for (const task of ["Review item 1", "[pre-pr] Review the branch", "[high-stakes] Review the branch"]) {
  for (const [label, error, next] of [["safety", SAFETY, "openai/sibling"], ["usage limit", LIMIT, "other/backup"], ["login", LOGIN, "other/backup"]]) {
    const highStakes = task.startsWith("[high-stakes]");
    const ending = highStakes ? "before and after reload" : "in process";
    test(`${task}: a ${label} failure on a repeated resume moves the next pick, ${ending}`, async (t) => {
      for (const reload of highStakes ? [false, true] : [false]) {
        const { a, w, root, getAvailable, notices, start, first } = await repeatFixture(t, task, !highStakes && label !== "safety");
        const failed = async (rig: Rig, id: string, file?: string, flags?: Record<string, unknown>) => {
          outcome(rig, id, file, flags);
          if (highStakes) await persisted(w, (hs) => hs?.incomplete?.runId === `run-${id}`);
        };
        await failed(a, first.id);
        if (reload) await a.down();
        const rig = reload ? await w.adapter("reload") : a;
        Object.assign(rig.ctx.modelRegistry, { getAvailable });
        const resume = async (id: string) => {
          const r = await resumeRun(rig, id);
          assert.equal(r.blocked, null, `reload=${reload}: ${r.blocked}`);
          return r;
        };
        const file = path.join(root, "resumed-child.jsonl");
        jsonl(file, assistant(error));
        let target = first.id;
        for (const flags of [{ state: "stopped" }, { state: "aborted" }, { timedOut: true }]) {
          target = (await resume(target)).id;
          await failed(rig, target, file, flags);
          assert.equal(notices().length, 0, `abandoned resume, reload=${reload}: ${JSON.stringify(flags)}`);
        }
        const resumed = await resume(target);
        await failed(rig, resumed.id, file);
        assert.equal(notices().length, 1, `resumed failure, reload=${reload}`);
        const fresh = await start(rig);
        assert.equal(fresh.blocked, null);
        assert.equal(fresh.input.model, next, `reload=${reload}`);
        // Safety notes apply only to the reviewed checkout; outage notes apply to the session.
        await choose(rig, label === "safety" ? "router/auto" : next);
      }
    });
  }
}

for (const [label, error, next] of [["safety", SAFETY, "openai/sibling"], ["usage limit", LIMIT, "other/backup"], ["login", LOGIN, "other/backup"]] as const) {
  test(`an item review's ${label} on resume moves the pick in process, not through an old route without a checkout`, async (t) => {
    const { a, w, root, getAvailable, notices } = await fixture(t, ["router/auto", "openai/gpt-4o", "openai/sibling", "other/backup"], undefined, error !== SAFETY);
    const first = await choose(a, "router/auto");
    outcome(a, first.id);
    const resume = (rig: Rig) => launch(rig, "reviewer", "Continue", { action: "resume", id: `run-${first.id}` });
    const resumed = await resume(a);
    assert.equal(resumed.blocked, null);
    const file = path.join(root, "resumed-child.jsonl");
    jsonl(file, assistant(error));
    outcome(a, resumed.id, file);
    assert.equal(notices().length, 1);
    await choose(a, next);
    await a.down();
    let rewritten = 0;
    for (const e of w.entries.filter((e) => e.customType === "pi-foreman-ledger-route")) {
      const route = e.data as { run: string; review?: { reviewer?: { model: string } } };
      if (route.run === `run-${first.id}` && route.review) {
        route.review.reviewer = { model: "router/auto" };
        rewritten++;
      }
    }
    assert.ok(rewritten > 0, "the old route was rewritten");
    const b = await w.adapter("reload");
    Object.assign(b.ctx.modelRegistry, { getAvailable });
    assert.match((await resume(b)).blocked ?? "", /was not launched by this session; launch a fresh <role> instead/);
    await choose(b, "router/auto");
  });
}

test("a pre-PR resume records its checkout and occasion in process, and reload refuses it", async (t) => {
  const { a, w, getAvailable } = await fixture(t, ["openai/gpt-4o", "other/backup"]);
  const cwd = worktree(w, "reviewed", true);
  const first = await launch(a, "reviewer", "[pre-pr] Review the branch", { cwd });
  assert.equal(first.blocked, null);
  outcome(a, first.id);
  const resume = (rig: Rig) => launch(rig, "reviewer", "Continue", { action: "resume", id: `run-${first.id}` });
  const resumed = await resume(a);
  assert.equal(resumed.blocked, null);
  assert.ok(writeSpec(first.input, { verdict: "pass" }));
  await endWith(a, { ...resumed, task: "[pre-pr] Review the branch" }, "reviewer", "Overall verdict: PASS", () => {
    outcome(a, resumed.id, undefined, { success: true, state: "complete", results: [{ agent: "reviewer", success: true, status: "completed", cwd }] });
  });
  const state = w.ceremonyEntries().at(-1)?.data as { reviews?: { run: string; occasion: string; cwd: string }[] } | undefined;
  const record = state?.reviews?.find((r) => r.run === `run-${resumed.id}`);
  assert.equal(record?.occasion, "pre-pr");
  assert.equal(record?.cwd, fs.realpathSync.native(cwd));
  await a.down();
  const b = await w.adapter("reload");
  Object.assign(b.ctx.modelRegistry, { getAvailable });
  assert.match((await resume(b)).blocked ?? "", /was not launched by this session; launch a fresh <role> instead/);
});

for (const siblingPass of [false, true]) for (const kind of ["FAIL", "usage limit"] as const) {
  test(`high-stakes resume after reload keeps its ${kind} when ${siblingPass ? "a sibling passes during launch" : "no sibling intervenes"}`, async (t) => {
    const { a, w, root, getAvailable, notices } = await fixture(t, ["router/auto", "other/backup"]);
    const cwd = w.project;
    const sibling = siblingPass ? worktree(w, "sibling", true) : undefined;
    await build(a, {}, cwd);
    if (sibling) await build(a, {}, sibling);
    const first = await launch(a, "reviewer", "[high-stakes] A", { cwd });
    assert.equal(first.blocked, null);
    outcome(a, first.id);
    await persisted(w, (hs) => hs?.incomplete?.runId === `run-${first.id}`);
    await a.down();
    const b = await w.adapter("reload");
    Object.assign(b.ctx.modelRegistry, { getAvailable });
    const other = sibling ? await launch(b, "reviewer", "[high-stakes] B", { cwd: sibling, model: "other/backup", reason: "different checkout" }) : null;
    if (other) {
      assert.equal(other.blocked, null);
      assert.equal(other.input.model, "other/backup");
    }
    const input = { action: "resume", id: `run-${first.id}`, message: "Continue" };
    const call = { toolName: "subagent", toolCallId: "resume-a", input };
    await b.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id: call.toolCallId, name: call.toolName, arguments: input }] } });
    assert.equal(await b.fire("tool_call", call), undefined);
    if (other) {
      await end(b, other, "reviewer", "Overall verdict: PASS", sibling);
      await persisted(w, (hs) => hs?.runs?.some((r: { cwd: string; verdict: string }) => r.cwd === sibling && r.verdict === "pass") && !hs.incomplete);
    }
    await b.fire("tool_result", { ...call, isError: false, details: { runId: "run-resume-a" }, content: [{ type: "text", text: "started" }] });
    if (kind === "FAIL") {
      assert.ok(writeSpec(first.input, FAIL_SPEC));
      outcome(b, "resume-a", undefined, { success: true, state: "complete", results: [{ agent: "reviewer", cwd, success: true, status: "completed" }] });
      const finish = await settle(b);
      const hs = (w.ceremonyEntries().at(-1)?.data as { highStakes?: { runs?: { cwd: string; verdict: string }[]; runIds?: { id: string; model?: string; cwd: string }[] } } | undefined)?.highStakes;
      assert.deepEqual(hs?.runs?.map(({ cwd, verdict }) => [cwd, verdict]), [...(siblingPass ? [[sibling, "pass"]] : []), [cwd, "fail"]]);
      assert.equal(hs?.runIds?.find((r) => r.id === "run-resume-a")?.model, "router/auto");
      assert.match(await pr(b), /\[pr_refused:high_stakes_failed\]/);
      assert.match(finish, /high-stakes.*(?:FAIL|findings)/i);
    } else {
      const file = path.join(root, "resumed-child.jsonl");
      jsonl(file, assistant(LIMIT));
      outcome(b, "resume-a", file);
      await persisted(w, (hs) => hs?.incomplete?.runId === "run-resume-a" && hs.incomplete.model === "router/auto" && hs.incomplete.cwd === cwd);
      assert.match(notices().at(-1)?.message.content ?? "", /provider openai.*usage limit/);
      await choose(b, "other/backup");
    }
  });
}

test("a high-stakes resume refused by a later guard leaves no admission snapshot", async (t) => {
  let refuse = false;
  const spawn = patientSpawner();
  const { a, w } = await setup(t, { realGit: true, world: { spawner: (...args: Parameters<typeof spawn>) => {
    if (refuse && args[1].some((a) => a.endsWith("ledger_guard_spawn.py"))) return Promise.resolve({ code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "fixture later guard" } }), stderr: "", timedOut: false });
    return spawn(...args);
  } } });
  await build(a, {}, w.project);
  const first = await launch(a, "reviewer", "[high-stakes] Review");
  assert.equal(first.blocked, null);
  outcome(a, first.id);
  await persisted(w, (hs) => hs?.incomplete?.runId === `run-${first.id}`);
  await a.down();
  const b = await w.adapter("reload");
  refuse = true;
  const refused = await launch(b, "reviewer", "Continue", { action: "resume", id: `run-${first.id}` });
  assert.match(refused.blocked ?? "", /fixture later guard/);
  refuse = false;
  // Probe stale per-call bookkeeping: a blocked call never produces a result in Pi.
  await b.fire("tool_result", { toolName: "subagent", toolCallId: refused.id, input: refused.input, isError: false, details: { runId: "unexpected" }, content: [{ type: "text", text: "started" }] });
  const unexpected = await launch(b, "reviewer", "Continue", { action: "resume", id: "unexpected" });
  assert.match(unexpected.blocked ?? "", /was not launched by this session/);
  assert.equal((await launch(b, "reviewer", "Continue", { action: "resume", id: `run-${first.id}` })).blocked, null);
});

test("a high-stakes verdict after resume and reload clears new safety notes in its checkout", async (t) => {
  const { a, w, root, getAvailable } = await fixture(t, ["openai/gpt-4o", "other/backup"]);
  await build(a, {}, w.project);
  const first = await launch(a, "reviewer", "[high-stakes] Review the branch", { model: "other/backup", reason: "use the alternate" });
  assert.equal(first.blocked, null);
  outcome(a, first.id);
  await persisted(w, (hs) => hs?.incomplete?.runId === `run-${first.id}`);
  await a.down();
  const b = await w.adapter("reload");
  Object.assign(b.ctx.modelRegistry, { getAvailable });
  const file = path.join(root, "child.jsonl");
  jsonl(file, assistant(SAFETY));
  outcome(b, (await choose(b, "openai/gpt-4o")).id, file);
  await choose(b, "other/backup");
  const resumed = await launch(b, "reviewer", "Continue", { action: "resume", id: `run-${first.id}` });
  assert.equal(resumed.blocked, null);
  assert.ok(writeSpec(first.input, { verdict: "pass" }));
  await endWith(b, { ...resumed, task: "[high-stakes] Review the branch" }, "reviewer", "Overall verdict: PASS", () => {
    outcome(b, resumed.id, undefined, { success: true, state: "complete", results: [{ agent: "reviewer", success: true, status: "completed", cwd: w.project }] });
  });
  await choose(b, "openai/gpt-4o");
});

test("a high-stakes safety refusal stays incomplete; a fresh allowed model uses no extra pass", async (t) => {
  const { w, a, root } = await fixture(t, ["openai/gpt-4o", "other/backup"]);
  await build(a, {}, w.project);
  const start = () => launch(a, "reviewer", "[high-stakes] Review the branch");
  const first = await start();
  assert.equal(first.input.model, "openai/gpt-4o");
  const file = path.join(root, "child.jsonl");
  jsonl(file, assistant(SAFETY));
  outcome(a, first.id, file);
  await persisted(w, (hs) => hs?.incomplete?.runId === `run-${first.id}`);
  const next = await start();
  assert.equal(next.blocked, null);
  assert.equal(next.input.model, "other/backup");
  await end(a, next, "reviewer", "Overall verdict: PASS", w.project);
  assert.deepEqual((await traces(w, "review_high_stakes")).map((e) => e.count), [1]);
});

test("a safety record alone retains the policy stop for a builder or explorer", async (t) => {
  const { a, root, w, notices } = await fixture(t, ["openai/gpt-4o"], undefined, true);
  const file = path.join(root, "child.jsonl");
  jsonl(file, assistant(SAFETY));
  for (const role of ["builder", "explorer"]) {
    const r = await launch(a, role, "Inspect locally");
    assert.equal(r.blocked, null);
    outcome(a, r.id, file, { summary: "STATUS: stuck", results: [{ agent: role, sessionFile: file }] }, role);
  }
  assert.deepEqual((await traces(w, "child_policy_block")).map((e) => e.role), ["builder", "explorer"]);
  assert.equal(notices().length, 0);
});
