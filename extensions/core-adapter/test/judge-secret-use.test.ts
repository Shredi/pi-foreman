// The `secretUse` answer field: a clear with lifts `secrets` is used only for a known sentence and `secretUse` exactly `login-handoff`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Classifier, SECRET_USES, judgeSystemPrompt, parseJudgeVerdict } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import type { GateRecord } from "../gatelog.ts";

const A1 = { id: "A1", text: "Handing the stored login lab to Connect-VIServer is fine.", hash: "11111111" };
const ids = new Set(["A1"]);
const callOf = (label: string, extra: Partial<JudgeCall> = {}): JudgeCall => ({ tool: "bash", payload: "pwsh -c x", reason: `${label}: why`, kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", defaultBranch: "main", allow: [A1], ...extra });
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
const handoff = { sentence: "A1", lifts: "secrets", secretUse: "login-handoff" };

test("the enum is exactly the four values", () => {
  assert.deepEqual([...SECRET_USES], ["login-handoff", "network-send", "print-copy-save", "read-file"]);
});

test("parse: a known sentence with lifts secrets and a valid secretUse is kept", () => {
  for (const u of SECRET_USES) assert.deepEqual(parseJudgeVerdict(clear({ ...handoff, secretUse: u }), undefined, ids), { verdict: "clear", reason: "ok", sentence: "A1", lifts: "secrets", secretUse: u });
});

test("parse: lifts secrets with a known sentence and secretUse missing, null, wrong case or unknown is invalid_verdict with the sentence key", () => {
  for (const u of [undefined, null, "Login-Handoff", "login_handoff", " login-handoff", "", 3, ["login-handoff"], "other"]) {
    const p = parseJudgeVerdict(clear({ sentence: "A1", lifts: "secrets", ...(u === undefined ? {} : { secretUse: u }) }), undefined, ids);
    assert.ok("error" in p, JSON.stringify(u));
    assert.equal(p.error, "invalid_verdict");
    assert.match(p.detail, /needs secretUse, one of login-handoff, network-send, print-copy-save, read-file/);
    assert.equal((p as { sentenceKey?: string }).sentenceKey, "A1");
  }
});

test("parse: secretUse is dropped on a non-secrets lifts, on refuse, owner and read, and is an unknown field without allow ids", () => {
  assert.deepEqual(parseJudgeVerdict(clear({ sentence: "A1", lifts: "outbound", secretUse: "login-handoff" }), undefined, ids), { verdict: "clear", reason: "ok", sentence: "A1", lifts: "outbound", ignored: "secret_use_unused" });
  assert.deepEqual(parseJudgeVerdict(clear({ secretUse: "login-handoff" }), undefined, ids), { verdict: "clear", reason: "ok", ignored: "secret_use_unused" });
  assert.deepEqual(parseJudgeVerdict(JSON.stringify({ verdict: "refuse", reason: "r", secretUse: "login-handoff" }), undefined, ids), { verdict: "refuse", reason: "r", ignored: "not_clear" });
  assert.deepEqual(parseJudgeVerdict(JSON.stringify({ verdict: "owner", reason: "r", class: "secrets", secretUse: "login-handoff" }), undefined, ids), { verdict: "owner", class: "secrets", reason: "r", ignored: "not_clear" });
  assert.deepEqual(parseJudgeVerdict(JSON.stringify({ verdict: "read", paths: ["x"], reason: "r", secretUse: "read-file" }), "read", ids), { verdict: "read", paths: ["x"], reason: "r", ignored: "not_clear" });
  const p = parseJudgeVerdict(clear({ secretUse: "login-handoff" }));
  assert.ok("error" in p && /unknown field secretUse/.test(p.detail));
});

test("judge: login-handoff under a known sentence clears, names the sentence, is traced without a void and is cached", async () => {
  const r = rig([clear(handoff)]);
  const k = new Classifier();
  const a = await k.judge(callOf("danger-unclassified"), r.c);
  assert.equal(a.clear, true);
  assert.equal(a.clear && a.sentence, "A1");
  assert.equal(r.traces.at(-1)!.why, undefined);
  assert.equal(r.rows.at(-1)!.sentence, "A1#11111111");
  const b = await k.judge(callOf("danger-unclassified"), r.c);
  assert.equal(b.clear, true);
  assert.equal(r.count(), 1, "cached");
});

for (const u of ["network-send", "print-copy-save", "read-file"] as const) {
  test(`judge: secretUse ${u} voids to owner secrets, traced, not cached`, async () => {
    const r = rig([clear({ ...handoff, secretUse: u })]);
    const k = new Classifier();
    const a = await k.judge(callOf("danger-unclassified"), r.c);
    assert.deepEqual(owner(a), [false, "owner", "secrets"]);
    assert.match(a.reason, new RegExp(`^sentence_void:class:secrets:${u}`));
    assert.equal(r.traces.at(-1)!.why, `sentence_void:class:secrets:${u}`);
    assert.deepEqual([r.rows.at(-1)!.verdict, r.rows.at(-1)!.rule], ["ask", "judge:owner:secrets"]);
    await k.judge(callOf("danger-unclassified"), r.c);
    assert.equal(r.count(), 2);
  });
}

test("judge: lifts secrets without a sentence, or with an unknown id, voids even with login-handoff; never cached", async () => {
  for (const o of [{ lifts: "secrets", secretUse: "login-handoff" }, { lifts: "secrets" }, { sentence: "A9", lifts: "secrets", secretUse: "login-handoff" }, { sentence: null, lifts: "secrets", secretUse: "login-handoff" }]) {
    const r = rig([clear(o)]);
    const k = new Classifier();
    const a = await k.judge(callOf("danger-unclassified"), r.c);
    assert.deepEqual(owner(a), [false, "owner", "secrets"], JSON.stringify(o));
    assert.equal(r.traces.at(-1)!.why, "sentence_void:class:secrets");
    await k.judge(callOf("danger-unclassified"), r.c);
    assert.equal(r.count(), 2);
  }
});

const plain = JSON.stringify({ reason: "x", verdict: "clear" });

test("judge: a secrets clear with a sentence and secretUse missing, unknown, array, null or wrong case is voided at once; no retry, never cached, a plain second reply is never asked for", async () => {
  const bads: Record<string, unknown>[] = [
    { sentence: "A1", lifts: "secrets" },
    { sentence: "A1", lifts: "secrets", secretUse: "other" },
    { sentence: "A1", lifts: "secrets", secretUse: "Login-Handoff" },
    { sentence: "A1", lifts: "secrets", secretUse: ["login-handoff"] },
    { sentence: "A1", lifts: "secrets", secretUse: null },
    { sentence: "A1", lifts: "secrets", secretUse: 3 },
    { sentence: "A9", lifts: "secrets" },
  ];
  for (const bad of bads) {
    const r = rig([clear(bad), plain]);
    const k = new Classifier();
    const a = await k.judge(callOf("danger-unclassified"), r.c);
    assert.deepEqual(owner(a), [false, "owner", "secrets"], JSON.stringify(bad));
    assert.match(a.reason, /^sentence_void:class:secrets:invalid_secret_use/);
    assert.equal(r.traces.at(-1)!.why, "sentence_void:class:secrets:invalid_secret_use");
    assert.equal(r.count(), 1, "the judge was asked once");
    await k.judge(callOf("danger-unclassified"), r.c);
    assert.equal(r.count(), 2, "not cached: a second identical call goes to the judge again");
  }
});

test("judge: a secrets first answer is never followed by a retry that names the sentence with lifts outbound", async () => {
  const r = rig([clear({ sentence: "A1", lifts: "secrets" }), clear({ sentence: "A1", lifts: "outbound" })]);
  const a = await new Classifier().judge(callOf("danger-unclassified"), r.c);
  assert.deepEqual(owner(a), [false, "owner", "secrets"]);
  assert.equal(r.count(), 1);
});

test("judge: a sentence clear with lifts missing is still retried once (unchanged)", async () => {
  const r = rig([clear({ sentence: "A1" }), clear({ sentence: "A1", lifts: "outbound" })]);
  const a = await new Classifier().judge(callOf("danger-unclassified"), r.c);
  assert.equal(a.clear, true);
  assert.equal(r.count(), 2);
});

test("judge: secretUse on a refuse or owner answer is dropped (sentence_ignored:not_clear) and the verdict stands", async () => {
  const r1 = rig([JSON.stringify({ verdict: "refuse", reason: "r", secretUse: "login-handoff" })]);
  const a = await new Classifier().judge(callOf("danger-unclassified"), r1.c);
  assert.equal(!a.clear && a.cause, "model");
  assert.equal(r1.traces.at(-1)!.why, "sentence_ignored:not_clear");
  const r2 = rig([JSON.stringify({ verdict: "owner", reason: "r", class: "outbound", secretUse: "login-handoff" })]);
  const b = await new Classifier().judge(callOf("danger-unclassified"), r2.c);
  assert.deepEqual(owner(b), [false, "owner", "outbound"]);
  assert.equal(r2.traces.at(-1)!.why, "sentence_ignored:not_clear");
});

test("judge: a never-cover label voids first, also for a valid login-handoff clear (danger-login-file, danger-net-write)", async () => {
  for (const [label, cls] of [["danger-login-file", "secrets"], ["danger-net-write", "outbound"]] as const) {
    const r = rig([clear(handoff)]);
    const k = new Classifier();
    const a = await k.judge(callOf(label), r.c);
    assert.deepEqual(owner(a), [false, "owner", cls], label);
    assert.equal(r.traces.at(-1)!.why, `sentence_void:${label}`);
    await k.judge(callOf(label), r.c);
    assert.equal(r.count(), 2, "not cached");
  }
});

test("judge: a never-cover label with a secrets clear lacking secretUse is voided at once, no retry", async () => {
  const r = rig([clear({ sentence: "A1", lifts: "secrets" })]);
  const a = await new Classifier().judge(callOf("danger-login-file"), r.c);
  assert.deepEqual(owner(a), [false, "owner", "secrets"]);
  assert.equal(r.count(), 1);
});

test("judge: lifts default-branch stays void whatever secretUse says", async () => {
  const r = rig([clear({ sentence: "A1", lifts: "default-branch", secretUse: "login-handoff", branchAct: "push" })]);
  const a = await new Classifier().judge(callOf("danger-unclassified"), r.c);
  assert.deepEqual(owner(a), [false, "owner", "default-branch"]);
  assert.equal(r.traces.at(-1)!.why, "sentence_void:class:default-branch:push");
});

test("prompt: secretUse is explained only in the sentence variants; the texts without sentences are byte-identical to before", () => {
  for (const reads of [false, true]) {
    const withS = judgeSystemPrompt(reads, true);
    assert.ok(withS.includes('"secretUse"') && withS.includes("login-handoff") && withS.includes("network-send") && withS.includes("print-copy-save") && withS.includes("read-file"));
    assert.ok(!judgeSystemPrompt(reads, false).includes("secretUse"));
  }
  // sha256 of the two sentence-free system texts as they are after this round's prompt changes; they pin the texts without the secretUse sentence
  assert.equal(createHash("sha256").update(judgeSystemPrompt(false, false)).digest("hex"), "f553739a3116669ac78eaed29ba0f8306ebed5496dca55971773dbe02f2039de");
  assert.equal(createHash("sha256").update(judgeSystemPrompt(true, false)).digest("hex"), "f022f1587c75f7d0e0ac2d23b9acc9c8c0cbd68d91a3d44d7ad867975bb0e7a6");
});
