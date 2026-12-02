import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFile } from "node:child_process";
import { createServer } from "node:http";
import { parseWatchOutput } from "../extensions/core-adapter/watch-model.ts";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = "examples/watch-sources/";

test("the examples print usage and exit 2 without their arguments", () => {
  for (const f of ["github-failed-runs.mjs", "zuul-failed-builds.mjs", "github-issues.mjs"]) {
    const r = spawnSync(process.execPath, [dir + f], { encoding: "utf8" });
    assert.equal(r.status, 2, f);
    assert.match(r.stderr, /usage:/);
  }
});

test("github example: the latest finished run per workflow, only its failed jobs, stable ids", () => {
  const bin = mkdtempSync(join(tmpdir(), "gh-"));
  const runs = [{ databaseId: 2, workflowName: "nightly", conclusion: "failure", status: "completed", createdAt: "2026-12-01T10:00:00Z", url: "https://example.org/r/2" },
    { databaseId: 1, workflowName: "nightly", conclusion: "success", status: "completed", createdAt: "2026-11-30T10:00:00Z", url: "https://example.org/r/1" }];
  const jobs = { jobs: [{ name: "test (windows)", conclusion: "failure", url: "https://example.org/j/1" }, { name: "lint", conclusion: "success" }] };
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nif [ "$2" = list ]; then echo '${JSON.stringify(runs)}'; else echo '${JSON.stringify(jobs)}'; fi\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const r = spawnSync(process.execPath, [dir + "github-failed-runs.mjs", "--repo", "example-org/widgets"], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stderr);
  rmSync(bin, { recursive: true, force: true });
  const items = JSON.parse(r.stdout);
  assert.deepEqual(items.map((i) => [i.id, i.state, i.url]), [["example-org/widgets/nightly / test (windows)", "fail", "https://example.org/j/1"]]);
});

test("zuul example: the latest build per job, only failures, stable ids, output passes the parser", async () => {
  const builds = [
    { project: "acme/service", job_name: "tox-py313", pipeline: "periodic", result: "FAILURE", end_time: "2026-12-01T10:00:00", log_url: "https://logs.example.org/2/" },
    { project: "acme/service", job_name: "tox-py313", pipeline: "periodic", result: "SUCCESS", end_time: "2026-11-30T10:00:00" },
    { project: "acme/service", job_name: "docs", pipeline: "periodic", result: "SUCCESS", end_time: "2026-12-01T09:00:00" },
    { project: "acme/service", job_name: "docs", pipeline: "periodic", result: "FAILURE", end_time: "2026-11-29T09:00:00" },
    { project: "acme/other", job_name: "build", pipeline: "periodic", result: "TIMED_OUT", end_time: "2026-12-01T08:00:00", log_url: "http://insecure.example.org/x" },
  ];
  const seen = [];
  const server = createServer((req, res) => { seen.push(req.url); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(builds)); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dirp = mkdtempSync(join(tmpdir(), "zuul-"));
  // The script insists on https; the preload sends its requests for the example host to the local server.
  writeFileSync(join(dirp, "preload.mjs"), `const f = globalThis.fetch; globalThis.fetch = (u, o) => f(String(u).replace("https://zuul.example.org", "http://127.0.0.1:${server.address().port}"), o);\n`);
  const run = () => new Promise((resolve) => execFile(process.execPath, ["--import", join(dirp, "preload.mjs"), dir + "zuul-failed-builds.mjs", "--url", "https://zuul.example.org", "--tenant", "example", "--pipeline", "periodic"], { encoding: "utf8" }, (err, stdout, stderr) => resolve({ err, stdout, stderr })));
  try {
    const a = await run();
    assert.equal(a.err, null, a.stderr);
    assert.match(seen[0], /^\/api\/tenant\/example\/builds\?.*pipeline=periodic/);
    const items = JSON.parse(a.stdout);
    assert.deepEqual(items.map((i) => [i.id, i.state, i.url]), [["acme/service/tox-py313", "fail", "https://logs.example.org/2/"], ["acme/other/build", "fail", undefined]]);
    assert.equal(items[0].time, Date.parse("2026-12-01T10:00:00Z") / 1000);
    const b = await run();
    assert.deepEqual(JSON.parse(b.stdout).map((i) => i.id), items.map((i) => i.id), "ids stable across runs");
    const parsed = parseWatchOutput(a.stdout);
    assert.equal(parsed?.length, 2);
  } finally { server.close(); rmSync(dirp, { recursive: true, force: true }); }
});

// A fake `gh` that logs its arguments to a file and answers `gh api` with the pages in `pages.json` (page n = pages[n - 1]).
function fakeGh(pages) {
  const bin = mkdtempSync(join(tmpdir(), "gh-"));
  writeFileSync(join(bin, "pages.json"), JSON.stringify(pages));
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(join(bin, "calls.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
const page = Number(/[?&]page=(\\d+)/.exec(process.argv[3])?.[1] ?? 1);
process.stdout.write(JSON.stringify(JSON.parse(readFileSync(${JSON.stringify(join(bin, "pages.json"))}, "utf8"))[page - 1] ?? []));
`);
  chmodSync(join(bin, "gh"), 0o755);
  const run = (...args) => spawnSync(process.execPath, [dir + "github-issues.mjs", "--repo", "example-org/widgets", ...args], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const calls = () => readFileSync(join(bin, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { run, calls, done: () => rmSync(bin, { recursive: true, force: true }) };
}
const issue = (n, over = {}) => ({ number: n, title: `Issue ${n}`, state: "open", html_url: `https://example.org/i/${n}`, created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:20Z", comments: 0, labels: [], ...over });

test("issues example: filters go to gh api, pull requests are left out, ids and times are stable", () => {
  const g = fakeGh([[issue(1), issue(2, { pull_request: {} }), issue(3, { updated_at: "2026-12-02T08:00:00Z", comments: 3, labels: [{ name: "bug" }, { name: "docs" }] })]]);
  try {
    const r = g.run("--label", "bug", "--author", "alice", "--assignee", "bob", "--state", "all");
    assert.equal(r.status, 0, r.stderr);
    const q = g.calls()[0][1];
    assert.match(q, /^repos\/example-org\/widgets\/issues\?/);
    for (const part of ["state=all", "labels=bug", "creator=alice", "assignee=bob", "page=1"]) assert.ok(q.includes(part), part);
    const items = JSON.parse(r.stdout);
    assert.deepEqual(items.map((i) => [i.id, i.state, i.title, i.url]), [["example-org/widgets#1", "info", "#1 Issue 1", "https://example.org/i/1"], ["example-org/widgets#3", "info", "#3 Issue 3", "https://example.org/i/3"]]);
    assert.equal(items[1].time, "2026-12-02T08:00:00Z");
    assert.equal(items[1].name, "Issue 3");
    assert.equal(parseWatchOutput(r.stdout)?.length, 2, "the parser takes the output");
  } finally { g.done(); }
});

test("issues example: the notes are opened, updated with the comment count (singular for one), closed; labels follow", () => {
  const g = fakeGh([[issue(1), issue(2, { updated_at: "2026-12-02T08:00:00Z", comments: 1 }), issue(3, { updated_at: "2026-12-02T08:00:00Z", comments: 3, labels: [{ name: "bug" }, { name: "docs" }] }),
    issue(4, { state: "closed", updated_at: "2026-12-02T08:00:00Z" })]]);
  try {
    const notes = JSON.parse(g.run("--state", "all").stdout).map((i) => i.note);
    assert.deepEqual(notes, ["opened", "updated, 1 comment", "updated, 3 comments · label bug, docs", "closed"]);
    assert.equal(parseWatchOutput(g.run().stdout)[2].note, "updated, 3 comments · label bug, docs");
  } finally { g.done(); }
});

test("issues example: more pages are fetched while pull requests fill the first one, up to --limit, and --state defaults to open", () => {
  const full = (from, pr) => Array.from({ length: 50 }, (_, k) => issue(from + k, pr ? { pull_request: {} } : {}));
  const g = fakeGh([full(1, true), full(100, false)]);
  try {
    const r = g.run("--limit", "3");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).map((i) => i.id), ["example-org/widgets#100", "example-org/widgets#101", "example-org/widgets#102"]);
    assert.equal(g.calls().length, 2, "page 1 held only pull requests");
    assert.ok(g.calls()[0][1].includes("state=open"));
  } finally { g.done(); }
});

test("issues example: bad arguments exit 2", () => {
  for (const args of [["--repo", "nope"], ["--repo", "example-org/widgets", "--state", "closed"]]) {
    const r = spawnSync(process.execPath, [dir + "github-issues.mjs", ...args], { encoding: "utf8" });
    assert.equal(r.status, 2);
  }
});
