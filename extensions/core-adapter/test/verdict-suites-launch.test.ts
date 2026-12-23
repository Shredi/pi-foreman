// The pre-pr launch sets the local test minimum, and the run end lists suites in the verdict file.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tick, world } from "./_r46world.ts";
import { bindingOf } from "./_verdict-rig.ts";
import { PrWatches, PRWATCH_ENTRY, type WatchRecord } from "../prwatch.ts";
import { PRE_PR_SUITES_LINE_CI, PRE_PR_SUITES_LINE_LOCAL, recordOf, writeRecord, type VerdictCall } from "../verdict.ts";

const LEDGER = "# Ledger: x\nTier: standard\n\n- [ ] 1. first\n- [ ] V. fresh-eyes verification passed\n";
const SUITES = [{ command: "npm test", result: "pass" as const }, { command: "npm run typecheck", result: "pass" as const }];

/** A setup whose harness can watch a PR's CI: PR tools on, PR feed on (the rig switches it off), a valid host list. */
const WATCHABLE = { tools: { pr: true, prGithubHosts: ["github.com"] }, radar: { openPrs: { enabled: true } } };

type Rig = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;

/** Ends launch `id` with a record call `call` and an output file `file`; the harness appends its lines to the file. */
async function end(a: Rig, id: string, call: VerdictCall, file: string): Promise<string> {
  fs.writeFileSync(file, "Overall verdict: PASS\n");
  const b = bindingOf(a.inputOf(id));
  assert.ok(b?.verdictDir && b.launchId);
  writeRecord(b.verdictDir, recordOf(b.launchId, call));
  await a.endEvent({ runId: `run-${id}`, agent: "reviewer", success: true, status: "completed", results: [{ agent: "reviewer", status: "completed", success: true, output: "report", artifactPaths: { outputPath: file } }] });
  for (let i = 0; i < 40 && !/^Head: /m.test(fs.readFileSync(file, "utf8")); i++) await tick(50);
  return fs.readFileSync(file, "utf8");
}

test("a [pre-pr] launch carries the suites line before the verdict items; an item review and a plan review do not", async (t) => {
  const w = world(t, { ceremony: { default: "standard" }, config: WATCHABLE });
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  const pre = await a.reviewLaunch("[pre-pr] review the diff");
  assert.equal(pre.blocked, null, String(pre.blocked));
  assert.equal(pre.task.split(PRE_PR_SUITES_LINE_CI).length - 1, 1);
  assert.ok(pre.task.indexOf(PRE_PR_SUITES_LINE_CI) < pre.task.indexOf("[pi-foreman verdict items]"), "the items line stays last");
  assert.match(PRE_PR_SUITES_LINE_CI, /Run the tests the change can affect/);
  assert.match(PRE_PR_SUITES_LINE_CI, /review_verdict suites/);
  const item = await a.reviewLaunch("review item 1 of the diff");
  assert.equal(item.blocked, null, String(item.blocked));
  assert.doesNotMatch(item.task, /pre-pr suites/);
  const plan = await a.reviewLaunch();
  assert.equal(plan.blocked, null, String(plan.blocked));
  assert.doesNotMatch(plan.task, /pre-pr suites/);
});

for (const pr of [true, false]) {
  test(`fresh reviews with PR tools ${pr ? "on" : "off"}: only pre-pr gets the ${pr ? "CI-first" : "full-local"} minimum`, async (t) => {
    const w = world(t, { ceremony: { default: "standard" }, config: { ...WATCHABLE, tools: { ...WATCHABLE.tools, pr } } });
    const a = await w.adapter("startup");
    await a.writeLedger(LEDGER);
    const pre = await a.reviewLaunch("[pre-pr] review the diff; targeted tests only");
    const item = await a.reviewLaunch("review item 1 of the diff");
    const plan = await a.reviewLaunch();
    for (const r of [pre, item, plan]) assert.equal(r.blocked, null, String(r.blocked));
    const lines = pre.task.match(/^\[pi-foreman pre-pr suites\].*/gm);
    assert.equal(lines?.length, 1, pre.task);
    const line = lines[0];
    assert.equal(line, pr ? PRE_PR_SUITES_LINE_CI : PRE_PR_SUITES_LINE_LOCAL);
    assert.doesNotMatch(item.task, /\[pi-foreman pre-pr suites\]/);
    assert.doesNotMatch(plan.task, /\[pi-foreman pre-pr suites\]/);
    assert.match(line, /task text may add suites but never removes this minimum/);
    assert.match(line, /review_verdict suites/);
    if (pr) {
      assert.match(line, /Run the tests the change can affect/);
      assert.match(line, /picker.*development doc.*else.*imports, callers and tests/);
      assert.match(line, /Run every full suite here too when the task asks, when the repository's CI does not test this change on pull requests, or when you cannot tell/);
      assert.match(line, /PR watch checks CI on the head/);
    } else {
      assert.match(line, /Run every test suite of the repository here/);
      assert.match(line, /where CI runs no test suites \(no CI or only policy jobs\), every suite .*development doc or test config names/);
      assert.doesNotMatch(line, /PR watch checks CI/);
    }
  });
}

/** The one suites line of a fresh `[pre-pr]` launch. */
async function suitesLine(a: Rig): Promise<string> {
  await a.writeLedger(LEDGER);
  const pre = await a.reviewLaunch("[pre-pr] review the diff");
  assert.equal(pre.blocked, null, String(pre.blocked));
  const lines = pre.task.match(/^\[pi-foreman pre-pr suites\].*/gm);
  assert.equal(lines?.length, 1, pre.task);
  return lines[0];
}

for (const [name, config] of [
  ["the PR feed is off (radar.openPrs.enabled)", { ...WATCHABLE, radar: { openPrs: { enabled: false } } }],
  ["the PR host is not GitHub (tools.prHost glab)", { ...WATCHABLE, tools: { ...WATCHABLE.tools, prHost: "glab" } }],
  ["tools.prGithubHosts is invalid", { ...WATCHABLE, tools: { ...WATCHABLE.tools, prGithubHosts: ["bad host"] } }],
] as const) {
  test(`PR tools on, but ${name}: a [pre-pr] launch gets the full-local line`, async (t) => {
    const w = world(t, { ceremony: { default: "standard" }, config });
    assert.equal(await suitesLine(await w.adapter("startup")), PRE_PR_SUITES_LINE_LOCAL);
  });
}

test("PR tools on, but a watch found no PR tracker running: a [pre-pr] launch gets the full-local line", async (t) => {
  const w = world(t, { ceremony: { default: "standard" }, config: WATCHABLE });
  // the session's stored watch is restored at start and reads the tracker's store at once; no state file exists, so the tracker is down
  const persisted: WatchRecord[][] = [];
  const maker = new PrWatches({ storeEntry: () => ({ kind: "waiting" }), persist: (x) => void persisted.push(x), send: () => undefined, idle: () => true, trace: () => undefined, intervalMs: () => 600_000, now: () => Date.now(), timers: { set: () => 0, clear: () => undefined } });
  maker.start({ host: "github.com", repo: "acme/app", n: 7 }, { state: "open", mergeable: "mergeable", head: "a".repeat(40), base: "main", updatedAt: "t0", runs: [] });
  const piSessionId = path.basename(w.sessionFile, ".jsonl").replace(/^2026_/, "");
  w.entries.push({ type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId, watches: JSON.parse(JSON.stringify(persisted[0])) } });
  const a = await w.adapter("startup");
  const down = async () => (await w.traceEvents()).some((e) => e.event === "pr_watch" && e.outcome === "tracker_down");
  let seen = await down();
  for (let i = 0; i < 40 && !seen; i++) seen = await down();
  assert.ok(seen, "the restored watch reported the tracker down");
  assert.equal(await suitesLine(a), PRE_PR_SUITES_LINE_LOCAL);
});

test("the output file of a [pre-pr] PASS gets the suites line before the Head line", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  const r = await a.reviewLaunch("[pre-pr] review the diff");
  const text = await end(a, r.id, { verdict: "pass", items: [], findings: [], suites: SUITES }, path.join(w.project, "pre.md"));
  const lines = text.trimEnd().split("\n");
  assert.equal(lines.at(-1)?.startsWith("Head: "), true);
  assert.equal(lines.at(-2), "suites: npm test (pass), npm run typecheck (pass)");
});

test("a [pre-pr] PASS without suites says so", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  const pre = await a.reviewLaunch("[pre-pr] review the diff");
  const text = await end(a, pre.id, { verdict: "pass", items: [], findings: [] }, path.join(w.project, "pre2.md"));
  assert.equal(text.trimEnd().split("\n").at(-2), "suites: none named by the pre-pr reviewer");
});

test("an item PASS without suites gets no suites line", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  const item = await a.reviewLaunch("review item 1 of the diff");
  assert.equal(item.blocked, null, String(item.blocked));
  const text = await end(a, item.id, { verdict: "pass", items: [], findings: [] }, path.join(w.project, "item.md"));
  assert.doesNotMatch(text, /^suites:/m);
});

test("a [pre-pr] FAIL without suites gets no suites line", async (t) => {
  const w = world(t, { ceremony: { default: "standard" } });
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  const pre = await a.reviewLaunch("[pre-pr] review the diff");
  const text = await end(a, pre.id, { verdict: "fail", items: [], findings: [{ kind: "defect", text: "broken", file: "a.ts", line: 1 }] }, path.join(w.project, "fail.md"));
  assert.doesNotMatch(text, /^suites:/m);
});

test("a [pre-pr] task that says no full suite still carries the full-local line when PR tools are off", async (t) => {
  const w = world(t, { ceremony: { default: "standard" }, config: { tools: { pr: false } } });
  const a = await w.adapter("startup");
  await a.writeLedger(LEDGER);
  const pre = await a.reviewLaunch("[pre-pr] review the diff; no full suite, targeted tests only");
  assert.equal(pre.blocked, null, String(pre.blocked));
  assert.equal(pre.task.split(PRE_PR_SUITES_LINE_LOCAL).length - 1, 1);
  assert.match(PRE_PR_SUITES_LINE_LOCAL, /sets the minimum for this review/);
  assert.match(PRE_PR_SUITES_LINE_LOCAL, /task text may add suites but never removes this minimum/);
});
