import assert from "node:assert/strict";
import { test } from "node:test";
import { planReviewFiles } from "../findings.ts";

for (const [form, text, ...paths] of [
  ["bold", "**plan-b.md**", "plan-b.md"],
  ["italic", "_plan-b.md_", "plan-b.md"],
  ["plan: prefix", "plan:plan-b.md", "plan-b.md"],
  ["comma without space", "plan-a.md,plan-b.md", "plan-a.md", "plan-b.md"],
  ["bold path", "**.workflow/scratch/plan-b.md**", ".workflow/scratch/plan-b.md"],
  ["backtick", "`plan-b.md`", "plan-b.md"],
  ["trailing bold", "plan-b.md**", "plan-b.md"],
  ["trailing italic", "plan-b.md_", "plan-b.md"],
  ["trailing period", "plan-b.md.", "plan-b.md"],
  ["closing parenthesis", "plan-b.md)", "plan-b.md"],
  ["italic path with a leading underscore in its folder", "__drafts/plan-b.md_", "_drafts/plan-b.md"],
  ["comma after a bold path", "**dir/plan-a.md**,plan-b.html", "dir/plan-a.md", "plan-b.html"],
]) {
  test(`planReviewFiles: ${form}`, () => {
    assert.deepEqual(planReviewFiles(`Check ${text}`, null), paths);
  });
}

test("planReviewFiles retains the old matches for existing review task forms", () => {
  const ledger = ".workflow/LEDGER-widget.md";
  const rel = ".workflow/scratch/plan-widget.md";
  const cases = [
    // Loop stop (loop-stop-plan-key); form check (planform-launch, html-plan-adapter).
    "[plan-review] review .workflow/scratch/plan-gadget.md",
    `[plan-review] review @${rel}`,
    `[plan-review] review ~/${rel}`,
    "[plan-review] review .workflow/scratch/plan-widget.html and .workflow/scratch/plan-widget.md",
    // Plan-review claim gate (plan-claim-check); launch files and plan reads (plan-review-lost-verdict, plan-review-launch-cwd).
    `[plan-review] review ${rel} and .workflow/scratch/plan-other.md`,
    "[plan-review] review plan-widget.md",
    `[plan-review] review ./${rel}`,
    `[plan-review] review /work/widget/${rel}`,
    // Augmented facts (planreview-diff, planreview-task-reference); snapshot selection (show).
    `[plan-review] review ${rel}`,
    "[plan-review] review .workflow/scratch/plan-two.md",
    "[plan-review] review plan-one.md",
    "[plan-review] review /work/widget/plan-elsewhere.md and plan-missing.md and the code",
    "review something else",
    // Other existing path shapes, with ambiguous punctuation left in paths.
    String.raw`Read C:\x\plan-a.md and C:plan-b.md`,
    "Read _drafts/plan-a.md, plan-migrations/plan-b.html and drafts,old/plan-c.md",
    "Read plan-a.md,plan-b.md/_drafts/plan-c.md",
    "Read `plan-a.md` (plan-b.html) and plan-a.md.",
    "Read my-plan-a.md and lib/my-plan-b.md",
  ];
  for (const task of cases) {
    const old = [...task.matchAll(/[^\s`'"()<>[\]]*plan-[\w.-]+\.(?:md|html)/g)].map((m) => m[0]);
    assert.deepEqual(planReviewFiles(task, ledger), [...new Set([...old, ledger])], task);
  }
});
