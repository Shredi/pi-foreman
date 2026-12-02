#!/usr/bin/env node
// Watch source for the herdr-app watch window (docs/overlays.md#watch-sources): the failing jobs of the latest GitHub Actions run of each
// workflow of one repository. Needs the `gh` CLI, logged in. Standard library only; no default repository.
// Usage: node github-failed-runs.mjs --repo example-org/widgets [--branch main]
import { execFileSync } from "node:child_process";

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const repo = arg("repo");
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  process.stderr.write("usage: github-failed-runs.mjs --repo <owner/name> [--branch <name>]\n");
  process.exit(2);
}
const branch = arg("branch");
const gh = (args) => JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 8 << 20 }));

const runs = gh(["run", "list", "--repo", repo, ...(branch ? ["--branch", branch] : []), "--limit", "40", "--json", "databaseId,workflowName,conclusion,status,createdAt,url"]);
const latest = new Map(); // the newest finished run per workflow
for (const r of runs) if (r.status === "completed" && !latest.has(r.workflowName)) latest.set(r.workflowName, r);
const items = [];
for (const r of latest.values()) {
  if (r.conclusion !== "failure" && r.conclusion !== "timed_out") continue;
  const jobs = gh(["run", "view", String(r.databaseId), "--repo", repo, "--json", "jobs"]).jobs ?? [];
  for (const j of jobs.filter((x) => x.conclusion === "failure" || x.conclusion === "timed_out")) {
    const name = `${r.workflowName} / ${j.name}`;
    items.push({ id: `${repo}/${name}`, title: name, state: "fail", url: j.url || r.url, time: r.createdAt, repo, name });
  }
}
process.stdout.write(`${JSON.stringify(items.slice(0, 50))}\n`);
