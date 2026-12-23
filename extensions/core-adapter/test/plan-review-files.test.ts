import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { planReviewFiles } from "../findings.ts";
import { planPathsOf } from "../planreview.ts";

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
  ["at sign", "@plan-b.md", "plan-b.md"],
  ["strikethrough", "~~plan-b.md~~", "plan-b.md"],
  ["curly double quotes", "“plan-b.md”", "plan-b.md"],
  ["curly single quotes", "‘plan-b.md’", "plan-b.md"],
  ["German quotes", "„plan-b.md“", "plan-b.md"],
  ["equals label", "plan=plan-b.md", "plan-b.md"],
  ["number label", "1:plan-b.md", "plan-b.md"],
  ["hash", "#plan-b.md", "plan-b.md"],
  ["braces", "{plan-b.md}", "plan-b.md"],
  ["semicolon join", "plan-a.md;plan-b.md", "plan-a.md", "plan-b.md"],
  ["plus join", "plan-a.md+plan-b.md", "plan-a.md", "plan-b.md"],
  ["ampersand join", "plan-a.md&plan-b.md", "plan-a.md", "plan-b.md"],
  ["pipe join", "plan-a.md|plan-b.md", "plan-a.md", "plan-b.md"],
  ["colon join", "plan-a.md:plan-b.md", "plan-a.md", "plan-b.md"],
  ["surrounding pipes", "|plan-b.md|", "plan-b.md"],
  ["em dash", "—plan-b.md", "plan-b.md"],
  ["arrow", "→plan-b.md", "plan-b.md"],
  ["italic label", "*plan:*plan-b.md", "plan-b.md"],
  ["bold label", "**plan:**plan-b.md", "plan-b.md"],
  ["bold capitalized label", "**Plan**:plan-b.md", "plan-b.md"],
  ["marked HTML name", "@plan-b.html", "plan-b.html"],
  ["hyphenated word", "my-plan-b.md", "my-plan-b.md"],
  ["underscored word", "my_plan-b.md", "my_plan-b.md"],
  ["dot in a word", "my.plan-b.md", "my.plan-b.md"],
  ["Unicode letter", "界plan-b.md", "界plan-b.md"],
  ["Unicode digit", "١plan-b.md", "١plan-b.md"],
  ["underscores after a Unicode letter", "界__plan-b.md", "界__plan-b.md"],
  ["Windows path", String.raw`C:\drafts\plan-b.md`, String.raw`C:\drafts\plan-b.md`],
  ["folder with a comma", "drafts,old/plan-b.md", "drafts,old/plan-b.md"],
  ["comma-joined pair of paths stays one visible path", "a/plan-a.md,b/plan-b.md", "a/plan-a.md,b/plan-b.md"],
  ["path with semicolon join", "dir/plan-a.md;plan-b.md", "dir/plan-a.md", "plan-b.md"],
  ["path with pipe join", "dir/plan-a.md|plan-b.md", "dir/plan-a.md", "plan-b.md"],
  ["path with colon join", "dir/plan-a.md:plan-b.md", "dir/plan-a.md", "plan-b.md"],
  ["Windows path with semicolon join", String.raw`C:\x\plan-a.md;plan-b.md`, String.raw`C:\x\plan-a.md`, "plan-b.md"],
  ["bold basename in a path", "dir/**plan-b.md**", "dir/plan-b.md"],
  ["label in the last path part", "a/b:plan-b.md", "a/plan-b.md"],
  ["path with comma join", "dir/plan-a.md,plan-b.md", "dir/plan-a.md", "plan-b.md"],
  ["path keeps a comma in the folder", "drafts,old/plan-c.md", "drafts,old/plan-c.md"],
  ["path without a plan-name boundary in the basename", "dir/my-plan-b.md", "dir/my-plan-b.md"],
  ["joined paths keep the full prefix through the last slash", "x/plan-a.md,y/plan-b.md", "x/plan-a.md,y/plan-b.md"],
  ["strikethrough stays visible before a path", "~~dir/plan-b.md~~", "~~dir/plan-b.md"],
  ["curly quote stays visible before a path", "“dir/plan-b.md”", "“dir/plan-b.md"],
]) {
  test(`planReviewFiles: ${form}`, () => {
    assert.deepEqual(planReviewFiles(`Check ${text}`, null), paths);
  });
}

const marks = [
  "!", '"', "#", "$", "%", "&", "'", "(", ")", "*", "+", ",", ":", ";", "<", "=", ">", "?", "@", "[", "]", "^", "_", "`", "{", "|", "}", "~",
  "“", "”", "‘", "’", "„", "—", "→",
];
for (const mark of marks) {
  const named = (text: string) => planPathsOf(planReviewFiles(`Check ${text}`, null), "scratch");
  const b = join("scratch", "plan-b.md");
  test(`planPathsOf finds bare plans across the mark ${JSON.stringify(mark)}`, () => {
    assert.deepEqual(named(`${mark}plan-b.md`), [b]);
    // With no boundary, underscore joins the two pieces into one legal plan filename.
    if (mark === "_") assert.deepEqual(named("plan-a.md_plan-b.md"), [join("scratch", "plan-a.md_plan-b.md")]);
    else assert.deepEqual(named(`plan-a.md${mark}plan-b.md`), [join("scratch", "plan-a.md"), b]);
  });
  test(`planPathsOf finds plans in a path across the mark ${JSON.stringify(mark)}`, () => {
    // As with bare names, underscore is part of the filename, not a boundary.
    const paths = mark === "_" ? ["dir/plan-a.md_plan-b.md"] : ["dir/plan-a.md", b];
    assert.deepEqual(named(`dir/plan-a.md${mark}plan-b.md`), paths);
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
    const old = [...task.matchAll(/[^\s`'"()<>[\]]*plan-[\w.-]+\.(?:md|html)/g)].map(([file]) => file === "C:plan-b.md" ? "plan-b.md" : file);
    assert.deepEqual(planReviewFiles(task, ledger), [...new Set([...old, ledger])], task);
  }
});
