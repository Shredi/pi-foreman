import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { runEndOf } from "../launchwait.ts";
import { providerSessions, type ProviderSession } from "../providersession.ts";
import { ReviewerLaunches } from "../reviewerlaunch.ts";
import { A, B, LOGIN, LIMIT, SAFETY, call, fixture, start } from "./_skiprig.ts";

const entry = (role: string, provider: string, requested: string, error: string | null): ProviderSession => ({
  role, provider, requested, model: "actual", error, completed: error === null, aborted: false,
});
const review = { launch: { entry: "route/review", checkout: "here" }, hasVerdict: false };
function groupEnd(sessions: ProviderSession[], runId: string, mode: string, file?: string) {
  return { runId, mode, success: sessions.every((s) => s.completed), results: sessions.map((s, i) => {
    const sessionFile = file && `${file}.${i}`;
    if (sessionFile) fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "message", message: { role: "assistant", provider: s.provider, model: s.model, stopReason: s.error ? "error" : "stop", errorMessage: s.error } })}\n`);
    return { agent: s.role, requestedModel: s.requested, success: s.completed, sessionFile };
  }) };
}
const finish = (launches: ReviewerLaunches, sessions: ProviderSession[], id = "group", mode = "parallel", file?: string) => {
  const data = groupEnd(sessions, id, mode, file);
  const end = runEndOf(data);
  assert.ok(end);
  return launches.finish(end, file ? providerSessions(data) : sessions, sessions.map((s) => s.role), null, sessions.some((s) => s.role === "reviewer") ? review : undefined);
};

test("tasks records both failing providers through the adapter run-end hook", async (t) => {
  const { a, file } = await fixture(t);
  const group = await call(a, { tasks: [{ agent: "builder", task: "Inspect.", model: A }, { agent: "explorer", task: "Inspect.", model: B }] }, [A, B]);
  a.endEvent(groupEnd([entry("builder", "example", A, LIMIT), entry("explorer", "alternate", B, LOGIN)], `run-${group.id}`, "parallel", file));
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

for (const mode of ["parallel", "chain"]) for (const reversed of [false, true]) test(`${mode}: same-run failure wins regardless of result order (${reversed ? "success first" : "failure first"})`, () => {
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
  finish(launches, reversed ? results.toReversed() : results, "group", mode);
  assert.deepEqual(launches.skips.forCheckout("here").map((n) => n.runId), ["old-provider", "old-entry", "group"]);
  old("later", "q", "route/keep");
  finish(launches, results, "group", mode);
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
  const note = finish(launches, reversed ? results.toReversed() : results, "group", "chain", file);
  if (reviewerFails) assert.match(note ?? "", /reviewer provider p failed/);
  else assert.equal(note, undefined);
  assert.deepEqual(launches.skips.forCheckout("here").map((n) => [n.runId, n.entry]), reviewerFails
    ? [["old", "route/review"], ["group", "route/review"]] : [["group", "route/build"]]);
});

test("a large group keeps all distinct provider-entry pairs and evicts whole runs, not steps", () => {
  const launches = new ReviewerLaunches();
  const rows = Array.from({ length: 40 }, (_, i) => entry("builder", `p${i}`, `route/${i}`, LIMIT));
  finish(launches, [rows[0], ...rows, { ...rows[0], requested: `${rows[0].requested}:high` }]);
  const group = () => launches.skips.forCheckout("here").filter((n) => n.runId === "group");
  assert.equal(group().length, 40);
  assert.equal(launches.skips.outageState(() => [{ provider: "p0", id: "exact" }])?.("p0/exact"), "limit");
  for (let i = 0; i < 31; i++) launches.skips.note(`later-${i}`, "other/loose", { cause: "login", provider: "other" });
  assert.equal(group().length, 40);
  launches.skips.note("another", "other/exact", { cause: "limit", provider: "other" });
  assert.equal(group().length, 0);
});
