import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFile } from "node:child_process";
import { createServer } from "node:http";
import { parseWatchOutput } from "../extensions/core-adapter/watch-model.ts";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = "examples/watch-sources/";

test("the examples print usage and exit 2 without their arguments", () => {
  for (const f of ["github-failed-runs.mjs", "zuul-failed-builds.mjs"]) {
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
