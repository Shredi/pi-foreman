import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { runEndOf } from "../launchwait.ts";
import { DIRTY_BASE_ENTRY } from "../planstate.ts";
import { providerSessions } from "../providersession.ts";
import { launch, setup, tick, worktree, type Rig } from "./_hsrig.ts";
import { rmTestTmp } from "./_tmpbase.ts";

const FLAGGED = "Codex error: This content was flagged for possible cybersecurity risk.";
const TYPE = "pi-foreman-content-stop";
const PARTS = "pi-foreman-parts-not-done";
const failed = (runId: string, agent = "builder", extra: Record<string, unknown> = {}) => ({ runId, agent, success: false, ...extra });
const error = (root: string, fields: Record<string, unknown>, file = "helper.jsonl") => {
  const sessionFile = path.join(root, file);
  fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "message", message: { role: "assistant", provider: "fake", model: "helper", stopReason: "error", ...fields } })}\n`);
  return sessionFile;
};

for (const code of ["refusal", "sensitive", "incomplete.content_filter", "content_filtered", "guardrail_intervened", "SAFETY", "prohibited_content", "blocklist", "spii", "model_armor"]) {
  test(`session stop code ${code} counts without a matching error message`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-content-code-"));
    t.after(() => rmTestTmp(root));
    const sessionFile = error(root, { rawStopReason: code, ...(code === "refusal" ? { errorMessage: "Stopped without an explanation" } : {}) });
    const event = failed("r", "builder", { results: [{ sessionFile }] });
    const evidence = providerSessions(event);
    assert.equal(evidence[0]?.contentStop, true);
    assert.equal(evidence[0]?.error, code === "refusal" ? "Stopped without an explanation" : null);
    assert.equal(runEndOf(event, evidence)?.policyBlock, true);
  });
}

test("a foreground completion carries its session file directly", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-content-foreground-"));
  t.after(() => rmTestTmp(root));
  const sessionFile = error(root, { rawStopReason: "refusal" });
  const event = failed("r", "builder", { source: "foreground", sessionFile });
  assert.equal(runEndOf(event, providerSessions(event))?.policyBlock, true);
});

test("other codes suppress phrase fallback; missing codes still allow it in mixed evidence", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-content-fallback-"));
  t.after(() => rmTestTmp(root));
  const coded = { sessionFile: error(root, { rawStopReason: "server_error", errorMessage: FLAGGED }, "coded.jsonl"), error: FLAGGED };
  const uncoded = { sessionFile: error(root, { errorMessage: "generic error" }, "uncoded.jsonl") };
  const uncodedPhrase = { sessionFile: error(root, { errorMessage: FLAGGED }, "phrase.jsonl") };
  const event = failed("r", "builder", { error: FLAGGED, results: [coded] });
  const evidence = providerSessions(event);
  assert.equal(evidence[0]?.contentStop, false);
  assert.equal(runEndOf(event, evidence)?.policyBlock, undefined, "all evidence is coded, so neither envelope error can override the code");
  for (const [extra, expected] of [
    [{ results: [coded, uncoded] }, true],
    [{ error: FLAGGED, results: [{ sessionFile: coded.sessionFile }, uncoded] }, true],
    [{ results: [{ sessionFile: coded.sessionFile }, uncodedPhrase] }, true],
    [{ results: [{ sessionFile: coded.sessionFile }, uncoded] }, undefined],
  ] as const) {
    const run = failed("mixed", "builder", extra);
    const sessions = providerSessions(run);
    assert.equal(sessions[1]?.contentStop, undefined);
    assert.equal(runEndOf(run, sessions)?.policyBlock, expected);
  }
});

test("a non-error stop or incomplete evidence gives no code; a completed run stays unmarked", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-content-evidence-"));
  t.after(() => rmTestTmp(root));
  for (const fields of [{ stopReason: "stop" }, { provider: "" }, { model: "" }]) {
    const run = failed("r", "builder", { results: [{ sessionFile: error(root, { rawStopReason: "safety", ...fields }) }] });
    const sessions = providerSessions(run);
    assert.equal(sessions[0]?.contentStop, undefined);
    if (!("stopReason" in fields)) assert.deepEqual(sessions, []);
    assert.equal(runEndOf(run, sessions)?.policyBlock, undefined);
  }
  const run = { runId: "done", agent: "builder", success: true, error: FLAGGED, results: [{ sessionFile: error(root, { rawStopReason: "refusal" }) }] };
  const sessions = providerSessions(run);
  assert.equal(sessions[0]?.contentStop, true);
  assert.equal(runEndOf(run, sessions)?.policyBlock, undefined);
  fs.appendFileSync(run.results[0].sessionFile, '{"type":');
  assert.deepEqual(providerSessions(run), []);
  fs.rmSync(run.results[0].sessionFile);
  assert.deepEqual(providerSessions(run), []);
});

async function fixture(t: Parameters<typeof setup>[0], opts: Parameters<typeof setup>[1] = {}) {
  const sent: { message: { customType: string; content: string }; options: unknown }[] = [];
  const f = await setup(t, { ...opts, world: { ...opts.world, sent } });
  const notes = () => sent.filter((s) => s.message.customType === TYPE);
  const text = () => notes().map((s) => s.message.content);
  const followUp = async () => {
    const end = Date.now() + 10_000;
    while (notes().length < 2 && Date.now() < end) await tick(25);
    assert.equal(notes().length, 2);
    assert.deepEqual(notes()[1].options, { triggerTurn: false });
    return text()[1];
  };
  const start = async (role = "builder", extra: Record<string, unknown> = {}, a = f.a) => {
    const r = await launch(a, role, "Work on the widget", { cwd: f.w.project, ...extra });
    assert.equal(r.blocked, null, String(r.blocked));
    return `run-${r.id}`;
  };
  return { ...f, sent, notes, text, followUp, start };
}

test("a detached builder's provider phrase sends the quiet content stop before the parts notice", async (t) => {
  const { a, root, start, sent, notes, followUp } = await fixture(t);
  const runId = await start("builder", { parts: 1 });
  const sessionFile = error(root, { errorMessage: FLAGGED });
  a.endEvent(failed(runId, "builder", { results: [{ sessionFile }] }));
  assert.deepEqual(sent.filter((m) => [TYPE, PARTS].includes(m.message.customType)).map((m) => m.message.customType), [TYPE, PARTS]);
  assert.deepEqual(notes()[0].options, { triggerTurn: false });
  assert.match(notes()[0].message.content, /\(builder\).*content stop, fake\/helper.*does not climb.*Ask your parent session, or the user/);
  assert.match(await followUp(), /left no uncommitted changes/);
});

test("explorer stop uses the restored route and cleans the provider and model; no builder follow-up", async (t) => {
  const { a, w, start, root, text } = await fixture(t);
  const runId = await start("explorer");
  assert.ok(w.entries.some((e) => e.customType === "pi-foreman-ledger-route" && (e.data as { run: string }).run === runId));
  await a.down("reload");
  const reloaded = await w.adapter("reload");
  const sessionFile = error(root, { rawStopReason: "refusal", provider: "fake\nname", model: `model\u0000${"m".repeat(500)}` });
  reloaded.endEvent(failed(runId, "explorer", { results: [{ sessionFile }] }));
  await tick();
  assert.equal(text().length, 1);
  assert.match(text()[0], /\(explorer\).*content stop, fake name\/model m{153}…\)/);
  assert.doesNotMatch(text()[0], /[\n\u0000]/);
});

test("a child session sends no content stop notice", async (t) => {
  const { w, root, text } = await fixture(t);
  const child = await w.adapter("startup", { independent: true, roleChild: true });
  const sessionFile = error(root, { rawStopReason: "safety" });
  child.endEvent(failed("r-child", "explorer", { source: "foreground", sessionId: child.ctx.sessionManager.getSessionId(), sessionFile }));
  await tick();
  assert.deepEqual(text(), []);
});

test("model prose in the result and assistant output is not provider evidence", async (t) => {
  const { a, root, w, start, text } = await fixture(t);
  const runId = await start();
  const sessionFile = error(root, { stopReason: "stop", content: [{ type: "text", text: FLAGGED }] });
  a.endEvent(failed(runId, "builder", { summary: FLAGGED, output: FLAGGED, results: [{ sessionFile, output: FLAGGED, summary: FLAGGED }] }));
  const events = await w.traceEvents();
  assert.ok(events.some((e) => e.event === "role_result" && e.runId === runId));
  assert.ok(!events.some((e) => e.event === "child_policy_block"));
  assert.deepEqual(text(), []);
});

test("reviewer code-only refusal keeps its own safety notice and skip, not the general stop notice", async (t) => {
  const list = ["fake/primary", "fake/backup"];
  const { a, root, sent, text } = await fixture(t, { cfg: { providers: { fake: { review: { model: "m" }, roles: { reviewer: { model: list } } } } } });
  Object.assign(a.ctx.modelRegistry, { getAvailable: () => list.map((m) => ({ provider: "fake", id: m.split("/")[1] })) });
  const first = await launch(a, "reviewer", "Review the changes");
  assert.equal(first.blocked, null);
  assert.equal(first.input.model, list[0]);
  const sessionFile = error(root, { rawStopReason: "refusal", model: "primary" });
  a.endEvent(failed(`run-${first.id}`, "reviewer", { results: [{ agent: "reviewer", sessionFile }] }));
  const safety = sent.filter((s) => s.message.customType === PARTS);
  assert.equal(safety.length, 1);
  assert.match(safety[0].message.content, /fake\/primary refused this review for safety/);
  assert.deepEqual(safety[0].options, { triggerTurn: false });
  assert.equal((await launch(a, "reviewer", "Review the changes")).input.model, list[1]);
  assert.deepEqual(text(), []);
});

async function launchGroup(a: Rig, cwds: string[]) {
  const id = "group";
  const input = { tasks: cwds.map((cwd) => ({ agent: "builder", cwd, task: "Build the widget" })) };
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const call = { toolName: "subagent", toolCallId: id, input };
  assert.equal(await a.fire("tool_call", call), undefined);
  await a.fire("tool_result", { ...call, details: { runId: id }, content: [{ type: "text", text: "started" }], isError: false });
  return id;
}

test("tasks run: dirty follow-up after reload names each checkout, excludes unchanged baseline and caps at 20 names", async (t) => {
  const write = (dir: string, name: string, content = "before\n") => fs.writeFileSync(path.join(dir, name), content);
  const { a, w, root, text, followUp } = await fixture(t, { before: (dir) => { write(dir, "unchanged.txt"); write(dir, "changed.txt"); } });
  const other = worktree(w, "second-checkout");
  w.state.answer = "allow once";
  const runId = await launchGroup(a, [w.project, other]);
  write(w.project, "changed.txt", "after\n");
  for (let n = 1; n <= 21; n++) write(w.project, `new-${String(n).padStart(2, "0")}.txt`);
  await a.down("reload");
  const reloaded = await w.adapter("reload");
  const results = ["first", "second"].map((model) => ({ agent: "builder", sessionFile: error(root, { rawStopReason: "refusal", model }, `${model}.jsonl`) }));
  reloaded.endEvent(failed(runId, "builder", { mode: "parallel", results }));
  assert.equal(text().length, 1, "no git follow-up before the rest of the synchronous handler");
  assert.match(text()[0], /fake\/first and 1 more/);
  const reported = await followUp();
  assert.match(reported, /changed\.txt/);
  assert.doesNotMatch(reported, /unchanged\.txt/);
  assert.equal((reported.match(/new-\d\d\.txt/g) ?? []).length, 19);
  assert.match(reported, /\(\+2 more\)/);
  assert.match(reported, /before the run/);
  assert.ok(reported.includes(`left no uncommitted changes in ${other}`));
});

for (const state of ["legacy", "missing entry", "paths null", "no route", "git failure"] as const) {
  test(`dirty follow-up: ${state}`, async (t) => {
    const { a, w, start, followUp } = await fixture(t, { before: (dir) => fs.writeFileSync(path.join(dir, "already-dirty.txt"), "before\n") });
    const runId = await start();
    await a.down("reload");
    if (state === "legacy") {
      for (let i = w.entries.length - 1; i >= 0; i--) if (w.entries[i].customType === DIRTY_BASE_ENTRY) w.entries.splice(i, 1);
    } else if (state === "missing entry" || state === "paths null") {
      const base = w.entries.findLast((e) => e.customType === DIRTY_BASE_ENTRY)?.data as { map: Record<string, { paths: unknown }> };
      if (state === "missing entry") base.map = {};
      else for (const entry of Object.values(base.map)) entry.paths = null;
    } else if (state === "no route") {
      const route = w.entries.findLast((e) => e.customType === "pi-foreman-ledger-route")?.data as { builders?: unknown };
      delete route.builders;
    }
    const reloaded = await w.adapter("reload");
    if (state === "git failure") fs.renameSync(path.join(w.project, ".git"), path.join(w.project, ".unusable-git"));
    reloaded.endEvent(failed(runId, "builder", { error: FLAGGED }));
    const text = await followUp();
    if (state === "git failure" || state === "no route") assert.match(text, /changes.*could not be read/);
    else {
      assert.match(text, /already-dirty\.txt/);
      assert.match(text, /before the run is not known/);
    }
  });
}
