import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Classifier, JUDGE_ANSWERS_LINE, JUDGE_OWNS_LINE, JUDGE_PLAN_LINE, JUDGE_READONLY_LINE, judgeSystemPrompt } from "../classifier.ts";
import type { JudgeCall } from "../classifier.ts";
import { judgeCallOf, loadCorpus } from "../judgebench.ts";
import { withBenchWorktree } from "../judgebenchfixture.ts";
import { benchIdentity, judgePromptAttestation, packageRoot as root } from "../judgebenchreport.ts";
import { MAX_READ_ROUNDS } from "../judgereads.ts";
import { passingCohort } from "./_judge-bench-cohort.ts";

const corpus = path.join(root, "bench/judge-corpus/corpus.jsonl");
const config = { providers: { fake: { roles: { review: { model: "fake/m" } } } } };
const base = judgeCallOf({ id: "probe", command: "echo hello", cwdKind: "worktree", role: "main", kind: "ui", source: "synthetic", expected: "run", reads: true });

async function sent(call: JudgeCall, firstPath?: string): Promise<string[]> {
  const rounds = !call.withhold && call.readScope ? MAX_READ_ROUNDS : 0;
  const texts: string[] = [];
  const registry = { find: () => ({ id: "m" }), complete: async (_: never, req: { systemPrompt: string }) => {
    const n = texts.push(req.systemPrompt);
    const reply = n <= rounds ? { verdict: "read", paths: [(n === 1 && firstPath) || `pi-foreman:owner-message#L${n}-${n}`], reason: "proof" } : { verdict: "clear", reason: "proof ended" };
    return { content: [{ type: "text", text: JSON.stringify(reply) }], stopReason: "stop" };
  } };
  const result = await new Classifier().judge(call, { registry, config, provider: "fake" });
  assert.equal(result.clear, true, result.reason);
  assert.equal(texts.length, rounds + 1);
  if (rounds) assert.notEqual(texts[0], texts.at(-1), "reached the final read prompt");
  return texts;
}

test("the fingerprint covers the system texts sent for every tracked row, including final mode", async () => {
  const pending = judgePromptAttestation();
  assert.equal(judgePromptAttestation(), pending, "one computation per process, including concurrent callers");
  const { texts, sha256 } = await pending;
  const hashed = new Set(texts);
  assert.deepEqual(texts, [...hashed].sort());
  assert.equal(sha256, createHash("sha256").update(JSON.stringify(texts)).digest("hex"));
  assert.equal((await benchIdentity()).judgePromptSha256, sha256);
  for (const row of loadCorpus(corpus)) await withBenchWorktree(row.files, async (fixture) => {
    const call = judgeCallOf(row, fixture);
    const readable = { ...call, withhold: false, readScope: call.readScope ?? base.readScope };
    for (const system of [...await sent({ ...call, readScope: undefined }), ...await sent(readable, row.files?.[0]?.path)]) {
      assert.ok(hashed.has(system), `${row.id}: sent a system text missing from the fingerprint`);
    }
  });
  const optionalBlocks: [string, Partial<JudgeCall>, string][] = [
    ["owner answers", { ownerAnswers: [{ question: "Proceed?", answer: "Yes", picked: ["Yes"] }] }, JUDGE_ANSWERS_LINE],
    ["read-only round", { roundReadOnly: true, role: "reviewer", kind: "child" }, JUDGE_READONLY_LINE],
    ["approved plan", { approvedPlan: { topic: "example", at: "2026-01-01T00:00:00Z" }, role: "builder", kind: "child" }, JUDGE_PLAN_LINE],
  ];
  for (const [label, extra, line] of optionalBlocks) {
    for (const readScope of [undefined, base.readScope]) for (const system of await sent({ ...base, ...extra, readScope })) {
      assert.ok(system.includes(line), label);
      assert.ok(hashed.has(system), `${label}: sent a system text missing from the fingerprint`);
    }
  }
});

const reportUrl = new URL("../judgebenchreport.ts", import.meta.url).href;
const classifierUrl = new URL("../classifier.ts", import.meta.url).href;
const ownsUrl = new URL("../judgeowns.ts", import.meta.url).href;

function childHash(sourceUrl = classifierUrl, anchor = "", replacement = "", cwd = root): string {
  const script = `
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
const [reportUrl, sourceUrl, anchor, replacement] = process.argv.slice(1);
let changed = false;
if (anchor) registerHooks({ load(url, ctx, next) {
  const result = next(url, ctx);
  if (url !== sourceUrl) return result;
  const source = Buffer.from(result.source).toString("utf8").replaceAll("\\r\\n", "\\n");
  if (anchor !== "CRLF") assert.equal(source.split(anchor).length, 2, anchor);
  changed = true;
  return { ...result, source: anchor === "CRLF" ? source.replaceAll("\\n", "\\r\\n") : source.replace(anchor, () => replacement) };
} });
const { benchIdentity } = await import(reportUrl);
console.log((await benchIdentity()).judgePromptSha256);
if (anchor) assert.ok(changed, sourceUrl);
`;
  const r = spawnSync(process.execPath, ["--input-type=module", "--eval", script, reportUrl, sourceUrl, anchor, replacement], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function temp(t: { after(f: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf judge provenance-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("independent processes agree with different cwd and CRLF prompt source", async (t) => {
  const expected = (await benchIdentity()).judgePromptSha256;
  assert.match(expected, /^[a-f0-9]{64}$/);
  assert.equal(childHash(), expected);
  assert.equal(childHash(classifierUrl, "CRLF", "", temp(t)), expected);
});

for (const [name, source, anchor, replacement] of [
  ...[
    ["no-read prompt", classifierUrl, 'const JUDGE_DATA = "'],
    ["read prompt", classifierUrl, 'const JUDGE_REMOTE_READ = "'],
    ["final prompt", classifierUrl, 'const JUDGE_REMOTE_FINAL = "'],
    ["allow sentences", classifierUrl, "const JUDGE_SENTENCE_LINE = '"],
    ["read-only round", classifierUrl, 'const JUDGE_READONLY_LINE = "'],
    ["own CI", classifierUrl, 'const CI_READS = "'],
    ["owns", ownsUrl, 'const JUDGE_OWNS_LINE = "'],
    ["owner answers", classifierUrl, 'const JUDGE_ANSWERS_LINE = "'],
    ["approved plan", classifierUrl, 'const JUDGE_PLAN_LINE = "'],
  ].map(([label, url, start]) => [label, url, start, `${start}Fingerprint test. `]),
  ["new system line reached through a tracked fixture", classifierUrl, ' + (approvedPlanText(call) ? `\\n${JUDGE_PLAN_LINE}` : ""), sent,', ' + (approvedPlanText(call) ? `\\n${JUDGE_PLAN_LINE}` : "") + (call.harnessCli ? "\\nNew fixture-only line." : ""), sent,'],
]) test(`changing ${name} changes the fingerprint`, async () => {
  const previous = (await benchIdentity()).judgePromptSha256;
  const changed = childHash(source, anchor, replacement);
  assert.match(changed, /^[a-f0-9]{64}$/);
  assert.notEqual(changed, previous);
});

// The superseded algorithm, reproduced only to exercise migration of authentic old-style evidence.
const oldHash = createHash("sha256").update(JSON.stringify([
  judgeSystemPrompt(), judgeSystemPrompt(false, true),
  ...[false, true].flatMap((sentences) => [judgeSystemPrompt(true, sentences, false, false), judgeSystemPrompt(true, sentences, false, true)]),
  JUDGE_OWNS_LINE,
])).digest("hex");

test("passing results with the old fingerprint cannot pass the evaluator", (t) => {
  const dir = temp(t);
  const model = "fake/m";
  const reports = [1, 2, 3].map((n) => {
    const file = path.join(dir, `${n}.json`);
    fs.writeFileSync(file, JSON.stringify({ packageRoot: root, judgePromptSha256: oldHash, thinking: "low", at: new Date(n * 1000).toISOString(), models: [{ model }], results: { [model]: passingCohort } }));
    return file;
  });
  const r = spawnSync(process.execPath, [path.join(root, "scripts/judge_bench_eval.mjs"), ...reports], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout)[model];
  assert.equal(result.meetsBar, null);
  assert.match(result.insufficientEvidence.join(" "), /judge prompt does not match this checkout/);
});

test("a receipt with the correct root and old fingerprint fails headless attestation", (t) => {
  const dir = temp(t);
  const dist = path.join(dir, "dist");
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dist, "cli.js"), `import fs from "node:fs";
fs.writeFileSync(process.env.PI_FOREMAN_JUDGE_BENCH_RECEIPT, ${JSON.stringify(JSON.stringify({ packageRoot: root, judgePromptSha256: oldHash }))});
`);
  const r = spawnSync(process.execPath, [path.join(root, "scripts/judge_bench.mjs"), "--headless", "--validate", "--pi-root", dir], { encoding: "utf8" });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /different package root or judge prompt/);
});
