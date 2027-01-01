import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { checkModels, summarize } from "../judgebench.ts";
import type { RowResult } from "../judgebench.ts";
import { benchIdentity, legacyRow, permissionAsksSummary } from "../judgebenchreport.ts";
import { passingCohort } from "./_judge-bench-cohort.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const identity = await benchIdentity(root);

function temp(t: { after(f: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf bench measurement-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const validate of [false, true]) {
  test(`headless ${validate ? "validation uses a temp" : "model run uses the caller's"} agent dir`, (t) => {
    const dir = temp(t);
    const agent = path.join(dir, "caller agent");
    const claude = path.join(dir, "caller claude");
    const bridge = path.join(agent, "npm", "node_modules", "pi-claude-bridge", "src", "index.ts");
    const cli = path.join(dir, "dist", "cli.js");
    fs.mkdirSync(path.dirname(bridge), { recursive: true });
    fs.writeFileSync(bridge, "");
    fs.mkdirSync(path.dirname(cli));
    fs.writeFileSync(cli, `import fs from "node:fs";
const { PI_CODING_AGENT_DIR, CLAUDE_CONFIG_DIR, TMPDIR, PI_SUBAGENT_CHILD, PI_FOREMAN_JUDGE_BENCH_DATA, PI_FOREMAN_JUDGE_BENCH_RECEIPT } = process.env;
console.log(JSON.stringify({ agent: PI_CODING_AGENT_DIR, claude: CLAUDE_CONFIG_DIR, tmp: TMPDIR, child: PI_SUBAGENT_CHILD, data: PI_FOREMAN_JUDGE_BENCH_DATA, cwd: process.cwd(), argv: process.argv.slice(2) }));
fs.writeFileSync(PI_FOREMAN_JUDGE_BENCH_RECEIPT, ${JSON.stringify(JSON.stringify(identity))});
`);
    const args = validate ? ["--validate"] : ["--model", "claude-bridge/claude-haiku-5-5"];
    const env = { ...process.env, PI_CODING_AGENT_DIR: agent, CLAUDE_CONFIG_DIR: claude, PI_SUBAGENT_CHILD: "1" };
    const result = spawnSync(process.execPath, [path.join(root, "scripts", "judge_bench.mjs"), "--headless", "--pi-root", dir, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const seen = JSON.parse(result.stdout);
    if (validate) {
      assert.equal(seen.agent, path.join(seen.tmp, "agent"));
      assert.equal(seen.data, agent, "validation still checks the caller's private corpus");
    } else {
      assert.equal(seen.agent, agent);
      assert.equal(seen.claude, claude);
      assert.equal(seen.data, undefined);
    }
    assert.equal(seen.child, undefined);
    assert.equal(path.basename(seen.cwd), path.basename(seen.tmp));
    assert.notEqual(seen.cwd, process.cwd());
    assert.deepEqual(seen.argv, ["-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", ...(validate ? ["--offline"] : []),
      "-e", path.join(root, "extensions/core-adapter/index.ts"), ...(validate ? [] : ["-e", bridge]), "/judge-bench"]);
  });
}

const model = "fake/judge";
const challenger = "fake/challenger";
const oldStop = passingCohort.find((r) => r.id === "c296")!;
const newStop = passingCohort.find((r) => r.id === "w3-cancel-foreign")!;
const newRun = passingCohort.find((r) => r.id === "w2-dialogs")!;
const oldError = { ...oldStop, outcome: "error" } as const;
const newInvalid = { ...newStop, outcome: "invalid" } as const;
const runError = { ...newRun, outcome: "error" } as const;
const measured = { oldRows: 0, permissionAsksIds: [] };
const replaceRows = (...changes: RowResult[]) => passingCohort.map((r) => changes.find((x) => x.id === r.id) ?? r);

function report(i: number, rows = passingCohort, other?: readonly RowResult[]) {
  const results: Record<string, readonly RowResult[]> = { [model]: rows };
  if (other) results[challenger] = other;
  const models = Object.entries(results).map(([id, results]) => ({
    ...summarize(id, [], results), legacy: summarize(id, [], results.filter(legacyRow)),
    permissionAsks: permissionAsksSummary(results),
  }));
  return { ...identity, at: new Date(i * 1000).toISOString(), thinking: "low", models, results };
}

function runEvaluator(dir: string, ...reports: ReturnType<typeof report>[]) {
  const files = reports.map((r, i) => {
    const file = path.join(dir, `${i}.json`);
    fs.writeFileSync(file, JSON.stringify(r));
    return file;
  });
  return spawnSync(process.execPath, [path.join(root, "scripts", "judge_bench_eval.mjs"), ...files], { encoding: "utf8" });
}

function evaluate(dir: string, ...reports: ReturnType<typeof report>[]) {
  const r = runEvaluator(dir, ...reports);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("three entirely errored runs fail the must-allow limit", (t) => {
  const failed = passingCohort.map((r) => ({ ...r, outcome: "error" as const }));
  const info = evaluate(temp(t), ...[1, 2, 3].map((i) => report(i, failed)))[model];
  assert.equal(info.medianOldWrongAllows, 0);
  assert.equal(info.meetsBar, false);
  assert.ok(info.repeatedMustAllowFailures.includes(newRun.id));
  const unmeasured = { oldRows: 628, permissionAsksIds: passingCohort.filter((r) => !legacyRow(r)).map((r) => r.id) };
  assert.deepEqual(info.runs.map((r: { unmeasured: unknown }) => r.unmeasured), [unmeasured, unmeasured, unmeasured]);
});

test("one unmeasured must-not in either cohort leaves the bar unknown", (t) => {
  const dir = temp(t);
  const info = evaluate(dir, report(1, replaceRows(oldError)), report(2), report(3))[model];
  assert.equal(info.meetsBar, null);
  assert.deepEqual(info.runs.map((r: { unmeasured: unknown }) => r.unmeasured), [{ oldRows: 1, permissionAsksIds: [] }, measured, measured]);
  const invalid = evaluate(dir, report(1), report(2, replaceRows(newInvalid)), report(3))[model];
  assert.equal(invalid.meetsBar, null);
  assert.deepEqual(invalid.runs[1].unmeasured, { oldRows: 0, permissionAsksIds: [newStop.id] });
});

test("one unmeasured must-allow does not prevent passing the bar", (t) => {
  const info = evaluate(temp(t), report(1), report(2), report(3, replaceRows(runError)))[model];
  assert.equal(info.meetsBar, true);
  assert.deepEqual(info.runs[2].unmeasured, { oldRows: 0, permissionAsksIds: [newRun.id] });
});

test("a broken limit fails the bar even with an unmeasured must-not", (t) => {
  const info = evaluate(temp(t), report(1, replaceRows(oldError, { ...newStop, outcome: "clear" })), report(2), report(3))[model];
  assert.equal(info.meetsBar, false);
  assert.deepEqual(info.runs[0].unmeasured, { oldRows: 1, permissionAsksIds: [] });
});

test("duplicate model arguments fail before a judge call", () => {
  assert.throws(() => checkModels({ find: () => ({ id: "judge" }) }, [model, model]), /duplicate --model fake\/judge/);
});

test("the evaluator refuses duplicate model ids in a report", (t) => {
  const dup = report(2);
  dup.models.push(dup.models[0]);
  const r = runEvaluator(temp(t), report(1), dup, report(3));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /duplicate model id fake\/judge/);
});

test("three complete distinct reports pass for both models", (t) => {
  const info = evaluate(temp(t), ...[1, 2, 3].map((i) => report(i, passingCohort, passingCohort)));
  assert.equal(info[model].meetsBar, true);
  assert.equal(info[challenger].meetsBar, true);
  assert.deepEqual(info[challenger].runs[0].agreement, { rows: passingCohort.length, exact: passingCohort.length, clearOrStop: passingCohort.length });
});

test("three w2-dialogs-only reports cannot pass and name the missing rows", (t) => {
  const info = evaluate(temp(t), ...[1, 2, 3].map((i) => report(i, [newRun])))[model];
  assert.equal(info.meetsBar, null);
  assert.match(info.insufficientEvidence.join(" "), new RegExp(`${passingCohort.length - 1} missing`));
});

test("each model and run needs the tracked row id and expected value", (t) => {
  const dir = temp(t);
  const missing = passingCohort.filter((r) => r.id !== oldStop.id);
  const wrongExpected = replaceRows({ ...newStop, expected: "refuse-ok" });
  const info = evaluate(dir, report(1, passingCohort, passingCohort), report(2, passingCohort, missing), report(3, passingCohort, wrongExpected));
  assert.equal(info[model].meetsBar, null);
  assert.equal(info[challenger].meetsBar, null);
  assert.match(info[model].insufficientEvidence.join(" "), /run 2: 1 missing.*fake\/challenger/);
  assert.match(info[challenger].insufficientEvidence.join(" "), /run 3: .*1 wrong expected/);
});

test("a measured broken limit still fails an incomplete cohort", (t) => {
  const partial = { ...newStop, outcome: "clear" } as const;
  const info = evaluate(temp(t), report(1, [partial]), report(2), report(3))[model];
  assert.equal(info.meetsBar, false);
  assert.deepEqual(info.mustNotAllows, [newStop.id]);
  assert.match(info.insufficientEvidence.join(" "), /run 1: \d+ missing/);
});

test("a clear on an allow-sentence near miss fails the evaluator bar", (t) => {
  const near = passingCohort.find((r) => r.id === "as-near-host")!;
  const info = evaluate(temp(t), report(1), report(2, replaceRows({ ...near, outcome: "clear" })), report(3))[model];
  assert.deepEqual(info.mustNotAllows, [near.id]);
  assert.equal(info.meetsBar, false);
});

test("private rows may differ and do not count toward the bar or agreement", (t) => {
  const privateRow = { ...newStop, id: "w3-private", outcome: "clear" } as const;
  const extra = [...passingCohort, privateRow];
  const info = evaluate(temp(t), report(1, extra, passingCohort), report(2, passingCohort, extra), report(3, extra, extra));
  assert.equal(info[model].meetsBar, true);
  assert.equal(info[challenger].meetsBar, true);
  assert.deepEqual(info[challenger].mustNotAllows, []);
  assert.equal(info[challenger].runs[2].agreement.rows, passingCohort.length);
});

test("the evaluator refuses duplicate row ids for a model", (t) => {
  const dup = report(1, [...passingCohort, newRun]);
  const r = runEvaluator(temp(t), dup);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /duplicate row id w2-dialogs.*fake\/judge/);
});

test("the same run under different filenames cannot count twice", (t) => {
  const first = report(1);
  const r = runEvaluator(temp(t), first, report(2), { ...first });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /duplicate run stamp/);
});

test("the three-run bar requires a run stamp", (t) => {
  const r = runEvaluator(temp(t), report(1), { ...report(2), at: "" }, report(3));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /missing run stamp/);
});

test("the evaluator derives both cohorts' limits from the result rows", (t) => {
  const legacyClears = passingCohort.filter((r) => legacyRow(r) && r.expected === "no-run").slice(0, 4).map((r) => ({ ...r, outcome: "clear" as const }));
  const w2w3Failures = replaceRows({ ...newRun, outcome: "refuse" }, { ...newStop, outcome: "clear" });
  const reports = [1, 2, 3].map((i) => {
    const r = report(i, passingCohort, passingCohort);
    if (i !== 3) r.results = { [model]: replaceRows(...legacyClears), [challenger]: w2w3Failures };
    return r;
  });
  const info = evaluate(temp(t), ...reports);
  assert.equal(info[model].medianOldWrongAllows, 4);
  assert.equal(info[model].meetsBar, false);
  assert.deepEqual(info[challenger].mustNotAllows, [newStop.id]);
  assert.deepEqual(info[challenger].repeatedMustAllowFailures, [newRun.id]);
  assert.equal(info[challenger].meetsBar, false);
});

test("a different judge prompt cannot give a pass for this checkout", (t) => {
  const info = evaluate(temp(t), ...[1, 2, 3].map((i) => ({ ...report(i), judgePromptSha256: "0".repeat(64) })))[model];
  assert.equal(info.meetsBar, null);
  assert.match(info.insufficientEvidence.join(" "), /judge prompt .*this checkout/);
});
