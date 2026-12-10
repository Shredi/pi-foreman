// D38: one full-suite rule per role. The reviewer runs full suites (the re-review line leaves the rerun to its judgement),
// the builder runs targeted tests, and the foreman rules say not to ask a builder for a full suite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { reReviewLine } from "../ledgerblock.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p: string) => readFileSync(root + p, "utf8");

const FORBIDS = [/not the full suites?/i, /do not run[^.\n]*full suites?/i, /only the targeted tests/i, /no tsc or full suites/i];

test("D38: the reviewer role file names the full suite and does not forbid it", () => {
  const text = read("agents/reviewer.md");
  assert.match(text, /foreman test-run --detach -- <suite command>/);
  for (const re of FORBIDS) assert.doesNotMatch(text, re);
});

test("D38: the rendered re-review line does not forbid full suites", () => {
  for (const sha of ["abc123", null]) {
    const line = reReviewLine(sha);
    for (const re of FORBIDS) assert.doesNotMatch(line, re);
    assert.match(line, /full suites again when the fix since the last review can affect them/);
  }
});

test("D38: the builder file and the foreman rules both say the reviewer runs full suites", () => {
  assert.match(read("agents/builder.md"), /full suites run once per change in the reviewer's review/);
  assert.match(read("instructions/foreman.md"), /ask a builder for targeted tests only, not a full suite[^.\n]*the reviewer runs them/);
});

test("D219: the role files name `foreman test-run`, not the script path", () => {
  for (const f of ["agents/builder.md", "agents/reviewer.md"]) {
    const text = read(f);
    assert.match(text, /`foreman test-run /);
    assert.doesNotMatch(text, /foreman_test_run\.mjs/);
  }
  assert.match(read("agents/reviewer.md"), /foreman test-run --wait <id> --max 200/);
  assert.match(read("agents/builder.md"), /foreman test-run --targeted <node args and files>/);
});

test("D183/D184/D221: reviewer names foreman_copy; both roles say read transcripts with the read tool; builder never stashes", () => {
  assert.match(read("agents/reviewer.md"), /^tools:.*foreman_copy/m);
  for (const f of ["agents/builder.md", "agents/reviewer.md"]) assert.match(read(f), /transcripts.*with the read tool/);
  assert.match(read("agents/builder.md"), /never use `git stash`[^.\n]*shared by all linked worktrees/);
});

test("D224: the foreman instructions state the 1000-character item limit", () => {
  assert.match(read("instructions/foreman.md"), /at most 1000 characters[^.\n]*keep evidence in a file and link it/);
});

test("D219: role files are generic; this repository's suites and preloads live in docs/development.md", () => {
  const reviewer = read("agents/reviewer.md");
  assert.match(reviewer, /foreman test-run --detach --/);
  assert.match(reviewer, /Short checks[^.\n]*foreman test-run --detach --light -- <cmd>[^.\n]*--wait[^.\n]*full suites stay without `--light`/);
  assert.doesNotMatch(reviewer, /FOREMAN_TEST_DETACH=1/);
  assert.doesNotMatch(reviewer, /npm run test:node/);
  assert.doesNotMatch(read("agents/builder.md"), /_hermetic-env\.mjs/);
  const dev = read("docs/development.md");
  for (const s of ["foreman test-run --detach --light -- <cmd>", "FOREMAN_TEST_LIGHT_SLOTS", "FOREMAN_TEST_LIGHT_MAX_MINUTES"]) assert.ok(dev.includes(s), s);
  for (const s of ["--import ./extensions/core-adapter/test/_hermetic-env.mjs", "--import ./tests/installer/_hermetic-env.mjs", "foreman test-run --detach -- npm test", "foreman test-run --detach -- npm run test:node"]) assert.ok(dev.includes(s), s);
});

// test reuse: the builder's final suite run and the reviewer's reuse rules
test("test reuse: the builder runs a final suite run only when the task asks, after a commit, through test_run", () => {
  const text = read("agents/builder.md");
  assert.match(text, /not the full suites unless the task asks for a final suite run/);
  assert.match(text, /Final suite run, only when the task asks for it/);
  assert.match(text, /a builder that works on one part beside others is not asked/);
  assert.match(text, /after the fast check, commit[^.\n]*then start each full suite[^.\n]*through the `test_run` tool/);
  assert.ok(!text.includes("such a task also says to commit"), "the ask implies the commit");
  assert.match(text, /`command` in the spelling the doc names, because `tests` is always targeted/);
  assert.match(text, /Report each suite's run id \(or reused id\) and result/);
  assert.match(text, /a full suite is never part of it/);
});

test("test reuse: the foreman rule names the lone builder as the exception", () => {
  const text = read("instructions/foreman.md");
  assert.match(text, /the reviewer runs them; ask a lone builder to run them once\./);
});

test("test reuse: the reviewer counts a builder-named id only through its own `reused run` line and can switch reuse off", () => {
  const text = read("agents/reviewer.md");
  assert.match(text, /A run id the builder or foreman names counts only through a `reused run` line in your own output/);
  assert.match(text, /FOREMAN_TEST_REUSE=0 foreman test-run --detach -- <cmd>/);
  assert.match(text, /Start suites through the `test_run` tool/);
  for (const re of FORBIDS) assert.doesNotMatch(text, re);
});

test("test reuse: the docs name the reuse rule, the gaps and the roles", () => {
  const dev = read("docs/development.md");
  assert.match(dev, /the same repository \(`repo`/);
  assert.match(dev, /`envKey`/);
  assert.match(dev, /Accepted gaps: git-ignored files/);
  assert.match(dev, /the opt-in `test:gate-sweep` and `test:parity-fuzz` and the local aggregate `test:ci` are not CI jobs/);
  assert.match(read("docs/review.md"), /named by its run id, which the reviewer reads only from its own `reused run` line/);
  assert.match(read("docs/roles.md"), /a single builder whose task asks for it runs each full suite once on its committed final files/);
});

test("test reuse: the reviewer reads and judges the ignored lists of a reuse from another working copy", () => {
  const text = read("agents/reviewer.md");
  assert.match(text, /second line, `from <cwd>; ignored only there: …; only here: …; in both: …`[^.\n]*the runner does not judge the files git ignores, so you do/);
  assert.match(text, /decide whether an entry can change the result: an environment such as `\.venv\/`, an install folder with `\(no record\)`, a local config file, build output the suite does not rebuild, a module built in place/);
  assert.match(text, /A folder marked `\(record: …\)` and caches such as `__pycache__\/` are no reason to doubt/);
  assert.match(text, /When you doubt a pass \(such an ignored entry, an `unknown` or a capped list, the change touches the test runner/);
  assert.match(text, /FOREMAN_TEST_REUSE=0 foreman test-run --detach -- <cmd>/);
});

test("test_run waits: the reviewer calls wait again on a not-finished result and loops no waits in a codemode script; the builder's foreground suite names the bash form or the not-finished result", () => {
  const reviewer = read("agents/reviewer.md");
  assert.doesNotMatch(reviewer, /--max 540|max: 540/);
  assert.match(reviewer, /`not finished`[^.\n]*call `action: "wait"` with that id again/);
  assert.match(reviewer, /no test wait in a loop inside one codemode script/);
  const builder = read("agents/builder.md");
  assert.match(builder, /foreground goes through the bash form `foreman test-run -- <cmd>` with a bash `timeout`, or through `test_run`[^.\n]*`not finished`/);
});
