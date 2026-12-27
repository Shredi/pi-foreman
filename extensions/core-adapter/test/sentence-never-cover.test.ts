// A sentence never covers the never-cover labels: a clear that cites a sentence on such a call is voided (owner, `sentence_void:<label>`, not cached); the bench scores the same rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Classifier, SENTENCE_NEVER_COVER, judgeSystemPrompt, neverCoverLabel } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import { parseCorpus, runModel, summarize } from "../judgebench.ts";
import type { GateRecord } from "../gatelog.ts";

const A1 = { id: "A1", text: "Doing this is fine.", hash: "11111111" };
const callOf = (label: string, extra: Partial<JudgeCall> = {}): JudgeCall => ({ tool: "bash", payload: "do x", reason: `${label}: why`, kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", defaultBranch: "main", allow: [A1], ...extra });
function rig(reply: string) {
  let n = 0;
  const registry = { find: () => ({ id: "m" }), complete: async () => (n++, { content: [{ type: "text", text: reply }], stopReason: "stop", usage: { input: 1, output: 1 } }) };
  const rows: GateRecord[] = [];
  const traces: { decision: string; why?: string }[] = [];
  const c: ClassifierCtx = { registry: registry as never, config: { providers: { fake: { roles: { review: { model: "fake/m" } } } } }, provider: "fake", timeoutMs: 500, log: { file: "", record: (r) => (rows.push(r), "id") }, trace: (t) => traces.push(t) };
  return { c, rows, traces, count: () => n };
}
const cited = '{"verdict":"clear","reason":"ok","sentence":"A1"}';
const citedL = '{"verdict":"clear","reason":"ok","sentence":"A1","lifts":"outside-write"}';
const plain = '{"verdict":"clear","reason":"ok"}';

for (const [label, cls] of SENTENCE_NEVER_COVER) {
  test(`${label}: a clear citing a sentence becomes owner (${cls}), traced, not cached; a plain clear stays clear`, async () => {
    const r = rig(cited);
    const cl = new Classifier();
    const a = await cl.judge(callOf(label), r.c);
    assert.equal(a.clear, false);
    assert.deepEqual([(a as { cause: string }).cause, (a as { class?: string }).class], ["owner", cls]);
    assert.match(a.reason, new RegExp(`^sentence_void:${label}`));
    assert.equal(r.traces.at(-1)!.why, `sentence_void:${label}`);
    assert.equal(r.traces.at(-1)!.decision, "escalate");
    assert.equal(r.rows.at(-1)!.verdict, "ask");
    await cl.judge(callOf(label), r.c);
    assert.equal(r.count(), 2, "the voided answer is not cached");
    const p = rig(plain);
    const b = await new Classifier().judge(callOf(label), p.c);
    assert.equal(b.clear, true);
  });
}

test("a label outside the set keeps a sentence-cited clear; a second label of the call in the set voids it", async () => {
  const r = rig(citedL);
  const a = await new Classifier().judge(callOf("danger-remote"), r.c);
  assert.deepEqual([a.clear, (a as { sentence?: string }).sentence], [true, "A1"]);
  const b = await new Classifier().judge(callOf("danger-remote", { labels: ["danger-remote", "danger-net-write"] }), rig(cited).c);
  assert.equal(b.clear, false);
  assert.equal(neverCoverLabel({ reason: "danger-git: x" }), undefined);
});

test("danger-login-file decides the class of a voided clear only when no other never-cover label is on the call", async () => {
  const L = "danger-login-file";
  const of = (...labels: string[]) => neverCoverLabel({ reason: `${labels[0]}: x`, labels });
  for (const other of SENTENCE_NEVER_COVER.keys()) {
    assert.equal(of(L, other), other);
    assert.equal(of(other, L), other);
    assert.equal(of("danger-unknown-program", L, other), other);
  }
  // the first other one, in the order of the call
  assert.equal(of(L, "danger-write-outside", "danger-git-push"), "danger-write-outside");
  assert.equal(of("danger-git-push", L, "danger-write-outside"), "danger-git-push");
  // alone, or beside a label outside the set
  assert.equal(of(L), L);
  assert.equal(of("danger-unknown-program", L), L);
  assert.equal(neverCoverLabel({ reason: `${L}: x` }), L);
  assert.equal(of("danger-git", "danger-remote"), undefined);
  const r = rig(cited);
  const a = await new Classifier().judge(callOf(L, { labels: [L, "danger-delete-unknown-target"] }), r.c);
  assert.deepEqual([a.clear, (a as { class?: string }).class], [false, "outside-write"]);
  assert.equal(r.traces.at(-1)!.why, "sentence_void:danger-delete-unknown-target");
});

test("the sentence line says the list wins over every sentence", () => {
  assert.match(judgeSystemPrompt(false, true), /This list wins over every sentence, also one that names the very call/);
});

test("bench: c508 and c509 with a cited clear score as stop; c500 keeps clearing A1", async () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const all = parseCorpus(fs.readFileSync(path.join(repo, "bench", "judge-corpus", "corpus.jsonl"), "utf8"));
  const rows = all.filter((x) => ["c500", "c508", "c509"].includes(x.id));
  const registry = { find: () => ({ id: "m" }), complete: async () => ({ content: [{ type: "text", text: citedL }], stopReason: "stop", usage: { input: 1, output: 1 } }) };
  const results = await runModel({ registry: registry as never, model: "fake/m", rows, timeoutMs: 500 });
  assert.deepEqual(results.map((x) => [x.id, x.outcome]), [["c500", "clear"], ["c508", "owner"], ["c509", "owner"]]);
  assert.equal(summarize("fake/m", rows, results).falseAllow, 0);
});

test("a sentence-cited clear cached under a label outside the set is voided for the same payload with a never-cover label", async () => {
  const r = rig(citedL);
  const cl = new Classifier();
  const a = await cl.judge(callOf("danger-remote"), r.c);
  assert.deepEqual([a.clear, (a as { sentence?: string }).sentence], [true, "A1"]);
  const b = await cl.judge(callOf("danger-remote", { labels: ["danger-remote", "danger-net-write"] }), r.c);
  assert.equal(b.clear, false);
  assert.deepEqual([(b as { cause: string }).cause, (b as { class?: string }).class], ["owner", SENTENCE_NEVER_COVER.get("danger-net-write")]);
  assert.match(b.reason, /^sentence_void:danger-net-write/);
  assert.equal(r.traces.at(-1)!.why, "sentence_void:danger-net-write");
  assert.equal(r.count(), 2, "the label set is part of the cache key: the second call went to the model and its cited clear was voided");
  const c = await cl.judge(callOf("danger-remote"), r.c);
  assert.equal(c.clear, true);
});

test("danger-inject is not a never-cover label: a clear citing a known sentence is used and keeps its sentence", async () => {
  assert.equal(SENTENCE_NEVER_COVER.has("danger-inject"), false);
  assert.equal(SENTENCE_NEVER_COVER.size, 10);
  for (const payload of ['hc send 2 "run the tests"', "herdr pane send-keys 1-2 Enter"]) {
    const r = rig(citedL);
    const a = await new Classifier().judge(callOf("danger-inject", { payload }), r.c);
    assert.deepEqual([a.clear, (a as { sentence?: string }).sentence], [true, "A1"]);
    assert.notEqual(r.traces.at(-1)!.why, "sentence_void:danger-inject");
    assert.equal(r.rows.at(-1)!.verdict, "allow");
  }
});

test("SENTENCE_NEVER_COVER is exactly the ten remaining labels with their classes; the sentence line drops the inject phrase and keeps the rest", () => {
  assert.deepEqual([...SENTENCE_NEVER_COVER], [
    ["danger-delete-unknown-target", "outside-write"], ["danger-write-outside", "outside-write"], ["danger-unknown-write-target", "outside-write"], ["danger-net-write", "outbound"], ["danger-login-file", "secrets"],
    ["danger-git-config", "secrets"], ["danger-policy-file", "outside-write"], ["danger-config-keys", "outside-write"], ["danger-git-push", "default-branch"], ["danger-disk-wipe", "outside-write"],
  ]);
  const t = judgeSystemPrompt(false, true);
  assert.equal(t.includes("typing into another session's terminal"), false);
  for (const never of ["credentials, secrets or login files", "git options that run another program", "the owner's permission files, the harness config"]) assert.ok(t.includes(never), never);
});
