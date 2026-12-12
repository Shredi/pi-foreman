# Test groups

Read this file for the "Part: test groups" of the repo-audit skill. It holds the map format, the eight checks of a prepare run, the build-tool rules, the tune rules with and without a record, and the cadence.

## Contents

- Map format
- Prepare: the eight checks
- Derive groups by build tool
- Tune with a record
- Tune without a record
- Cadence and the report

## Map format

The harness reads the map from `.agents/foreman-test-groups.json` at the top of the repository, at the commit under test. A prepare run drafts it; the owner merges it. Format, version 1:

```json
{
  "version": 1,
  "groups": [
    { "name": "unit", "command": "npm run test:unit", "inputs": ["src/parser/**", "test/parser/**"] },
    { "name": "e2e", "command": "npm run test:e2e", "inputs": ["test/e2e/**", "src/**"] }
  ],
  "selectAll": ["package.json", "package-lock.json", "tsconfig*.json", ".github/workflows/**", "test/helpers/**"]
}
```

- `version` is 1. `groups` holds 1 to 200 objects. A group's `name` is 1 to 64 characters of letters, digits, `.`, `_` and `-`, unique in the map. Its `command` is a non-empty string. Its `inputs` is a non-empty array of patterns. `selectAll` is an optional array of patterns. The file is at most 256 KB and a symlink counts as malformed. Keys the harness does not know are ignored.
- Paths are relative to the repository top, with `/` separators, and match case-sensitively. `*` matches within one path segment, `?` one character, and `**` as a whole segment any number of segments. A pattern with no `*` or `?` matches that path and everything below it. There are no braces, negation or character classes.
- A changed path that matches a `selectAll` pattern, is the map file itself, or matches no group's `inputs` selects every group. Name such paths in the report; do not widen a group to hide them.
- A group's `command` must equal the command line a run records, after whitespace is collapsed (trimmed, each run of whitespace one space). A group matches only a run started with exactly that line. A node-mode run (test files passed to the targeted runner) carries extra flags and matches no group.
- Take each `command` from the `command` field of the suite rows in the record (see "Tune with a record"). That field is cut to 120 characters and a cut value ends in `…`, so it cannot be copied as it is. For a cut value, take the full line from the script or CI file and say so in the report; with no history at all, take the line a person types and say that.
- Where the repository documents the harness's own rules for the map, read that section first. In pi-foreman it is `docs/tools.md`, "Test group map (measuring only)"; the harness's documentation wins over this file on harness behaviour.

## Prepare: the eight checks

Run all eight on the tree, in this order. Each row gives the finding and the proposal.

| # | Check | How to check | Proposal when it fails |
| --- | --- | --- | --- |
| 1 | Each group runs alone | Run each group's command on a clean checkout, with no other group run first. | A group that fails alone needs a setup step: add it to the group's command, or merge the two groups that depend on each other. |
| 2 | Run time per group | Time each command, or read `ended` minus `acquired` from the suite rows of the record. | A group that takes most of the total time: split it by folder or module. Groups of a few seconds each: merge them. |
| 3 | Single-file command | Check whether the runner takes one test file as an argument. | Without one, the group is the smallest unit. Say so, and name the file-level command as a later step. |
| 4 | Hidden inputs | Grep path literals per group by top-level folder first. Then read the imports only of files that name a path outside the group. Also grep for whole-folder scans (`rglob`, `os.walk`, `**` globs), import-path changes (`sys.path` inserts, `parents[n]` or `__file__`-relative reads, `../` imports) and reads by the setup or install code a suite runs. An input missing from a group is a miss risk; a broader claim is safe, so widen when unsure. | Add each path to the group's `inputs`. A path that many groups read goes to `selectAll`. |
| 5 | Shared rigs | Find the helpers imported by the tests of two or more groups. | Move a shared rig to `selectAll`, or split it so each group imports only the part it needs. |
| 6 | Select-all paths and change frequency | List the `selectAll` patterns and count the commits in a window that touched each one (`git log --since=<date> --name-only --format=%h -- <paths>`). | A pattern that changes often and so selects every group: narrow it only with evidence, as a `DECISION:` line. A path that no group claims: add it to the group it belongs to. |
| 7 | CI jobs | Read the CI config. Does each group run as its own job, named like the group? | When not, the CI cannot name the group of a failure. The session names it by hand when it labels a miss (the `group` field of `foreman_test_miss`). When CI splits jobs by operating system, say so. |
| 8 | Unstable tests | Run a suite twice on the same tree, and read the CI history for a test that failed once and passed once on the same commit. | List it under unstable tests. Do not decide a group from it. A too-tight time bound is a proposal for a separate change. |

The output of a prepare run has four parts:

1. The eight-check table, filled in.
2. The draft map, in a JSON block with the shape of the example above, valid against the format.
3. A split list: each slow group with the folders or modules to split it by, and each shared rig with the split.
4. The hidden inputs still open: paths a check could not place, and why.

The skill writes nothing in the repository. The draft goes into the report.

## Derive groups by build tool

Each rule below is general knowledge and is marked unchecked. Try it on a real repository before relying on it.

- **npm or node.** One group per test script or per CI suite command. Inputs: the test folders, the source folders those tests import, and the files they read (grep for file reads, directory walks and spawns). `selectAll`: the lock file, the package file, the TypeScript config, the CI workflow folder and the shared test rigs.
- **Cargo workspace (unchecked).** `cargo metadata --format-version 1 --no-deps` lists the members. The full `cargo metadata --format-version 1` lists the path dependencies (packages whose `source` is null). One group per member, with the command `cargo test -p <crate>`. Inputs: the crate's folder and the folders of its path dependencies. `selectAll`: the root `Cargo.toml`, `Cargo.lock`, `rust-toolchain` or `rust-toolchain.toml`, and `.cargo/**`.
- **Maven (unchecked).** The modules are the `<modules>` of the root `pom.xml`. One group per module, with the command `mvn -pl <module> -amd test`. Inputs: the module's folder. `selectAll`: the root `pom.xml`, the wrapper and the shared parent POMs.
- **Gradle (unchecked).** The projects are the includes of `settings.gradle` or `settings.gradle.kts`. One group per project, with the command `./gradlew :<project>:test`; dependents follow from the project dependencies. `selectAll`: the root build and settings files, the wrapper, the version catalog and the shared build logic.

## Tune with a record

The record is the harness's state folder: `<agent dir>/pi-foreman/state/test-history/`, with `history.jsonl` and `misses.jsonl` and their archives (`<stem>-<time>.jsonl`, read them too). Only the main session can read it. A child cannot: a child is refused the state folder. The main session reads the records and writes a filtered extract into the child's scratch folder; the child works from that extract.

Filter the rows to this repository:

- A miss row (`row: "miss"`) belongs to the repository when its `host` and `repo` (owner/name) match.
- A history row belongs to it when its `repo` equals the real path of the repository's git common directory (`git rev-parse --git-common-dir`, resolved with realpath). Every linked worktree shares that path.
- A cause row (`row: "cause"`) belongs to the miss row with the same `id`. The last cause row per `id` wins. A miss with no cause row is `unknown`.

Fields used:

- Miss row: `id`, `host`, `repo`, `pr`, `head`, `failed` (`name`, `runId`, `conclusion`), `changedPaths`, `groups`, `wouldSelect`, `selectAllBy`, `local`, `candidate`, and `missedGroup` when present. `missedGroup` is set only when a failed check is named like a group; it is empty when the CI jobs are not named by group.
- Cause row: `id`, `cause`, `failingTest` and `group` when given.
- Causes: `map-gap`, `other-system-only`, `unstable`, `base-broken`, `ci-fault`, `unknown`.
- History row of a full-suite run: `command`, `group`, `wouldSelect`, `tree`, `exit`, `acquired` and `ended`. `wouldSelect` is written only by full-suite runs. Run time is `ended` minus `acquired`; a row with `acquired` null is left out of the time sums.

Steps:

1. Only a miss whose last cause is `map-gap` changes the map. Its failing group is the group that holds the failing test (the cause row's `group`, or the check's name when it is a group).
2. Propose the smallest widening: add the changed path to that group's `inputs`. When several groups need the path, add it to `selectAll`.
3. Narrow the map (drop a pattern or an input) only with evidence from the window: rows showing that the path never mattered. Mark each narrowing as a line `DECISION: <what and why>` for the owner. The tune never narrows on its own.
4. Report, with the window and the counts:
   - Catch rate: among the failed CI runs with a change-caused fault (a cause other than `unstable`, `base-broken`, `ci-fault` or `unknown`), the share whose `wouldSelect` held the failing group. Give both counts. The without-record rate drops the same kinds of run, by recurrence.
   - Saved share of test time: the run time of the groups a change would not select, against the run time of all groups, from the suite rows. Name the method and the runs counted; this is an estimate.
   - Unstable tests: the `unstable` causes, and the tests that failed and passed on the same `tree` with a different `exit`.
   - Rows still `unknown`: the count.
   - Selection share: the share of commits in the window (or of replayed runs) that select every group. A high catch rate with near-total selection means little.

## Tune without a record

Use this when the repository has no record: the stable release line, a host other than GitHub, or a repository before measuring has begun. It is also the replay of a new draft map against past failures.

1. List the failed runs: `gh run list --status failure --limit 100 --json databaseId,headSha,headBranch,event,createdAt`.
2. Skip, and count each skip by reason: dependency-update changes (a bot as author, or an update title), cancelled runs, and runs whose failing log names no test.
3. Gather the jobs once, in one script: for each remaining run, `gh run view <id> --json jobs`, with a per-call timeout, written to a cache file that the analysis reads. Take `--log-failed` only for runs whose failing step name does not map to a group. In that log keep only the test file names of the failed step's file type, because logs also name helper files.
4. Take the changed paths: for a PR run, the head against its merge-base (`git merge-base <head> origin/<base>`, then `git diff --name-only <merge-base> <head>`). A PR's current file list is only an approximation of an older head; the report says so. For a push or `workflow_dispatch` run, `git diff-tree --no-commit-id --name-only -r <sha>` when the commit exists locally; otherwise count the run as not replayable.
5. Would the map have selected the group that holds the failing test? Use the draft or current map. A group is selected when a changed path matches its `inputs`; every group is selected when a path matches `selectAll` or no group claims it.
6. Matching a job to a group is an inference, unless the job and the group have the same name. Say which one you used.
7. Report the counts and the proposals, with the same narrowing rule as the record: `DECISION:` lines only.

Without cause rows, report two catch rates: the raw catch rate (replayed failed PR runs whose `wouldSelect` held the failing group, over those runs), and the rate after dropping the runs whose failing test failed on 3 or more unrelated branches or in a main-push cluster. A would-be miss on such a test is an `unstable` finding, not a widening. Also report the share of commits in the window (or of replayed runs) that select every group: a high catch rate with near-total selection means little.

## Cadence and the report

- The first line of every report is `# Test groups <YYYY-MM-DD>: <prepare or tune>`, with the date of the run.
- The main session writes the report, never a child: a child writes only in its own worktree, scratch folder and output folder. The report goes to a notes folder outside every task worktree, the same on every run. In a pi-foreman checkout the suggested folder is `.workflow/audits/test-groups/` in the main checkout (the parent of the git common directory), with reports named `YYYY-MM-DD.md`.
- Before a run, find the newest earlier report in that folder. If it is less than 14 days old, reply with one line, `test groups: skipped, last run <date>`, and write nothing. With no notes folder or no earlier report, the run goes ahead.
- Scheduling is the owning session's job, not this skill's. The owning session sets a weekly `foreman_wait` timer with `every: "168h"` (the harness maximum). Each firing runs this part, and the 14-day skip makes the rhythm two weeks.
