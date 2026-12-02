#!/usr/bin/env node
// Watch source for the herdr-app watch window (docs/overlays.md#watch-sources): the issues of one GitHub repository. Mark the source with
// `"kind": "issues"` in its config entry. Needs the `gh` CLI, logged in. Standard library only; no default repository.
// Usage: node github-issues.mjs --repo example-org/widgets [--label bug] [--author alice] [--assignee bob] [--state open|all] [--limit 30]
// Uses `gh api repos/<repo>/issues` (it gives the comment count, not the bodies), leaves out pull requests and fetches more pages until --limit issues.
// The reason line (`note`): "opened" (created and updated within a minute), "closed", else "updated, <n> comment(s)"; labels follow as "label a, b".
// The API has no reopen time, so a reopened issue shows as "updated".
import { execFileSync } from "node:child_process";

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const repo = arg("repo");
const state = arg("state") ?? "open";
const limit = Math.min(50, Math.max(1, Math.floor(Number(arg("limit") ?? 30)) || 30));
if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !["open", "all"].includes(state)) {
  process.stderr.write("usage: github-issues.mjs --repo <owner/name> [--label <name>] [--author <login>] [--assignee <login>] [--state open|all] [--limit <1-50>]\n");
  process.exit(2);
}
const filters = { labels: arg("label"), creator: arg("author"), assignee: arg("assignee") };
const gh = (args) => JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 8 << 20 }));

const issues = [];
for (let page = 1; issues.length < limit; page++) {
  const query = [`state=${state}`, "sort=updated", "direction=desc", "per_page=50", `page=${page}`, ...Object.entries(filters).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`)];
  const batch = gh(["api", `repos/${repo}/issues?${query.join("&")}`]);
  if (!Array.isArray(batch) || batch.length === 0) break;
  for (const i of batch) if (!i.pull_request && issues.length < limit) issues.push(i);
  if (batch.length < 50) break;
}

const noteOf = (i) => {
  const created = Date.parse(i.created_at), updated = Date.parse(i.updated_at);
  const n = Number(i.comments) || 0;
  const what = i.state === "closed" ? "closed" : Math.abs(updated - created) < 60000 ? "opened" : `updated, ${n} ${n === 1 ? "comment" : "comments"}`;
  const labels = (i.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
  return labels.length > 0 ? `${what} · label ${labels.join(", ")}` : what;
};
const items = issues.map((i) => ({
  id: `${repo}#${i.number}`, title: `#${i.number} ${i.title}`, state: "info", url: i.html_url, time: i.updated_at, repo, name: String(i.title), note: noteOf(i),
}));
process.stdout.write(`${JSON.stringify(items)}\n`);
