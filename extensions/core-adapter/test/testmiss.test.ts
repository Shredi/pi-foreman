// The miss rows and the cause rows of the test group measurement (testmiss.ts): a real git repository, a map at the head commit, a temp record folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CAUSES, recordCause, recordMisses } from "../testmiss.ts";
import { readRows, repoKeyPath } from "../../../scripts/foreman_test_groups.mjs";
import type { Run, WatchSnapshot } from "../prwatch.ts";
import { trackedTmp } from "./_tmpbase.ts";

const K = { host: "github.com", repo: "acme/app", n: 7 };
const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" }).trim();
const run = (id: string, name: string): Run => ({ id, name, bucket: "failed", url: "u" });

function repo() {
  const root = trackedTmp("tgmiss-");
  const dir = path.join(root, "r");
  fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
  g(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "1");
  fs.writeFileSync(path.join(dir, ".agents/foreman-test-groups.json"), JSON.stringify({ version: 1, groups: [{ name: "unit", command: "npm t", inputs: ["src/**"] }, { name: "docs", command: "npm run d", inputs: ["docs/**"] }] }));
  g(dir, "add", "-f", ".");
  g(dir, "commit", "-qm", "base");
  const base = g(dir, "rev-parse", "HEAD");
  g(dir, "switch", "-qc", "feat");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/x.ts"), "x");
  g(dir, "add", "-f", ".");
  g(dir, "commit", "-qm", "change");
  const head = g(dir, "rev-parse", "HEAD");
  return { root, dir, base, head, hist: path.join(root, "hist") };
}
const snapOf = (head: string, runs: Run[]): WatchSnapshot => ({ state: "open", mergeable: "mergeable", head, base: "main", updatedAt: "t", runs, comments: [] });

test("a miss row: changed paths, would-select from the head's map, checks, id dedupe, candidate/missedGroup", async () => {
  const r = repo();
  const s = snapOf(r.head, [run("1", "unit"), run("2", "lint")]);
  const lines = await recordMisses({ key: K, cwd: r.dir, snap: s, runs: [run("1", "unit")] }, { dir: r.hist });
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0]!.wouldSelect, ["unit"]);
  const rows = readRows(r.hist, "misses");
  assert.equal(rows.length, 1);
  const m = rows[0]!;
  assert.equal(m.row, "miss");
  assert.deepEqual(m.changedPaths, ["src/x.ts"]);
  assert.deepEqual(m.groups, ["unit", "docs"]);
  assert.equal(m.missedGroup, "unit");
  assert.equal(m.candidate, false);
  assert.equal((m.checks as unknown[]).length, 2);
  // the same run again: no second row, the same id
  const again = await recordMisses({ key: K, cwd: r.dir, snap: s, runs: [run("1", "unit")] }, { dir: r.hist });
  assert.equal(readRows(r.hist, "misses").length, 1);
  assert.equal(again[0]!.id, lines[0]!.id);
});

test("no checkout, bad head, head not in checkout: a row with changedError and null paths", async () => {
  const r = repo();
  for (const [cwd, head, err] of [["", r.head, "no checkout"], [r.dir, "zz", "bad head"], [r.dir, "c".repeat(40), "head not in checkout"]] as const) {
    const lines = await recordMisses({ key: K, cwd, snap: snapOf(head, [run("9", "x")]), runs: [run("9", "x")] }, { dir: path.join(r.hist, err) });
    const m = readRows(path.join(r.hist, err), "misses")[0]!;
    assert.equal(m.changedPaths, null);
    assert.equal(m.changedError, err);
    assert.equal(lines[0]!.unknown, true);
  }
});

test("a local pass of the group on this commit makes the row a candidate", async () => {
  const r = repo();
  const repoKey = repoKeyPath(path.join(r.dir, ".git")); // the key of the code under test (native real path; lower case on Windows, where the temp dir may be an 8.3 short name)
  fs.mkdirSync(r.hist, { recursive: true });
  const row = { id: "h1", command: "npm t", commandHash: "c1", group: "unit", repo: repoKey, head: r.head, dirty: false, tree: "t1", treeStart: "t1", exit: 0, ended: new Date().toISOString() };
  fs.writeFileSync(path.join(r.hist, "history.jsonl"), JSON.stringify(row) + "\n");
  await recordMisses({ key: K, cwd: r.dir, snap: snapOf(r.head, [run("1", "unit")]), runs: [run("1", "unit")] }, { dir: r.hist });
  const m = readRows(r.hist, "misses")[0]!;
  assert.equal((m.local as unknown[]).length, 1);
  assert.equal(m.candidate, true);
});

test("foreman_test_miss: validations, unknown id, last cause wins", async () => {
  const r = repo();
  const [l] = await recordMisses({ key: K, cwd: r.dir, snap: snapOf(r.head, [run("1", "unit")]), runs: [run("1", "unit")] }, { dir: r.hist });
  const id = l!.id;
  assert.equal(recordCause({ id: "nope", cause: "unknown" }, { dir: r.hist }).ok, false);
  assert.equal(recordCause({ id, cause: "bogus" }, { dir: r.hist }).ok, false);
  assert.equal(recordCause({ id: "0".repeat(12), cause: "unknown" }, { dir: r.hist }).ok, false);
  assert.equal(recordCause({ id, cause: "unknown", failingTest: "x".repeat(301) }, { dir: r.hist }).ok, false);
  assert.equal(recordCause({ id, cause: "unknown", group: "nothere" }, { dir: r.hist }).ok, false);
  assert.equal(recordCause({ id, cause: CAUSES[0], group: "unit" }, { dir: r.hist }).ok, true);
  assert.equal(recordCause({ id, cause: "unstable", failingTest: "t" }, { dir: r.hist }).ok, true);
  const causes = readRows(r.hist, "misses").filter((x) => x.row === "cause");
  assert.equal(causes.length, 2);
  assert.equal(causes.at(-1)!.cause, "unstable");
});

test("foreman_test_miss is a deferred own tool and in no child role's tools", async () => {
  const cfg = JSON.parse(fs.readFileSync(new URL("../../../config/foreman.defaults.json", import.meta.url), "utf8"));
  assert.ok(cfg.tools.deferred.includes("foreman_test_miss"));
  for (const r of Object.values(cfg.roles) as { tools?: string[]; searchable?: string[] }[]) {
    assert.ok(!(r.tools ?? []).includes("foreman_test_miss") && !(r.searchable ?? []).includes("foreman_test_miss"));
  }
  const { OWN_TOOLS } = await import("../defaults.ts");
  assert.ok(OWN_TOOLS.has("foreman_test_miss"));
});

test("baseBranchExec: the env handoff only when a base branch is set", async () => {
  const { baseBranchExec } = await import("../testruntool.ts");
  assert.deepEqual(baseBranchExec(""), {});
  assert.deepEqual(baseBranchExec(undefined), {});
  const e = baseBranchExec(" develop ").env!;
  assert.equal(e.FOREMAN_TEST_BASE_BRANCH, "develop");
  const pathKey = (o: NodeJS.ProcessEnv) => Object.keys(o).find((k) => k.toUpperCase() === "PATH"); // `Path` on Windows
  assert.equal(e[pathKey(e)!], process.env[pathKey(process.env)!]);
});

test("local results: dirty, changedDuringRun, empty tree key, reuse lines and other heads are left out; two commands with one 120-char prefix stay apart by commandHash", async () => {
  const r = repo();
  const repoKey = repoKeyPath(path.join(r.dir, ".git"));
  fs.mkdirSync(r.hist, { recursive: true });
  const prefix = "npm run suite -- " + "x".repeat(103); // 120 characters: both commands cut to the same text
  const base = { repo: repoKey, head: r.head, dirty: false, tree: "t1", treeStart: "t1", exit: 0 };
  const rows = [
    { ...base, id: "ok1", command: prefix, commandHash: "h-a", group: "unit", ended: "2026-01-01T00:00:01.000Z" },
    { ...base, id: "ok2", command: prefix, commandHash: "h-b", exit: 1, ended: "2026-01-01T00:00:02.000Z" },
    { ...base, id: "dirty", command: "d", commandHash: "h-d", dirty: true, ended: "2026-01-01T00:00:03.000Z" },
    { ...base, id: "during", command: "c", commandHash: "h-c", tree: "t2", changedDuringRun: true, ended: "2026-01-01T00:00:04.000Z" },
    { ...base, id: "notree", command: "n", commandHash: "h-n", tree: "", treeStart: "", ended: "2026-01-01T00:00:05.000Z" },
    { ...base, id: "reuse", command: "r", commandHash: "h-r", reusedFrom: "ok1", ended: "2026-01-01T00:00:06.000Z" },
    { ...base, id: "other", command: "o", commandHash: "h-o", head: "d".repeat(40), ended: "2026-01-01T00:00:07.000Z" },
  ];
  fs.writeFileSync(path.join(r.hist, "history.jsonl"), rows.map((x) => JSON.stringify(x)).join("\n") + "\n");
  await recordMisses({ key: K, cwd: r.dir, snap: snapOf(r.head, [run("1", "unit")]), runs: [run("1", "unit")] }, { dir: r.hist });
  const m = readRows(r.hist, "misses")[0]!;
  assert.deepEqual((m.local as { id: string }[]).map((l) => l.id).sort(), ["ok1", "ok2"]);
});

test("a budget that runs out: the row is still written with changedError, and the answer line is returned", async () => {
  const r = repo();
  const lines = await recordMisses({ key: K, cwd: r.dir, snap: snapOf(r.head, [run("1", "unit")]), runs: [run("1", "unit")] }, { dir: r.hist, budgetMs: 0 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.unknown, true);
  const rows = readRows(r.hist, "misses");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.changedPaths, null);
  assert.match(String(rows[0]!.changedError), /timed out/);
  assert.equal(rows[0]!.head, r.head);
  assert.equal(rows[0]!.pr, 7);
  assert.equal((rows[0]!.checks as unknown[]).length, 1);
});
