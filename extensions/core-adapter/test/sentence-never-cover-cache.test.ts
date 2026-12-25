// A clear with an ignored `sentence` key on a call with no never-cover label must not be served to the same payload with a never-cover label (cache key holds the labels when sentences are sent; the entry marks an ignored key).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Classifier } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";

const A1 = { id: "A1", text: "Doing this is fine.", hash: "11111111" };
const callOf = (labels: string[], extra: Partial<JudgeCall> = {}): JudgeCall => ({ tool: "bash", payload: "do x", reason: `${labels[0]}: why`, labels, kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", defaultBranch: "main", allow: [A1], ...extra });
function rig(reply: string) {
  let n = 0;
  const registry = { find: () => ({ id: "m" }), complete: async () => (n++, { content: [{ type: "text", text: reply }], stopReason: "stop", usage: { input: 1, output: 1 } }) };
  const c: ClassifierCtx = { registry: registry as never, config: { providers: { fake: { roles: { review: { model: "fake/m" } } } } }, provider: "fake", timeoutMs: 500, log: { file: "", record: () => "id" } };
  return { c, count: () => n };
}
const NEVER = ["danger-remote", "danger-net-write"];

for (const f of ["A1, A2", 1]) {
  test(`ignored sentence ${JSON.stringify(f)} cleared on a plain call is not served to the same payload with a never-cover label`, async () => {
    const r = rig(JSON.stringify({ verdict: "clear", reason: "ok", sentence: f, lifts: "outside-write" }));
    const cl = new Classifier();
    assert.equal((await cl.judge(callOf(["danger-remote"]), r.c)).clear, true);
    const b = await cl.judge(callOf(NEVER), r.c);
    assert.equal(b.clear, false);
    assert.match(b.reason, /^sentence_void:danger-net-write/);
    assert.equal(r.count(), 2, "the second call went to the model");
  });
}

test("a plain clear with no sentence key is served from cache only when the label sets are equal (label order does not matter)", async () => {
  const r = rig('{"verdict":"clear","reason":"ok"}');
  const cl = new Classifier();
  await cl.judge(callOf(NEVER), r.c);
  const same = await cl.judge(callOf([...NEVER].reverse()), r.c);
  assert.deepEqual([same.clear, same.clear && same.cached], [true, true]);
  assert.equal(r.count(), 1);
  await cl.judge(callOf(["danger-remote"]), r.c);
  assert.equal(r.count(), 2, "another label set is another key");
});

test("a cache entry that holds an ignored-key marker is voided on a never-cover label (cleared and clearedReads)", async () => {
  const r = rig('{"verdict":"clear","reason":"ok","sentence":"A9","lifts":"outside-write"}');
  const cl = new Classifier() as unknown as { cleared: Map<string, string | undefined>; clearedReads: Map<string, unknown>; judge: Classifier["judge"] };
  await cl.judge(callOf(["danger-remote"]), r.c);
  const [key, marker] = [...cl.cleared.entries()][0]!;
  assert.ok(marker, "the ignored key leaves a marker in the entry");
  const plain = await cl.judge(callOf(["danger-remote"]), r.c);
  assert.deepEqual([plain.clear, plain.clear && plain.cached, plain.clear && plain.sentence], [true, true, undefined]);
  // seed the entry under a never-cover key in both caches
  const rr = rig('{"verdict":"clear","reason":"ok"}');
  const k2 = new Classifier() as unknown as typeof cl;
  await k2.judge(callOf(NEVER), rr.c);
  const [nk] = [...k2.cleared.keys()];
  k2.cleared.set(nk!, marker);
  assert.equal((await k2.judge(callOf(NEVER), rr.c)).clear, false);
  k2.cleared.delete(nk!);
  const scope = { roots: [], readRoots: [], agentDir: "/a", home: "/h", cwd: "/w" } as never;
  const scoped = callOf(NEVER, { readScope: scope });
  await k2.judge(scoped, rr.c);
  const [scopedKey] = [...k2.cleared.keys()];
  k2.cleared.delete(scopedKey!);
  k2.clearedReads.set(scopedKey!, { records: [], sentence: marker });
  assert.equal((await k2.judge(scoped, rr.c)).clear, false);
  assert.ok(key);
});
