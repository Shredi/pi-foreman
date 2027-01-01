import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
    const call = judgeCallOf({ ...row, ...(row.allow ? { allow: ["User-file example sentence."] } : {}), ...(row.allowProject ? { allowProject: ["Project-file example sentence."] } : {}) }, fixture);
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

function childHash(url = reportUrl, cwd = root): string {
  const script = `const { benchIdentity } = await import(${JSON.stringify(url)}); console.log((await benchIdentity()).judgePromptSha256);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function temp(t: { after(f: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf judge provenance-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Use a disposable source tree so both runtimes load the mutation through ordinary imports.
function mutatedReport(t: Parameters<typeof temp>[0], sourceUrl: string, mutate: (source: string) => string): string {
  const dir = temp(t);
  const adapter = path.join("extensions", "core-adapter");
  fs.cpSync(path.join(root, adapter), path.join(dir, adapter), { recursive: true, filter: (p) => p !== path.join(root, adapter, "test") });
  const bench = path.join("bench", "judge-corpus");
  fs.cpSync(path.join(root, bench), path.join(dir, bench), { recursive: true });
  fs.copyFileSync(path.join(root, "package.json"), path.join(dir, "package.json"));
  fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "junction");
  const copy = (url: string): string => path.join(dir, path.relative(root, fileURLToPath(url)));
  const source = copy(sourceUrl);
  fs.writeFileSync(source, mutate(fs.readFileSync(source, "utf8").replaceAll("\r\n", "\n")));
  return pathToFileURL(copy(reportUrl)).href;
}

test("layout 12: the fingerprint uses fixed user and project examples, not corpus sentence text or count", async (t) => {
  const { texts, sha256 } = await judgePromptAttestation();
  const heading = "## The owner's allow sentences (user file)";
  assert.ok(texts.some((text) => text.includes(`${heading}\nA1: "User-file example sentence."\n`)));
  for (const text of texts) {
    if (text.includes(heading)) assert.ok(text.endsWith(`${heading}\nA1: "User-file example sentence."\n(end of the owner's allow sentences)`));
    assert.ok(!text.includes("Project-file example sentence."));
  }
  const changed = mutatedReport(t, pathToFileURL(corpus).href, (source) => source.trimEnd().split("\n").map((line) => {
    const row = JSON.parse(line) as { allow?: string[]; allowProject?: string[] };
    for (const key of ["allow", "allowProject"] as const) {
      if (row[key]) row[key] = [...row[key].map(() => "Different corpus text."), "One extra sentence."];
    }
    return JSON.stringify(row);
  }).join("\n") + "\n");
  assert.equal(childHash(changed), sha256);
});

test("independent processes agree with different cwd and CRLF prompt source", async (t) => {
  const expected = (await benchIdentity()).judgePromptSha256;
  assert.match(expected, /^[a-f0-9]{64}$/);
  assert.equal(childHash(), expected);
  assert.equal(childHash(mutatedReport(t, classifierUrl, (source) => source.replaceAll("\n", "\r\n")), temp(t)), expected);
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
  ["sentence placement rule", classifierUrl, "const JUDGE_SENTENCE_PLACE_LINE = `", "const JUDGE_SENTENCE_PLACE_LINE = `Fingerprint test. "],
  ["user sentence heading", classifierUrl, `["## The owner's allow sentences (user file)"`, `["## Fingerprint test: The owner's allow sentences (user file)"`],
  ["new system line reached through a tracked fixture", classifierUrl, ' + sentencePlace, sent,', ' + (call.harnessCli ? "\\nNew fixture-only line." : "") + sentencePlace, sent,'],
]) test(`changing ${name} changes the fingerprint`, async (t) => {
  const previous = (await benchIdentity()).judgePromptSha256;
  const changed = childHash(mutatedReport(t, source, (text) => {
    assert.equal(text.split(anchor).length, 2, anchor);
    return text.replace(anchor, () => replacement);
  }));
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
