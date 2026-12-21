import assert from "node:assert/strict";
import { test } from "node:test";
import { latestCeremonyState } from "../planstate.ts";
import { readConsumed, readItemsSidecar } from "../verdict.ts";
import { build, commitIn, endRecord, launch, pr, setup, worktree, type Rig, type World } from "./_hsrig.ts";
import { bindingOf, type RecSpec } from "./_verdict-rig.ts";

const fail = (text: string): RecSpec => ({ verdict: "fail", findings: [{ kind: "defect", file: "src/x.ts", line: 9, text }] });
const prePr = "[pre-pr] review the branch";
const saved = (w: World) => latestCeremonyState(w.ceremonyEntries());

async function start(a: Rig, cwd: string, task = prePr, items?: number[]) {
  const r = await launch(a, "reviewer", task, { cwd, ...(items ? { items } : {}) });
  assert.equal(r.blocked, null);
  return r;
}

async function failReview(a: Rig, cwd: string, text: string) {
  await endRecord(a, await start(a, cwd), "reviewer", fail(text), cwd);
}

async function afterLaunch(w: World, a: Rig, reload: boolean): Promise<Rig> {
  if (!reload) return a;
  await a.down("reload");
  return w.adapter("reload");
}

const endEvent = (a: Rig, runId: string, status = "completed", cwd?: string) => a.endEvent({ runId, agent: "reviewer", status, success: status === "completed", results: [{ agent: "reviewer", status, success: status === "completed", cwd, output: "see record" }] });
const notice = (a: Rig, runId: string) => a.fire("message_end", { message: { role: "custom", customType: "subagent-notify", content: `Background task completed: **reviewer**\n\nsee the record\n\nRetention-managed async directory: /x/async/${runId}\n` } });
const builder = async (a: Rig, cwd: string) => (await launch(a, "builder", "fix the work", { cwd, size: { files: ["src/x.ts"] } })).blocked ?? "";
async function answers(a: Rig) {
  const r = await a.tool("foreman_ledger")!.execute("tool", { action: "status" }, undefined, undefined, a.ctx) as { content: { text: string }[] };
  return r.content.map(({ text }) => text).join("\n").split("open review answers").at(-1) ?? "";
}

for (const reload of [false, true]) {
  const mode = reload ? "with reload" : "without reload";
  test(`second primary FAIL stops its checkout exactly once ${mode}`, async (t) => {
    const { w, a } = await setup(t);
    const cwd = worktree(w, "sibling", true);
    await failReview(a, cwd, "first");
    const second = await start(a, cwd);
    const b = await afterLaunch(w, a, reload);
    assert.ok(a.record(second.id, fail("second")));
    const run = `run-${second.id}`;
    // A reattached completion can omit cwd; the restored route must still name the sibling.
    await endEvent(b, run, "completed", reload ? undefined : cwd);
    await notice(b, run);
    assert.match(await builder(b, cwd), /\[review_loop\][\s\S]*second/);
    await endEvent(b, run, "completed", cwd);
    assert.equal(await builder(b, w.project), "");
    assert.equal(saved(w)?.capCount?.[cwd], 2);
    assert.deepEqual(saved(w)?.reviews.filter((r) => r.run === run).map((r) => r.occasion), ["pre-pr"]);
    const c = await afterLaunch(w, b, true);
    await endEvent(c, run);
    await notice(c, run);
    assert.equal(saved(w)?.capCount?.[cwd], 2, "a replay after another reload did not count again");
    assert.equal(saved(w)?.reviews.filter((r) => r.run === run).length, 1);
  });

  test(`scoped resumed PASS clears the stop's answers ${mode}`, async (t) => {
    const { w, a } = await setup(t, { noOwner: true, ceremony: { reviewPerRevision: false } });
    const cwd = w.project;
    await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 2. second\n- [ ] 4. fourth\n");
    async function failItem(note: string) {
      const r = await start(a, cwd, "review the revision", [2, 4]);
      await endRecord(a, r, "reviewer", { verdict: "fail", items: [{ id: 2, result: "fail", note }, { id: 4, result: "open" }] }, cwd);
      return r;
    }
    await failItem("first choice");
    const old = await failItem("old choice");
    assert.match(await answers(a), /old choice/);
    const binding = bindingOf(a.inputOf(old.id));
    assert.ok(binding?.verdictDir);
    const id = "scoped-resume";
    const run = `run-${id}`;
    const input = { action: "resume", id: `run-${old.id}`, message: "Review the corrections." };
    await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
    assert.equal(await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input }), undefined);
    const receipt = await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: run }, content: [{ type: "text", text: "started" }], isError: false }) as { content: { text: string }[] };
    const scope = "Your items for this resumed review: 2.";
    assert.ok(input.message.includes(scope));
    assert.ok(receipt.content.some(({ text }) => text.includes(scope)));
    assert.deepEqual(readItemsSidecar(binding.verdictDir), [2]);
    const b = await afterLaunch(w, a, reload);
    assert.ok(a.record(old.id, { verdict: "pass", items: [{ id: 2, result: "pass" }] }));
    await endEvent(b, run);
    await notice(b, run);
    const consumed = readConsumed(binding.verdictDir, run, binding.launchId, [2]);
    assert.ok(consumed && "record" in consumed);
    assert.equal(consumed.record.verdict, "pass");
    const open = await answers(b);
    assert.match(open, /stopped, last review passed/);
    assert.doesNotMatch(open, /old choice/);
    assert.match(await builder(b, cwd), /last review passed.*owner message/i);
    await b.ownerPrompt();
    assert.match(await answers(b), /none/);
    await failReview(b, cwd, "first since PASS");
    assert.equal(await builder(b, cwd), "");
  });

  test(`in-flight replacement FAIL replaces the old answers ${mode}`, async (t) => {
    const { w, a } = await setup(t);
    const cwd = w.project;
    const pending = await start(a, cwd);
    await failReview(a, cwd, "first");
    await failReview(a, cwd, "old choice");
    assert.match(await answers(a), /old choice/);
    const b = await afterLaunch(w, a, reload);
    assert.ok(a.record(pending.id, fail("new choice")));
    await endEvent(b, `run-${pending.id}`);
    await notice(b, `run-${pending.id}`);
    const open = await answers(b);
    assert.match(open, /new choice/);
    assert.doesNotMatch(open, /old choice/);
    assert.equal(saved(w)?.capCount?.[cwd], 3);
  });

  test(`high-stakes FAIL counts once, then an ordinary FAIL stops ${mode}`, async (t) => {
    const { w, a } = await setup(t);
    const cwd = worktree(w, "stakes", true);
    commitIn(cwd, "src/x.ts");
    await build(a, { risk: ["design"], size: { files: ["src/x.ts"] } }, cwd);
    const hs = await start(a, cwd, "[high-stakes] check branch");
    const b = await afterLaunch(w, a, reload);
    assert.ok(a.record(hs.id, fail("high-stakes defect")));
    const run = `run-${hs.id}`;
    await endEvent(b, run);
    await notice(b, run);
    assert.match(await pr(b, { head: "stakes" }), /\[pr_refused:high_stakes_failed\]/);
    assert.equal(saved(w)?.highStakes?.runs.at(-1)?.gateKey, cwd);
    assert.equal(saved(w)?.capCount?.[cwd], 1);
    await endEvent(b, run);
    assert.match(await pr(b, { head: "stakes" }), /\[pr_refused:high_stakes_failed\]/);
    assert.equal(saved(w)?.capCount?.[cwd], 1, "duplicate high-stakes completion did not count again");
    assert.equal(saved(w)?.reviews.some((r) => r.run === run), false, "not an ordinary code review");
    await failReview(b, cwd, "ordinary defect");
    assert.match(await builder(b, cwd), /\[review_loop\][\s\S]*ordinary defect/);
    assert.equal(saved(w)?.capCount?.[cwd], 2);
  });
}

test("reload: advisory, shadow and unsuccessfully ended reviews cannot change the cap", async (t) => {
  const { w, a } = await setup(t, { cfg: { ladder: { reviewPanel: { gates: ["pre-pr"], shadows: ["fake/shadow"] } } } });
  const cwd = w.project;
  await failReview(a, cwd, "first");
  const advisory = await start(a, cwd, "[second-opinion] independent advice");
  const shadow = await start(a, cwd, "[panel-shadow:fake/shadow] [pre-pr] review");
  const stopped = await start(a, cwd);
  const b = await afterLaunch(w, a, true);
  for (const [r, status] of [[advisory, "completed"], [shadow, "completed"], [stopped, "stopped"]] as const) {
    assert.ok(a.record(r.id, { verdict: "pass" }));
    await endEvent(b, `run-${r.id}`, status);
    await notice(b, `run-${r.id}`);
  }
  await failReview(b, cwd, "second counting FAIL");
  assert.match(await builder(b, cwd), /\[review_loop\][\s\S]*second counting FAIL/);
  assert.equal(saved(w)?.capCount?.[cwd], 2);
});

for (const moved of [false, true]) test(`reload: pre-pr PASS ${moved ? "does not attest a commit made while running" : "attests its unchanged launch head"}`, async (t) => {
  const { w, a } = await setup(t);
  const cwd = w.project;
  commitIn(cwd, "src/x.ts");
  const r = await start(a, cwd);
  const b = await afterLaunch(w, a, true);
  if (moved) commitIn(cwd, "src/y.ts");
  assert.ok(a.record(r.id, { verdict: "pass" }));
  await endEvent(b, `run-${r.id}`);
  const gate = await pr(b);
  if (moved) assert.match(gate, /carries no commit/);
  else assert.equal(gate, "");
});
