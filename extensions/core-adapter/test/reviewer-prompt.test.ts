import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { build, commitIn, endRecord, git, launch, setup } from "./_hsrig.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";

const read = (file: string): string => readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");

async function instructions(rig: Awaited<ReturnType<typeof r11Rig>>): Promise<string> {
  const event = { prompt: "review", systemPromptOptions: { sections: {} as Record<string, string> } };
  await rig.fire("before_agent_start", event);
  return event.systemPromptOptions.sections["pi-foreman"] ?? "";
}

function once(text: string, rules: readonly RegExp[]): void {
  const counts = rules.map((rule) => ({ rule: String(rule), count: [...text.matchAll(new RegExp(rule, "gi"))].length }));
  assert.deepEqual(counts.filter(({ count }) => count !== 1), [], "expected each rule exactly once");
}

const ledger = "# Ledger: x\nTier: standard\n\n- [ ] 1. Review the widget\n- [x] 2. Earlier work\n";
const commitReason = "Adjust the signature without breaking callers: the new argument is optional.";
const ledgerRule = /changed signature or removed or loosened test may instead have a reason in the task or the commit message; check that reason/;

function setOriginHead(dir: string): void {
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
}

const rules = [
  /worst failure first/,
  /`file:line` for every claim/,
  /name each finding.s pattern/,
  /at most five `now` and `later` findings combined/,
  /check each finding before filing it/,
  /give one finding naming the class and the number of cases/,
  /list the cases in the report body/,
  /`fix: clear` when there is one sensible fix, or start with `DECISION:`/,
  /put `SECURITY:` before either marker/,
  /find the reason in the task, a ledger item, or the commit message/,
  /git log <base>\.\.HEAD/,
  /not an uncommitted builder report/,
  /grep every caller across the repository, tests included/,
  /updated in the diff or still compatible/,
  /a broken caller is a FAIL/,
  /the change removes the behaviour it checked or a named equivalent assertion covers it/,
  /a deleted test file counts as removed tests/,
  /one checked reason covers all facts for the same change/,
  /a false or missing reason is a FAIL/,
  /a new skip is a FAIL unless the task asks for it/,
  /check the earlier findings first, then the revision diff/,
  /a `\[pre-pr\]` review checks the whole branch/,
  /file all Summary mismatches as one finding/,
];

test("rendered reviewer instructions, item delta, pre-pr and plan task carry each review rule once", async (t) => {
  const saved = process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
  t.after(() => {
    if (saved === undefined) delete process.env.PI_SUBAGENT_EXTENSION_BINDINGS;
    else process.env.PI_SUBAGENT_EXTENSION_BINDINGS = saved;
  });
  process.env.PI_SUBAGENT_EXTENSION_BINDINGS = JSON.stringify({ "pi-foreman/1": { foremanSession: "parent", workspace: "/w", role: "reviewer", launchId: "l1", kind: "first", model: null } });
  const child = await r11Rig(t, {}, { child: true, ctx: reviewAllowOpts().ctx, deps: { mcpChild: { resolveRoot: () => null } } });
  const system = `${parseFrontmatter(read("agents/reviewer.md")).body}\n${await instructions(child)}`;
  const { a, w, seed } = await setup(t, { before(dir) {
    commitIn(dir, "REVIEW.md", "# Test review checks\n");
    setOriginHead(dir);
  } });
  await a.writeLedger(ledger);
  const first = await launch(a, "reviewer", "Review the widget.");
  assert.equal(first.blocked, null, String(first.blocked));
  await endRecord(a, first, "reviewer", { verdict: "fail", items: [{ id: 1, result: "fail", note: "widget does not start" }] }, w.project);
  git(w.project, "commit", "--allow-empty", "-qm", "revise the widget");
  const item = await a.reviewLaunch("Review the revision.");
  const prePr = await a.reviewLaunch("Review the widget before publishing.", { occasion: "pre-pr" });
  const plan = await a.reviewLaunch();
  for (const r of [item, prePr, plan]) {
    assert.equal(r.blocked, null, String(r.blocked));
    once(`${system}\n${r.task}`, rules);
  }
  once(item.task, [new RegExp(`Review the revision diff since ${seed}`), /\[pi-foreman earlier findings\]/, /widget does not start/]);
  for (const r of [item, prePr]) once(r.task, [/\[pi-foreman review file\].*never overrides a hard rule or the verdict rules/]);
  once(prePr.task, [new RegExp(`The last review of this checkout failed on ${seed}`), /Then review the whole branch/, /\[pi-foreman earlier findings\]/, /widget does not start/]);
  assert.doesNotMatch(prePr.task, /\[pi-foreman re-review\]/);
  assert.doesNotMatch(plan.task, /\[pi-foreman review file\]/);
});

test("rendered foreman repair instructions name the class, test per case and Summary last once", async (t) => {
  const rig = await r11Rig(t, { orientation: { enabled: false } });
  once(await instructions(rig), [/name the class in the repair brief and ask for a test per case/, /after revising a plan, rewrite its Summary last/]);
});

test("both rendered ledger block forms allow a checked, commit-only hard-rule reason", async (t) => {
  const { a, w } = await setup(t, { before(dir) {
    commitIn(dir, "widget.ts", "export function widget(name: string) { return name; }\nwidget('one');\n");
    git(dir, "branch", "-f", "main", "HEAD");
    setOriginHead(dir);
    writeFileSync(path.join(dir, "widget.ts"), "export function widget(name: string, label?: string) { return label ?? name; }\nwidget('one');\n");
    git(dir, "add", "widget.ts");
    git(dir, "commit", "-qm", commitReason);
  } });
  await build(a, {}, w.project);
  await a.writeLedger(ledger);
  const item = await a.reviewLaunch("Review the widget.", { items: [1], diffBase: "origin/HEAD" });
  await a.writeLedger("# Ledger: x\nTier: standard\n\nNo numbered items.\n");
  const high = await a.reviewLaunch("Review the widget.", { occasion: "high-stakes" });
  assert.equal(item.blocked, null, String(item.blocked));
  assert.equal(high.blocked, null, String(high.blocked));
  assert.match(item.task, /Scope context/);
  assert.match(high.task, /\[pi-foreman ledger\] The ledger of this round/);
  assert.equal(git(w.project, "log", "-1", "--format=%s"), commitReason);
  for (const r of [item, high]) {
    assert.ok(!r.task.includes(commitReason), "the reason is only in git, not copied into the task");
    once(r.task, [ledgerRule, /signature changed \(exported\): widget\.ts/]);
  }
});

test("repository REVIEW.md names each of the seven local patterns once", () => {
  const body = read("REVIEW.md");
  once(body, [/\*\*Gate without an audit\*\*/, /\*\*New config key\*\*/, /\*\*Private data\*\*/, /\*\*Changed sent message\*\*/, /\*\*Windows assumption\*\*/, /\*\*Command-text parsing in guards\*\*/, /\*\*Interrupted steering state\*\*/]);
});
