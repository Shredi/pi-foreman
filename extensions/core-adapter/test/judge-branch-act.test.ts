// The `branchAct` answer field: a clear with lifts `default-branch` is used only for a known sentence and `branchAct` exactly `commit`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Classifier, BRANCH_ACTS, judgeSystemPrompt, parseJudgeVerdict } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import type { GateRecord } from "../gatelog.ts";

const A1 = { id: "A1", text: "Plain commits on the main branch of the repository demo-repo are fine.", hash: "11111111" };
const ids = new Set(["A1"]);
const callOf = (label: string, extra: Partial<JudgeCall> = {}): JudgeCall => ({ tool: "bash", payload: "git add -A && git commit -m x", reason: `${label}: why`, kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", defaultBranch: "main", allow: [A1], ...extra });
const clear = (extra: Record<string, unknown> = {}): string => JSON.stringify({ verdict: "clear", reason: "ok", ...extra });
function rig(replies: string[]) {
  const texts: string[] = [];
  const registry = { find: () => ({ id: "m" }), complete: async (_m: unknown, c: { messages: { content: string }[] }) => (texts.push(c.messages[0].content), { content: [{ type: "text", text: replies[Math.min(texts.length - 1, replies.length - 1)] }], stopReason: "stop", usage: { input: 1, output: 1 } }) };
  const rows: GateRecord[] = [];
  const traces: { decision: string; why?: string }[] = [];
  const c: ClassifierCtx = { registry: registry as never, config: { providers: { fake: { roles: { review: { model: "fake/m" } } } } }, provider: "fake", timeoutMs: 500, log: { file: "", record: (r) => (rows.push(r), "id") }, trace: (t) => traces.push(t) };
  return { c, rows, traces, texts, count: () => texts.length };
}
type R = Awaited<ReturnType<Classifier["judge"]>>;
const owner = (r: R): [boolean, string | undefined, string | undefined] => [r.clear, r.clear ? undefined : r.cause, r.clear ? undefined : r.class];
const commit = { sentence: "A1", lifts: "default-branch", branchAct: "commit" };

test("the enum is exactly the five values", () => {
  assert.deepEqual([...BRANCH_ACTS], ["commit", "push", "history", "delete", "discard"]);
});

test("parse: a known sentence with lifts default-branch and a valid branchAct is kept", () => {
  for (const u of BRANCH_ACTS) assert.deepEqual(parseJudgeVerdict(clear({ ...commit, branchAct: u }), undefined, ids), { verdict: "clear", reason: "ok", sentence: "A1", lifts: "default-branch", branchAct: u });
});

test("parse: lifts default-branch with a known sentence and branchAct missing, null, wrong case or unknown is invalid_verdict with the sentence key", () => {
  for (const u of [undefined, null, "Commit", " commit", "", 3, ["commit"], "other"]) {
    const p = parseJudgeVerdict(clear({ sentence: "A1", lifts: "default-branch", ...(u === undefined ? {} : { branchAct: u }) }), undefined, ids);
    assert.ok("error" in p, JSON.stringify(u));
    assert.match(p.detail, /needs branchAct, one of commit, push, history, delete, discard/);
    assert.equal((p as { sentenceKey?: string }).sentenceKey, "A1");
  }
});

test("parse: branchAct on a non-default-branch lifts is dropped (branch_act_unused); an unknown field without allow ids", () => {
  assert.deepEqual(parseJudgeVerdict(clear({ sentence: "A1", lifts: "outbound", branchAct: "commit" }), undefined, ids), { verdict: "clear", reason: "ok", sentence: "A1", lifts: "outbound", ignored: "branch_act_unused" });
  assert.deepEqual(parseJudgeVerdict(clear({ branchAct: "commit" }), undefined, ids), { verdict: "clear", reason: "ok", ignored: "branch_act_unused" });
  assert.deepEqual(parseJudgeVerdict(JSON.stringify({ verdict: "refuse", reason: "r", branchAct: "commit" }), undefined, ids), { verdict: "refuse", reason: "r", ignored: "not_clear" });
  const p = parseJudgeVerdict(clear({ branchAct: "commit" }));
  assert.ok("error" in p && /unknown field branchAct/.test(p.detail));
});

test("judge: commit under a known sentence clears, names the sentence, traces without a void and is cached", async () => {
  const r = rig([clear(commit)]);
  const k = new Classifier();
  const a = await k.judge(callOf("danger-git"), r.c);
  assert.equal(a.clear, true);
  assert.equal(a.clear && a.sentence, "A1");
  assert.equal(r.traces.at(-1)!.why, undefined);
  assert.equal(r.rows.at(-1)!.rule, "judge");
  assert.equal(r.rows.at(-1)!.sentence, "A1#11111111");
  const b = await k.judge(callOf("danger-git"), r.c);
  assert.equal(b.clear, true);
  assert.equal(r.count(), 1, "cached");
});

for (const u of ["push", "history", "delete", "discard"] as const) {
  test(`judge: branchAct ${u} voids to owner default-branch, traced, not cached`, async () => {
    const r = rig([clear({ ...commit, branchAct: u })]);
    const k = new Classifier();
    const a = await k.judge(callOf("danger-git"), r.c);
    assert.deepEqual(owner(a), [false, "owner", "default-branch"]);
    assert.match(a.reason, new RegExp(`^sentence_void:class:default-branch:${u}`));
    assert.equal(r.traces.at(-1)!.why, `sentence_void:class:default-branch:${u}`);
    await k.judge(callOf("danger-git"), r.c);
    assert.equal(r.count(), 2);
  });
}

test("judge: lifts default-branch with commit but no sentence or an unknown id voids; never cached", async () => {
  for (const o of [{ lifts: "default-branch", branchAct: "commit" }, { sentence: "A9", lifts: "default-branch", branchAct: "commit" }, { sentence: null, lifts: "default-branch", branchAct: "commit" }]) {
    const r = rig([clear(o)]);
    const k = new Classifier();
    const a = await k.judge(callOf("danger-git"), r.c);
    assert.deepEqual(owner(a), [false, "owner", "default-branch"], JSON.stringify(o));
    assert.match(r.traces.at(-1)!.why ?? "", /^sentence_void:class:default-branch/);
    await k.judge(callOf("danger-git"), r.c);
    assert.equal(r.count(), 2);
  }
});

test("judge: a default-branch clear with a sentence and branchAct missing, unknown or null is voided at once; no retry, never cached", async () => {
  const plain = JSON.stringify({ reason: "x", verdict: "clear" });
  for (const bad of [{ sentence: "A1", lifts: "default-branch" }, { sentence: "A1", lifts: "default-branch", branchAct: "other" }, { sentence: "A1", lifts: "default-branch", branchAct: null }, { sentence: "A9", lifts: "default-branch" }]) {
    const r = rig([clear(bad), plain]);
    const k = new Classifier();
    const a = await k.judge(callOf("danger-git"), r.c);
    assert.deepEqual(owner(a), [false, "owner", "default-branch"], JSON.stringify(bad));
    assert.match(a.reason, /^sentence_void:class:default-branch:invalid_branch_act/);
    assert.equal(r.traces.at(-1)!.why, "sentence_void:class:default-branch:invalid_branch_act");
    assert.equal(r.count(), 1, "asked once");
    await k.judge(callOf("danger-git"), r.c);
    assert.equal(r.count(), 2, "not cached");
  }
});

test("judge: a danger-git-push call with a sentence and commit is still voided by its label", async () => {
  const r = rig([clear(commit)]);
  const a = await new Classifier().judge(callOf("danger-git-push", { payload: "git push origin main" }), r.c);
  assert.deepEqual(owner(a), [false, "owner", "default-branch"]);
  assert.equal(r.traces.at(-1)!.why, "sentence_void:danger-git-push");
});

test("prompt: only the sentence variants carry the branchAct text", () => {
  for (const reads of [false, true]) {
    assert.ok(!judgeSystemPrompt(reads, false, false).includes("branchAct"));
    const s = judgeSystemPrompt(reads, true, false);
    assert.ok(s.includes('"branchAct": "commit"') && s.includes("Only commit can clear."));
    assert.ok(s.includes("a plain commit, git add then git commit without amend"));
  }
});
