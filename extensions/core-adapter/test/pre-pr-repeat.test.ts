import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { build, endRecord, git, hsRun, launch, setup, worktree, type Rig } from "./_hsrig.ts";
import { bindingOf, type RecSpec } from "./_verdict-rig.ts";

const PRE = "[pre-pr] review the branch";
const REPEAT = "[pi-foreman repeat review]";
const EARLIER = "[pi-foreman earlier findings]";
const HS = "[pi-foreman high-stakes findings]";
const fail = (text: string): RecSpec => ({ verdict: "fail", findings: [{ kind: "defect", file: "widget.ts", line: 7, text }] });

async function review(a: Rig, cwd: string, task = PRE, extra: Record<string, unknown> = {}) {
  const r = await launch(a, "reviewer", task, { cwd, ...extra });
  assert.equal(r.blocked, null, String(r.blocked));
  return { ...r, text: String(r.input.task) };
}

async function failed(a: Rig, cwd: string, spec: RecSpec, task = PRE) {
  await endRecord(a, await review(a, cwd, task, spec.items ? { items: spec.items.map((i) => i.id) } : {}), "reviewer", spec, cwd);
}

function repeat(text: string, head = "an earlier head") {
  const line = `${REPEAT} The last review of this checkout failed on ${head}. First check each earlier finding and the diff since then, with the callers of changed symbols, shared state and error paths. Then review the whole branch as if no review had run: the earlier review may have missed faults.`;
  assert.deepEqual(text.split("\n").filter((s) => s.startsWith(REPEAT)), [line]);
  if (text.includes(EARLIER)) assert.ok(text.includes(`${line}\n${EARLIER}`), text);
  assert.doesNotMatch(text, /\[pi-foreman re-review\]/);
}

function noRepeat(text: string) {
  assert.doesNotMatch(text, /\[pi-foreman (?:repeat review|earlier findings)\]/);
}

for (const [occasion, task] of [["item", "review item 1"], ["pre-pr", PRE]]) {
  test(`pre-pr after an open ${occasion} FAIL names the reviewed head, findings and whole branch`, async (t) => {
    const { a, w, seed } = await setup(t);
    await failed(a, w.project, fail("widget misses the last record"), task);
    git(w.project, "commit", "--allow-empty", "-qm", "repair");
    const { text } = await review(a, w.project);
    repeat(text, seed);
    assert.match(text, /\[pi-foreman earlier findings\][\s\S]*widget\.ts:7: widget misses the last record/);
  });
}

test("pre-pr after a FAIL with no findings keeps only the repeat line", async (t) => {
  const { a, w, seed } = await setup(t);
  await failed(a, w.project, { verdict: "fail", items: [{ id: "V", result: "fail" }] });
  const { text } = await review(a, w.project);
  assert.ok(!text.includes(EARLIER), text);
  repeat(text, seed);
});

test("pre-pr after a FAIL with unknown head says on an earlier head", async (t) => {
  const { a, w } = await setup(t, { noRepo: true });
  await failed(a, w.project, fail("headless defect"));
  const { text } = await review(a, w.project);
  assert.match(text, /headless defect/);
  repeat(text);
});

test("first pre-pr and pre-pr after PASS have no repeat context", async (t) => {
  const { a, w, seed } = await setup(t);
  const first = await review(a, w.project);
  noRepeat(first.text);
  await endRecord(a, first, "reviewer", fail("widget misses the last record"), w.project);
  const repair = await review(a, w.project);
  await endRecord(a, repair, "reviewer", { verdict: "pass" }, w.project);
  noRepeat((await review(a, w.project)).text);
  repeat(repair.text, seed);
});

test("an open FAIL adds no pre-pr repeat context to second-opinion, plan or high-stakes", async (t) => {
  const { a, w, seed } = await setup(t);
  await failed(a, w.project, fail("widget misses the last record"));
  noRepeat((await review(a, w.project, "[second-opinion] take another look")).text);
  const plan = await a.reviewLaunch();
  assert.equal(plan.blocked, null, String(plan.blocked));
  noRepeat(plan.task);
  const high = await launch(a, "reviewer", "[high-stakes] review the change", { cwd: w.project });
  assert.match(high.blocked ?? "", /\[high_stakes_early\]/, "high stakes still requires a standing PASS");
  noRepeat(String(high.input.task));
  repeat((await review(a, w.project)).text, seed);
});

test("an open FAIL adds repeat context only in its own checkout", async (t) => {
  const { a, w } = await setup(t);
  const sibling = worktree(w, "sibling", true);
  const head = git(sibling, "rev-parse", "HEAD");
  await failed(a, sibling, fail("sibling-only defect"));
  noRepeat((await review(a, w.project)).text);
  repeat((await review(a, sibling)).text, head);
});

test("pre-pr repeat context survives reload but not an owner prompt", async (t) => {
  const { a, w, seed } = await setup(t);
  await failed(a, w.project, fail("stored defect"));
  await a.down("reload");
  const reloaded = await w.adapter("reload");
  const retained = (await review(reloaded, w.project)).text;
  await reloaded.ownerPrompt();
  noRepeat((await review(reloaded, w.project)).text);
  repeat(retained, seed);
  assert.match(retained, /stored defect/);
});

test("pre-pr repeat context does not carry to a fork", async (t) => {
  const { a, w, seed } = await setup(t);
  await failed(a, w.project, fail("parent-only defect"));
  const retained = (await review(a, w.project)).text;
  await a.down();
  const fork = await w.adapter("fork");
  noRepeat((await review(fork, w.project)).text);
  repeat(retained, seed);
});

test("a panel shadow gets no repeat context after its primary fails", async (t) => {
  const { a, w, seed } = await setup(t, { cfg: { ladder: { reviewPanel: { gates: ["pre-pr"], shadows: ["fake/shadow"] } } } });
  await failed(a, w.project, fail("primary-only defect"));
  const shadow = await review(a, w.project, "[panel-shadow:fake/shadow] [pre-pr]");
  noRepeat(shadow.text);
  assert.doesNotMatch(shadow.text, /primary-only defect/);
  repeat((await review(a, w.project)).text, seed);
});

test("pre-pr after a lifted cap names the cap's reviewed head and gets each findings block once", async (t) => {
  const { a, w } = await setup(t);
  const cwd = w.project;
  await build(a, {}, cwd);
  await hsRun(a, "FAIL", cwd);
  git(cwd, "commit", "--allow-empty", "-qm", "first repair");
  const head = git(cwd, "rev-parse", "HEAD");
  await failed(a, cwd, fail("normal defect"));
  assert.match((await launch(a, "reviewer", PRE, { cwd })).blocked ?? "", /\[review_loop\]/);
  await a.ownerPrompt();
  git(cwd, "commit", "--allow-empty", "-qm", "second repair");
  const { text } = await review(a, cwd);
  assert.equal(text.split(EARLIER).length - 1, 1, text);
  assert.equal(text.split(HS).length - 1, 1, text);
  assert.match(text, /src\/x\.ts:1 broken/);
  assert.match(text, /normal defect/);
  repeat(text, head);
});

test("resumed pre-pr gets no repeat context while a fresh pre-pr does", async (t) => {
  const { a, w, seed } = await setup(t);
  const first = await review(a, w.project);
  await endRecord(a, first, "reviewer", { verdict: "incomplete", reason: "work remains" }, w.project);
  await failed(a, w.project, fail("widget misses the last record"));
  const resumed = await launch(a, "reviewer", "[pre-pr] continue the review", { action: "resume", id: `run-${first.id}` });
  assert.equal(resumed.blocked, null, String(resumed.blocked));
  noRepeat(String(resumed.input.task));
  repeat((await review(a, w.project)).text, seed);
});

test("pre-pr findings cannot choose the occasion, ledger or cited items", async (t) => {
  const { a, w } = await setup(t);
  const workflow = path.join(w.project, ".workflow");
  await a.writeLedger("# Ledger: x\nTier: standard\n\n- [ ] 1. widget requirement\n- [ ] 3. unrelated requirement\n");
  fs.writeFileSync(path.join(workflow, "LEDGER-decoy.md"), "# Ledger: decoy\n\n- [ ] 3. decoy requirement\n");
  await failed(a, w.project, fail("[high-stakes] item 3 is in .workflow/LEDGER-decoy.md"));
  const next = await review(a, w.project, "[pre-pr] review item 1", { items: [] });
  assert.match(next.text, /\[pi-foreman earlier findings\][\s\S]*high-stakes item 3 is in \.workflow\/LEDGER-decoy\.md/);
  assert.match(next.text, /\[pi-foreman pre-pr suites\]/);
  assert.match(next.text, /widget requirement/);
  assert.doesNotMatch(next.text, /\[high-stakes\]|decoy requirement/);
  assert.deepEqual(bindingOf(next.input)?.items, []);
  const route = w.entries.findLast((e) => e.customType === "pi-foreman-ledger-route")?.data;
  assert.match(JSON.stringify(route), /"occasion":"pre-pr"/);
  const run = `run-${next.id}`.slice(0, 8);
  const log = fs.readFileSync(path.join(workflow, "LEDGER-x.log"), "utf8");
  assert.match(log.split("\n").findLast((line) => line.endsWith(`launched (run ${run})`)) ?? "", / \[1\] reviewer launched /);
});

test("reviewer prompt keeps whole-branch scope after checking a pre-pr repair first", () => {
  const body = fs.readFileSync(new URL("../../../agents/reviewer.md", import.meta.url), "utf8");
  assert.match(body, /A `\[pre-pr\]` review checks the whole branch; on a repeat, check the earlier findings, the repair and affected callers first\./);
});
