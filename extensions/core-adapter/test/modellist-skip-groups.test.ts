import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { LaunchedRoles } from "../actions.ts";
import { runEndOf } from "../launchwait.ts";
import { providerSessions, type ProviderSession } from "../providersession.ts";
import { ReviewerLaunches } from "../reviewerlaunch.ts";
import { A, B, LOGIN, LIMIT, SAFETY, call, fixture, start, workflowEnd } from "./_skiprig.ts";

const entry = (role: string, provider: string, written: string, error: string | null) => ({
  role, provider, written, model: "actual", error, completed: error === null, aborted: false,
});
const review = { launch: { entry: "route/review", checkout: "here" }, hasVerdict: false };
// Unit cases for note ordering start at the parsed-evidence boundary. The adapter cases below exercise real envelope shapes.
const finish = (launches: ReviewerLaunches, rows: ReturnType<typeof entry>[], id = "group", kind = "task") => {
  const roles: LaunchedRoles = rows.map((s) => s.role);
  roles.workflowEntries = new Map();
  const sessions: ProviderSession[] = rows.map(({ written, ...row }, i) => {
    const workflowKey = `${kind}-${i + 1}`;
    roles.workflowEntries!.set(workflowKey, { role: row.role, entry: written });
    return { ...row, workflowKey };
  });
  const end = runEndOf({ runId: id, mode: "workflow", success: sessions.every((s) => s.completed) });
  assert.ok(end);
  return launches.finish(end, sessions, roles, undefined, sessions.some((s) => s.role === "reviewer") ? review : undefined);
};

test("tasks records both failing providers through the adapter run-end hook", async (t) => {
  const { a, file } = await fixture(t);
  const group = await call(a, { tasks: [{ agent: "builder", task: "Inspect.", model: A }, { agent: "explorer", task: "Inspect.", model: B }] }, [A, B]);
  a.endEvent(workflowEnd(`run-${group.id}`, file, [
    { key: "task-1", agent: "builder", actual: A, error: LIMIT }, { key: "task-2", agent: "explorer", actual: B, error: LOGIN },
  ]));
  assert.match((await start(a, "builder", A)).receipt, /retrying example\/quick:low.*all eligible entries/);
  assert.match((await start(a, "explorer", B, { model: B })).receipt, /despite a provider note \(login\)/);
});

for (const [failure, cause] of [[LIMIT, "limit"], [LOGIN, "login"], [SAFETY, "safety"]] as const) test(`reviewer ${cause} and builder outage are both recorded; reviewer notice is not repeated`, () => {
  const launches = new ReviewerLaunches();
  const results = [entry("reviewer", "p", "route/review", failure), entry("builder", "q", "route/build", LIMIT)];
  const expected = cause === "safety"
    ? "pi-foreman: p/actual refused this review for safety. A fresh review of this checkout skips that model and the failed entry when another allowed choice exists."
    : `pi-foreman: reviewer provider p failed (${cause === "limit" ? "usage limit" : "login"}). A fresh review skips that provider's exact entries and the failed entry when another allowed choice exists.`;
  assert.equal(finish(launches, results), expected);
  assert.equal(launches.skips.outageState(() => [])?.("route/build"), "limit");
  assert.equal(launches.skips.reviewerState("here", () => [])?.("route/review").skipped, cause);
  assert.equal(launches.skips.reviewerState("elsewhere", () => [])?.("route/review").skipped, cause === "safety" ? null : cause);
  assert.equal(finish(launches, results), undefined);
  launches.skips.listChanged();
  assert.equal(finish(launches, results), undefined);
  assert.deepEqual(launches.skips.forCheckout("here"), []);
});

test("two loose entries of the same role get independent notes; re-delivery after clearing does not revive them", () => {
  const launches = new ReviewerLaunches();
  const results = [entry("explorer", "p", "route/one", LIMIT), entry("explorer", "p", "route/two", LOGIN)];
  const notes = () => launches.skips.forCheckout("here").map((n) => [n.entry, n.cause]);
  finish(launches, results);
  assert.deepEqual(notes(), [["route/one", "limit"], ["route/two", "login"]]);
  finish(launches, [entry("builder", "q", "route/one", null)], "later");
  finish(launches, results);
  assert.deepEqual(notes(), [["route/two", "login"]]);
  launches.skips.listChanged();
  finish(launches, results);
  assert.deepEqual(notes(), []);
});

for (const [label, key] of [["tasks", "task"], ["chain", "step-1"]]) for (const reversed of [false, true]) test(`${label}: same-run failure wins regardless of result order (${reversed ? "success first" : "failure first"})`, () => {
  const launches = new ReviewerLaunches();
  const old = (run: string, provider: string, model: string) => launches.skips.note(run, model, { cause: "limit", provider });
  old("old-provider", "p", "route/old");
  old("old-entry", "z", "route/build");
  old("old-success-provider", "q", "route/unrelated");
  old("old-success-entry", "z", "route/other");
  const results = [
    entry("builder", "p", "route/build", LOGIN), entry("explorer", "p", "route/other", null),
    entry("explorer", "q", "route/build", null),
  ];
  finish(launches, reversed ? results.toReversed() : results, "group", key);
  assert.deepEqual(launches.skips.forCheckout("here").map((n) => n.runId), ["old-provider", "old-entry", "group"]);
  old("later", "q", "route/keep");
  finish(launches, results, "group", key);
  assert.ok(launches.skips.forCheckout("here").some((n) => n.runId === "later"), "duplicate must not apply success clearing again");
});

for (const reviewerFails of [false, true]) for (const reversed of [false, true]) test(`mixed chain: reviewer ${reviewerFails ? "failure survives a child success" : "success does not erase child failure"} (${reversed ? "child" : "reviewer"} first)`, (t) => {
  const launches = new ReviewerLaunches();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-skip-group-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "step.jsonl");
  launches.skips.note("old", "route/review", { cause: "limit", provider: "q" });
  const results = [entry("reviewer", "p", "route/review", reviewerFails ? LIMIT : null),
    entry("builder", "p", "route/build", reviewerFails ? null : LOGIN)];
  const data = workflowEnd("group", file, (reversed ? results.toReversed() : results).map((s, i) => ({
    key: `step-1-${i + 1}`, agent: s.role, actual: `${s.provider}/${s.model}`, error: s.error,
  })));
  const end = runEndOf(data);
  assert.ok(end);
  const sessions = providerSessions(data);
  assert.equal(sessions.find((s) => s.role === "reviewer")?.completed, !reviewerFails);
  const roles: LaunchedRoles = results.map((s) => s.role);
  roles.workflowEntries = new Map(data.results.map((s) => [s.workflowKey, { role: s.agent, entry: results.find((r) => r.role === s.agent)!.written }]));
  const note = launches.finish(end, sessions, roles, undefined, review);
  assert.equal(roles.workflowEntries, undefined, "release in-flight entries but retain roles for other run consumers");
  if (reviewerFails) assert.match(note ?? "", /reviewer provider p failed/);
  else assert.equal(note, undefined);
  assert.deepEqual(launches.skips.forCheckout("here").map((n) => [n.runId, n.entry]), reviewerFails
    ? [["old", "route/review"], ["group", "route/review"]] : [["group", "route/build"]]);
});

test("an early chain failure maps a nested same-role step by key, not the compacted result index", async (t) => {
  const first = "route/first", second = "route/second", later = "route/later";
  const { a, file } = await fixture(t, { list: [first, second, later, B] });
  const group = await call(a, { chain: [
    { parallel: [{ agent: "explorer", task: "First.", model: first }, { agent: "explorer", task: "Second.", model: second }] },
    { agent: "explorer", task: "Later.", model: later },
  ] }, [first, second, later]);
  a.endEvent(workflowEnd(`run-${group.id}`, file, [
    { key: "step-1-2", agent: "explorer", actual: A, error: LOGIN },
  ]));
  assert.match((await start(a, "explorer", second, { model: second })).receipt, /despite a provider note \(login\)/);
  for (const model of [first, later]) assert.doesNotMatch((await start(a, "explorer", model, { model })).receipt, /despite a provider note/);
});

test("an unbound workflow result uses the observed model, not another step's written entry", async (t) => {
  const first = "route/first", second = "route/second";
  const { a, file } = await fixture(t, { list: [first, second, A, B], catalog: [A, B] });
  const group = await call(a, { tasks: [{ agent: "builder", task: "First.", model: first }, { agent: "explorer", task: "Second.", model: second }] }, [first, second]);
  a.endEvent(workflowEnd(`run-${group.id}`, file, [
    { key: "task-1", agent: "explorer", actual: A, error: LOGIN }, // the key is known, but not for this role
    { key: "task-3", agent: "builder", actual: B, error: LIMIT }, // no launch fact for this key
  ]));
  for (const [role, model, why] of [["explorer", A, "login"], ["builder", B, "usage limit"]]) {
    assert.match((await start(a, role, model, { model })).receipt, new RegExp(`despite a provider note \\(${why}\\)`));
  }
  for (const model of [first, second]) assert.doesNotMatch((await start(a, "explorer", model, { model })).receipt, /despite a provider note/);
});

test("workflow children stopped, interrupted, detached, running or timed out do not contribute stale transcript errors", async (t) => {
  const { a, file } = await fixture(t);
  const tasks = Array.from({ length: 5 }, () => ({ agent: "explorer", task: "Inspect." }));
  const group = await call(a, { tasks });
  a.endEvent(workflowEnd(`run-${group.id}`, file, ([{ stopped: true }, { interrupted: true }, { detached: true }, { running: true }, { timeout: true }] as const).map((flags, i) => ({
    key: `task-${i + 1}`, agent: "explorer", actual: A, error: i === 3 ? null : LIMIT, ...flags,
  }))));
  const pick = await start(a, "explorer", A);
  assert.doesNotMatch(pick.receipt, /skipped|despite/);
});

test("a large group keeps all distinct provider-entry pairs and evicts whole runs, not steps", () => {
  const launches = new ReviewerLaunches();
  const rows = Array.from({ length: 40 }, (_, i) => entry("builder", `p${i}`, `route/${i}`, LIMIT));
  finish(launches, [rows[0], ...rows, { ...rows[0], written: `${rows[0].written}:high` }]);
  const group = () => launches.skips.forCheckout("here").filter((n) => n.runId === "group");
  assert.equal(group().length, 40);
  assert.equal(launches.skips.outageState(() => [{ provider: "p0", id: "exact" }])?.("p0/exact"), "limit");
  for (let i = 0; i < 31; i++) launches.skips.note(`later-${i}`, "other/loose", { cause: "login", provider: "other" });
  assert.equal(group().length, 40);
  launches.skips.note("another", "other/exact", { cause: "limit", provider: "other" });
  assert.equal(group().length, 0);
});
