import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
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
  const items = JSON.parse(r.stdout);
  assert.deepEqual(items.map((i) => [i.id, i.state, i.url]), [["example-org/widgets/nightly / test (windows)", "fail", "https://example.org/j/1"]]);
});
