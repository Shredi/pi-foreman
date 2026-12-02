#!/usr/bin/env node
// Watch source for the herdr-app watch window (docs/overlays.md#watch-sources): the jobs of a Zuul tenant whose latest build failed.
// One unauthenticated GET of /api/tenant/<tenant>/builds. Standard library only; no default host.
// Usage: node zuul-failed-builds.mjs --url https://zuul.example.org --tenant example [--pipeline periodic]
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const base = arg("url"), tenant = arg("tenant"), pipeline = arg("pipeline");
if (!base || !tenant || !/^https:\/\//.test(base)) {
  process.stderr.write("usage: zuul-failed-builds.mjs --url <https://zuul host> --tenant <name> [--pipeline <name>]\n");
  process.exit(2);
}
const q = new URLSearchParams({ limit: "200", ...(pipeline ? { pipeline } : {}) });
const res = await fetch(`${base.replace(/\/$/, "")}/api/tenant/${encodeURIComponent(tenant)}/builds?${q}`);
if (!res.ok) { process.stderr.write(`zuul answered ${res.status}\n`); process.exit(1); }
const builds = await res.json();
const latest = new Map(); // newest build per project and job (the API lists newest first)
for (const b of builds) { const k = `${b.project}/${b.job_name}`; if (!latest.has(k)) latest.set(k, b); }
const items = [];
for (const [k, b] of latest) {
  if (b.result !== "FAILURE" && b.result !== "TIMED_OUT") continue;
  const time = b.end_time ? Date.parse(`${b.end_time}Z`) / 1000 : undefined;
  items.push({ id: k, title: `${b.pipeline} / ${b.job_name}`, state: "fail", ...(typeof b.log_url === "string" && b.log_url.startsWith("https://") ? { url: b.log_url } : {}), ...(Number.isFinite(time) ? { time } : {}), repo: b.project, name: b.job_name });
}
process.stdout.write(`${JSON.stringify(items.slice(0, 50))}\n`);
