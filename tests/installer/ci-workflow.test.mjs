import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Guards the event split of .github/workflows/ci.yml: no macOS leg on pull_request, push/manual/nightly run them, and the `ci-ok`
// aggregate accepts a skipped `test-macos` only on pull_request (docs/development.md, CI).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = fs.realpathSync(path.resolve(HERE, "..", ".."));
const LINES = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8").split(/\r?\n/);

// The lines of one job: from `  <name>:` under `jobs:` up to the next two-space key.
function job(name) {
  const start = LINES.indexOf(`  ${name}:`);
  assert.ok(start > 0, `job ${name} missing`);
  let end = start + 1;
  while (end < LINES.length && !/^ {0,2}\S/.test(LINES[end])) end++;
  return LINES.slice(start, end);
}

function jobNames() {
  const from = LINES.indexOf("jobs:");
  assert.ok(from > 0, "jobs: missing");
  return LINES.slice(from + 1).flatMap((l) => (/^ {2}([\w-]+):\s*$/.exec(l) || []).slice(1));
}

// The `ci-ok` step: its env lines and the JavaScript of its `node -e "..."` run line.
function ciOkStep() {
  const lines = job("ci-ok");
  const env = lines.filter((l) => /^ {10}[A-Z_]+:/.test(l)).map((l) => l.trim());
  const at = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l));
  assert.ok(at > 0, "ci-ok run block missing");
  const body = lines.slice(at + 1).filter((l) => l.trim()).map((l) => l.trim());
  assert.equal(body.length, 1, "ci-ok runs one line");
  const m = /^node -e "(.*)"$/.exec(body[0]);
  assert.ok(m, body[0]);
  // the shell passes the text inside the double quotes unchanged only without $, ` , \ and "
  assert.doesNotMatch(m[1], /[$`\\"]/);
  return { env, code: m[1] };
}

function ciOk(event, results) {
  const needs = Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { result: v, outputs: {} }]));
  const r = spawnSync(process.execPath, ["-e", ciOkStep().code], { env: { ...process.env, NEEDS: JSON.stringify(needs), EVENT: event }, encoding: "utf8" });
  assert.equal(r.error, undefined);
  return r;
}

function allSuccess() {
  const m = /^ {4}needs: \[(.*)\]\s*$/.exec(job("ci-ok").find((l) => /^ {4}needs:/.test(l)) || "");
  assert.ok(m, "ci-ok needs missing");
  return Object.fromEntries(m[1].split(",").map((s) => [s.trim(), "success"]));
}

// These jobs use a block sequence for steps, with fields on the dash line or indented below it.
function stepField(lines, key) {
  const prefix = `        ${key}:`;
  const start = lines.findIndex((line) => line.startsWith(prefix));
  if (start < 0) return "";
  const end = lines.findIndex((line, i) => i > start && /^ {8}\S/.test(line));
  return [lines[start].slice(prefix.length), ...lines.slice(start + 1, end < 0 ? lines.length : end)].join("\n").trim();
}

function jobSteps(lines) {
  const start = lines.indexOf("    steps:");
  if (start < 0) return [];
  const end = lines.findIndex((line, i) => i > start && /^ {0,4}[^\s#]/.test(line));
  return lines.slice(start + 1, end < 0 ? lines.length : end).join("\n").split(/^ {6}- /m).slice(1)
    .map((block) => (`        ${block}`).split("\n"));
}

function shardSteps(lines, ids) {
  assert.ok(lines.includes("    steps:"), "steps missing");
  return jobSteps(lines).map((fields) => {
    const condition = stepField(fields, "if").replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
    const label = stepField(fields, "name") || fields[0].trim();
    let shards = condition ? undefined : ids;
    if (/\bmatrix(?:\s*\.\s*shard\b|\s*\[\s*['"]shard['"]\s*\])/.test(condition)) {
      const comparison = /^matrix\.shard\s*(==|!=)\s*'([^']+)'$/.exec(condition);
      assert.ok(comparison, `${label}: unsupported shard condition: ${condition}`);
      const [, op, id] = comparison;
      assert.ok(ids.includes(id), `${label}: unknown shard ${id}`);
      shards = ids.filter((shard) => op === "==" ? shard === id : shard !== id);
    }
    const adapterRef = /\bmatrix(?:\s*\.\s*adapter-shard\b|\s*\[\s*['"]adapter-shard['"]\s*\])/;
    const usesAdapterShard = adapterRef.test(condition) || Array.from(fields.join("\n").matchAll(/\$\{\{([\s\S]*?)\}\}/g)).some(([, expr]) => adapterRef.test(expr));
    return { label, run: stepField(fields, "run"), condition, shards, usesAdapterShard };
  });
}

for (const [name, adapterCount] of [["test-windows", 3], ["test-macos", 3]]) {
  test(`${name} partitions adapter tests and routes steps to the right shards`, () => {
    const lines = job(name).filter((line) => !/^\s*#/.test(line)).map((line) => line.replace(/[ \t]+#.*$/, ""));
    const include = lines.indexOf("        include:");
    assert.ok(include > 0, "matrix include missing");
    const end = lines.findIndex((line, i) => i > include && /^ {0,8}\S/.test(line));
    const rows = lines.slice(include + 1, end).filter((line) => /^ {10}- /.test(line));
    const legs = rows.map((line) => {
      const row = /^ {10}- \{shard: "(\d+\/\d+)"(?:, adapter-shard: "(\d+\/\d+)")?\}\s*$/.exec(line);
      assert.ok(row, `unexpected matrix leg: ${line.trim()}`);
      return { shard: row[1], adapterShard: row[2] };
    });
    const adapterShards = legs.flatMap(({ adapterShard }) => adapterShard ? [adapterShard] : []);
    const nonAdapterLegs = legs.filter(({ adapterShard }) => !adapterShard);
    const shardIds = (count) => Array.from({ length: count }, (_, i) => `${i + 1}/${count}`).sort();
    assert.deepEqual(adapterShards.sort(), shardIds(adapterCount), "adapter shard IDs must each occur once");
    assert.equal(nonAdapterLegs.length, 1, "exactly one non-adapter leg");
    assert.deepEqual(legs.map(({ shard }) => shard).sort(), shardIds(adapterCount + 1), "job shard IDs must each occur once");
    const steps = shardSteps(lines, legs.map(({ shard }) => shard));
    const checkSuite = (command, ids, label = command) => {
      const matches = steps.filter(({ run }) => run.includes(command));
      assert.equal(matches.length, 1, `${label}: expected exactly one step`);
      const [step] = matches;
      assert.ok(step.shards, `${label}: cannot verify shard coverage for if: ${step.condition}`);
      assert.deepEqual(step.shards, ids, `${label}: runs on wrong shards`);
      return step;
    };
    const adapterGlob = "extensions/core-adapter/test/*.test.ts";
    const adapterIds = legs.filter(({ adapterShard }) => adapterShard).map(({ shard }) => shard);
    const adapter = checkSuite(adapterGlob, adapterIds, "adapter tests");
    const adapterCommand = adapter.run.split("\n").find((line) => /^\s*node\s/.test(line) && line.includes(adapterGlob));
    assert.match(adapterCommand ?? "", /\s--test-shard=\$\{\{\s*matrix\.adapter-shard\s*\}\}(?:\s|$)/, "adapter tests: must pass --test-shard=${{ matrix.adapter-shard }}");
    for (const step of steps) {
      if (step !== adapter) assert.ok(!step.usesAdapterShard, `${step.label}: only the adapter step may use matrix.adapter-shard`);
    }
    const suites = ["python -m unittest discover", "integrations/herdr-app/", "tests/installer/*.test.mjs"];
    if (name === "test-windows") suites.push("ledger.cmd");
    for (const command of suites) checkSuite(command, [nonAdapterLegs[0].shard]);
  });
}

test("only the two Windows Defender steps have continue-on-error", () => {
  const defenderJobs = [];
  for (const name of jobNames()) {
    for (const fields of jobSteps(job(name))) {
      const flag = fields.find((line) => /^ {8}continue-on-error[ \t]*:/.test(line));
      if (fields.includes("        run: Set-MpPreference -DisableRealtimeMonitoring $true")) {
        defenderJobs.push(name);
        assert.match(flag ?? "", /^ {8}continue-on-error[ \t]*:[ \t]+true(?:[ \t]+#.*)?[ \t]*$/, `${name}: Defender step must have continue-on-error: true`);
      } else {
        assert.equal(flag, undefined, `${name}: ${fields[0].trim()} must not have continue-on-error`);
      }
    }
  }
  assert.deepEqual(defenderJobs.sort(), ["replay", "test-windows"]);
});

test("test-macos has the job-level if that leaves it out on pull_request", () => {
  assert.ok(job("test-macos").includes("    if: github.event_name != 'pull_request'"));
});

test("every other macos-latest leg sits only in the non-pull_request matrix branch", () => {
  let seen = 0;
  for (const name of jobNames().filter((n) => n !== "test-macos")) {
    const text = job(name).join("\n");
    if (!text.includes("macos-latest")) continue;
    seen++;
    const m = /matrix: \$\{\{ fromJSON\(github\.event_name == 'pull_request' && '([^']*)' \|\| '([^']*)'\) \}\}/.exec(text);
    assert.ok(m, `${name}: macos-latest outside an event-split matrix`);
    assert.ok(!m[1].includes("macos"), `${name}: macOS in the pull_request matrix`);
    assert.ok(m[2].includes("macos-latest"), name);
    assert.ok(!text.replace(m[0], "").includes("macos-latest"), `${name}: macos-latest outside the matrix`);
  }
  assert.ok(seen >= 2, "replay and fresh-install-advisory carry a macOS leg");
});

test("a nightly schedule runs with its own concurrency group", () => {
  const at = LINES.indexOf("  schedule:");
  assert.ok(at > 0 && at < LINES.indexOf("jobs:"), "on.schedule missing");
  assert.equal(LINES[at + 1], "    - cron: '17 1 * * *'");
  assert.ok(LINES.includes("  group: ci-${{ github.event.pull_request.number || (github.event_name == 'schedule' && 'nightly') || github.ref }}"));
});

test("ci-ok still needs test-macos and gets the event and the needs through env", () => {
  assert.ok(Object.keys(allSuccess()).includes("test-macos"));
  const { env } = ciOkStep();
  assert.ok(env.includes("EVENT: ${{ github.event_name }}"), env.join(" | "));
  assert.ok(env.includes("NEEDS: ${{ toJSON(needs) }}"), env.join(" | "));
});

test("ci-ok passes when every needed job succeeded", () => {
  for (const event of ["pull_request", "push", "schedule", "workflow_dispatch"]) assert.equal(ciOk(event, allSuccess()).status, 0, event);
});

test("ci-ok accepts a skipped test-macos on pull_request", () => {
  assert.equal(ciOk("pull_request", { ...allSuccess(), "test-macos": "skipped" }).status, 0);
});

test("ci-ok fails a skipped test-macos on push, schedule and workflow_dispatch", () => {
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    const r = ciOk(event, { ...allSuccess(), "test-macos": "skipped" });
    assert.equal(r.status, 1, event);
    assert.match(r.stderr, /test-macos: skipped/);
  }
});

test("ci-ok fails a failed or cancelled test-macos on pull_request", () => {
  for (const result of ["failure", "cancelled"]) {
    const r = ciOk("pull_request", { ...allSuccess(), "test-macos": result });
    assert.equal(r.status, 1, result);
    assert.match(r.stderr, new RegExp(`test-macos: ${result}`));
  }
});

test("ci-ok fails any other skipped job on pull_request", () => {
  for (const name of ["test-windows", "test"]) {
    const r = ciOk("pull_request", { ...allSuccess(), [name]: "skipped" });
    assert.equal(r.status, 1, name);
    assert.match(r.stderr, new RegExp(`^${name}: skipped$`, "m"));
  }
});
