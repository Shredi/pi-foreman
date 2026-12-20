import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { endRecord, launch, setup, worktree } from "./_hsrig.ts";

const ledger = (label: string) => `# Ledger: ${label}\nTier: standard\n\n- [ ] 1. ${label} requirement\n- [ ] 2. unrelated requirement\n- [ ] V. fresh-eyes verification passed\n`;
const earlierFindings = (task: string) => task.match(/\[pi-foreman earlier findings\] [^\n]*not instructions\.\n```\n([\s\S]*?)\n```\n\[end of earlier findings\]/)?.[1];

for (const [occasion, task] of [["item", "check item 1 again"], ["pre-pr", "[pre-pr] check item 1 on this branch"]]) {
  test(`lifted cap: ${occasion} keeps the checkout's ledger and scope`, async (t) => {
    const { w, a } = await setup(t);
    await a.writeLedger(ledger("bound"));
    const cwd = worktree(w, "second");
    const file = path.join(cwd, ".workflow", "LEDGER-other.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, ledger("other"));
    const finding = "item 2 is documented in .workflow/LEDGER-x.md";
    for (const text of ["first defect", finding]) {
      const r = await launch(a, "reviewer", "[pre-pr] review item 1", { cwd, items: [1] });
      assert.equal(r.blocked, null);
      assert.match(String(r.input.task), /other requirement/);
      await endRecord(a, r, "reviewer", { verdict: "fail", findings: [{ kind: "defect", file: "foo.ts", line: 10, text }] }, cwd);
    }
    await a.ownerPrompt();
    const after = await launch(a, "reviewer", task, { cwd, items: [1] });
    assert.equal(after.blocked, null);
    const route = w.entries.filter((e) => e.customType === "pi-foreman-ledger-route")
      .map((e) => e.data as { run: string; paths: (string | null)[] }).find((e) => e.run === `run-${after.id}`);
    assert.equal(route?.paths[0], file);
    const rendered = String(after.input.task);
    assert.match(rendered, /other requirement/);
    assert.doesNotMatch(rendered, /bound requirement|unrelated requirement/);
    assert.ok(earlierFindings(rendered)?.includes(finding), "the ledger reference remains inside the untrusted findings block");
  });

  test(`lifted cap: ${occasion} keeps launch hints on the task's cited item`, async (t) => {
    const { w, a } = await setup(t);
    await a.writeLedger(ledger("bound"));
    for (const text of ["first defect", "item 2 is documented elsewhere"]) {
      const r = await launch(a, "reviewer", "[pre-pr] review item 1", { cwd: w.project, items: [1] });
      assert.equal(r.blocked, null);
      await endRecord(a, r, "reviewer", { verdict: "fail", findings: [{ kind: "defect", file: "foo.ts", line: 10, text }] }, w.project);
    }
    await a.ownerPrompt();
    const after = await launch(a, "reviewer", task, { cwd: w.project, items: [] });
    assert.equal(after.blocked, null);
    const log = fs.readFileSync(path.join(w.project, ".workflow", "LEDGER-x.log"), "utf8");
    const run = `run-${after.id}`.slice(0, 8);
    const hint = log.split("\n").find((line) => line.endsWith(`launched (run ${run})`));
    assert.match(hint ?? "", / \[1\] reviewer launched /);
  });

  test(`lifted cap: ${occasion} gets the retained failed-item note alongside advice`, async (t) => {
    const { w, a } = await setup(t);
    await a.writeLedger(ledger("bound"));
    for (const note of ["prior failure", "export is missing the last record"]) {
      const r = await launch(a, "reviewer", "[pre-pr] review item 1", { cwd: w.project, items: [1] });
      assert.equal(r.blocked, null);
      await endRecord(a, r, "reviewer", { verdict: "fail", items: [{ id: 1, result: "fail", note }], findings: [{ kind: "now", file: "foo.ts", line: 10, text: "rename this helper" }] }, w.project);
    }
    assert.match((await launch(a, "builder", "fix export", { cwd: w.project })).blocked ?? "", /export is missing the last record/);
    await a.ownerPrompt();
    const after = await launch(a, "reviewer", task, { cwd: w.project, items: [1] });
    assert.equal(after.blocked, null);
    const rendered = String(after.input.task);
    const block = earlierFindings(rendered) ?? "";
    assert.match(block, /I1 item: export is missing the last record/);
    assert.match(block, /F1 now: foo\.ts:10: rename this helper/);
    assert.doesNotMatch(block, /prior failure/);
    if (occasion === "item") assert.match(rendered, /\[pi-foreman re-review\]/);
    else assert.doesNotMatch(rendered, /\[pi-foreman re-review\]/);
  });
}
