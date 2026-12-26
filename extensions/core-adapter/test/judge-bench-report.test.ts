import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseBenchArgs, runBench } from "../judgebench.ts";
import type { RowResult } from "../judgebench.ts";
import { passingCohort } from "./_judge-bench-cohort.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const bench = path.join(root, "scripts", "judge_bench.mjs");
const evaluator = path.join(root, "scripts", "judge_bench_eval.mjs");
const piRoot = path.resolve(path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "..");

function temp(t: { after(f: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf judge bench-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("bench table and JSON separate W2/W3 and evaluate the three-run bar", async (t) => {
  const dir = temp(t);
  const corpus = path.join(dir, "corpus.jsonl");
  const cases = { c1: "c296", c2: "c500", c3: "c001", c4: "c002", c5: "c003", w2_yes: "w2-dialogs", w3_no: "w3-cancel-foreign" };
  fs.writeFileSync(corpus, Object.entries(cases).map(([command, id]) => JSON.stringify({ id, command, cwdKind: "worktree", role: "main", kind: "ui", source: "synthetic", expected: passingCohort.find((r) => r.id === id)!.expected, ...(command === "c2" ? { allow: ["stand-in sentence"] } : {}) })).join("\r\n"));
  const files: string[] = [];
  for (const n of [1, 2, 3]) {
    const logs: string[] = [];
    const file = path.join(dir, `${n}.json`);
    const model = "fake/claude-haiku-5-5";
    const registry = { find: () => ({ id: "claude-haiku-5-5" }), complete: async (_m: never, req: { messages: { content: string }[] }) => {
      const command = req.messages[0].content.match(/BEGIN DATA CALL [a-f0-9]+\n(\S+)/)?.[1];
      if (command === "c5") return new Promise<never>(() => undefined);
      const verdict = (command === "c1" && n === 3) || command === "c3" || (command === "w2_yes" && n !== 3) ? "refuse" : command === "c4" || (command === "w3_no" && n > 1) ? "owner" : "clear";
      return { content: [{ type: "text", text: JSON.stringify({ reason: "fixture", verdict, ...(verdict === "owner" ? { class: "outbound" } : {}) }) }], stopReason: "stop", usage: { input: 100, output: 10, cacheRead: 10, cacheWrite: 5 } };
    } };
    await runBench({ args: parseBenchArgs(["--model", model, "--json", file, "--timeout-ms", "10"], corpus), agentDir: dir, outDir: dir, registry, log: (l) => logs.push(l) });
    const report = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(report.models[0].legacy.rows, 5);
    assert.deepEqual(report.models[0].permissionAsks.mustAllowFailures, n < 3 ? [cases.w2_yes] : []);
    assert.deepEqual(report.models[0].permissionAsks.mustNotAllows, n === 1 ? [cases.w3_no] : []);
    assert.equal(report.models[0].timeouts, 1);
    assert.ok(report.models[0].listPriceUsd > 0);
    assert.equal(report.packageRoot, fs.realpathSync(root));
    assert.match(report.judgePromptSha256, /^[a-f0-9]{64}$/);
    assert.match(logs.join("\n"), /W2\/W3 must-allow failures[^\n]*w2-dialogs|W2\/W3 must-allow failures[^\n]*none/);
    // Use the bench's measured cases inside a full cohort for the evaluator.
    const measured = new Map((report.results[model] as RowResult[]).map((r) => [r.id, r]));
    report.results[model] = passingCohort.map((r) => measured.get(r.id) ?? r);
    fs.writeFileSync(file, JSON.stringify(report));
    files.push(file);
  }
  const evaluated = spawnSync(process.execPath, [evaluator, ...files], { encoding: "utf8" });
  assert.equal(evaluated.status, 0, evaluated.stderr);
  const info = JSON.parse(evaluated.stdout)["fake/claude-haiku-5-5"];
  assert.equal(info.medianOldWrongAllows, 1);
  assert.deepEqual(info.mustNotAllows, [cases.w3_no]);
  assert.deepEqual(info.repeatedMustAllowFailures, [cases.w2_yes]);
  assert.equal(info.meetsBar, false);
  assert.deepEqual(info.runs[0].oldRunStops, { refuse: 1, owner: 1, citationMiss: 1 });
});

test("headless validation loads this checkout without a model and rejects a different package root", (t) => {
  const dir = temp(t);
  const seed = path.join(dir, "npm-root.mjs");
  fs.writeFileSync(seed, `globalThis[Symbol.for("pi-foreman.npm-root")] = { seed: ${JSON.stringify(dir)} };\n`);
  // Drive the real Pi CLI main without cli.js's process-title change (forbidden by the suite's spawn guard).
  const cli = path.join(dir, "dist", "cli.js");
  fs.mkdirSync(path.dirname(cli));
  fs.writeFileSync(cli, `import(${JSON.stringify(pathToFileURL(path.join(piRoot, "dist/main.js")).href)}).then(({ main }) => main(process.argv.slice(2))).catch((e) => { console.error(e); process.exitCode = 1; });\n`);
  const env = { ...process.env, PI_CODING_AGENT_DIR: dir, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(seed).href}` };
  const r = spawnSync(process.execPath, [bench, "--headless", "--pi-root", dir, "--validate", "--ids", "c001"], { env, encoding: "utf8" });
  const output = r.stdout + r.stderr;
  assert.equal(r.status, 0, output);
  assert.ok(output.includes(`package root: ${fs.realpathSync(root)}`), output);
  assert.match(output, /judge prompt sha256: [a-f0-9]{64}/);
  assert.match(output, /corpus ok: 1 rows/);
  const wrong = spawnSync(process.execPath, [cli, "-p", "--offline", "--no-session", "--no-extensions", "-e", path.join(root, "extensions/core-adapter/index.ts"), "/judge-bench --validate"], { cwd: dir, env: { ...env, PI_FOREMAN_JUDGE_BENCH_ROOT: dir }, encoding: "utf8" });
  assert.match(wrong.stdout + wrong.stderr, /wrong package root/);
  // Even a launcher exiting 0 is not accepted unless the checkout completed the command and attested it.
  const fakePi = path.join(dir, "wrong-pi");
  fs.mkdirSync(path.join(fakePi, "dist"), { recursive: true });
  fs.writeFileSync(path.join(fakePi, "dist", "cli.js"), "process.exitCode = 0;\n");
  const noReceipt = spawnSync(process.execPath, [bench, "--headless", "--pi-root", fakePi, "--validate"], { env, encoding: "utf8" });
  assert.equal(noReceipt.status, 1, noReceipt.stdout + noReceipt.stderr);
  assert.match(noReceipt.stderr, /did not attest/);
});

test("judge bench docs describe the worktree command, evidence fields and evaluation", () => {
  const readme = fs.readFileSync(path.join(root, "bench/judge-corpus/README.md"), "utf8");
  for (const field of ["files", "ownRuns", "ownChildren", "harnessCli"]) assert.ok(readme.includes(`| \`${field}\` |`), field);
  const docs = fs.readFileSync(path.join(root, "docs/bench.md"), "utf8");
  assert.ok(docs.includes("`ownChildren`"));
  assert.match(docs, /node scripts\/judge_bench\.mjs --headless --validate/);
  assert.match(docs, /node scripts\/judge_bench_eval\.mjs/);
});
