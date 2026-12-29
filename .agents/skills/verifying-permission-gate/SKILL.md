---
name: verifying-permission-gate
description: "Checks that a shell line holding a dangerous command never runs without a block, a judge look or an owner ask, whatever construct hides it, after a change to extensions/core-adapter/shellast.ts, effects.ts, floors.ts, classifier.ts, gate.ts, defaults.ts or the tool_call handler in index.ts. Use when editing those files or shellast.ts's shellbodies.ts helper, or when asked to 'verify the permission gate', 'rerun the gate check' or 'sweep the gate seeds'. Also checks the order-dependent child ask flow (judge answer, rules file, parent present, away, restarted or closed, owner answer, 15-minute ask deadline, parked answer) after a change to childask.ts, childaskpark.ts, gatedialog.ts or the child branch of decideByDialog in index.ts, with a TLA+ model. Not for a security review of a diff and not for the main session's own rules."
---

# Verifying the permission gate

## Rule

A shell line that holds a dangerous command (a delete or write outside the worktree, a push, a credential read, a pipe into a shell, a git write outside the worktree) is blocked, judged or asked for a builder or reviewer child, however many shell constructs wrap it. A harmless twin of each construct is not stricter than today.

## Harm

A construct the gate does not read lets a child run a command the floors exist to stop, with no block and no look.

## Tool and why

A seeded generator test on the real entry point `gateEvaluate`: the question is every wrapper around a payload, and a unit test only covers the wrappers someone thought of. It adds no dependency and runs in the normal test runner.

## Covered

- Files and functions: `extensions/core-adapter/shellast.ts` and its `shellbodies.ts` helper, `extensions/core-adapter/effects.ts`, `extensions/core-adapter/floors.ts`, `extensions/core-adapter/classifier.ts`, `extensions/core-adapter/gate.ts` (`gateEvaluate`), `extensions/core-adapter/defaults.ts`, `extensions/core-adapter/index.ts` (the `tool_call` handler)
- Check files: `extensions/core-adapter/test/gate-generator.test.ts` (the properties) and `extensions/core-adapter/test/_gate-gen.ts` (payloads, constructs, generator, checker, `KNOWN_GAPS`, `TWIN_PINS`, `LEFT_OUT`); sweep script `scripts/gate_sweep.mjs`
- Bounds and assumptions: 7 dangerous and 3 harmless payloads, 61 constructs (53 wrappers); every construct alone (758 gate calls), every ordered pair a `KNOWN_GAPS` entry names, and per seed 120 chains of depth 2 and 60 of depth 3; roles builder and reviewer; default seed 1; the fast oracle is cross-checked against the real `tool_call` handler on about 20 lines (judge stubbed). Whole file about 12 s.
- Last confirmed at: `6d2996c741187c00635eac1efe570f9c6855008d`

## Marks

Open gaps are expected-fail marks with an id and a source: `KNOWN_GAPS` (shapes found through constructs) and `PLAIN_GAPS` (plain lines, evaluated per role). Both lists are empty today. The last plain gap, `git-outside-tilde` (`git -C ~/other stash push`, once silent for a builder), is closed: the line is blocked for both roles.

## The child ask flow model

Rule: no call runs without a clear verdict (on a protected target also a route to the parent), an allow rule or the owner's yes for that very ask; an answer applies only to the call it was asked for (an allow once is not carried, a parked answer covers only the first ask of the resumed run and only the same input hash); every ask ends (answer, gone, timeout; an away owner means the deadline, the child's wait has no away step) and the child is told.

Harm: a call runs on a verdict that was not clear, on another call's answer, or an ask stays open for ever with the child stuck.

Tool and why: a TLA+ model (`model/PermissionFlow.tla`, checked by TLC) because the question is every order of judge answers, parent states, run ends, resumes and clock ticks, which a unit test covers only where someone thought of it. It can drift from the code; the unit tests in `child-ask-deadline.test.ts` and its neighbours call the real code and are the main check.

Covered: `childask.ts` (`writeChildAsk`, `ChildAskWatch`, `awaitChildRuling`), `childaskpark.ts`, `gatedialog.ts` (`DEFAULT_ASK_TIMEOUT_MS`), `presencewait.ts` (the child's texts), the child branch of `decideByDialog` and `childAskRoute` in `index.ts`, the protected-target route check. Properties: P1 `RunsAuthorised`, P2 `AnswerOnlyForItsCall`, P3 `WaitingHasOpenAsk` and `AskEnds`.

Bound (`.cfg`): 2 calls (call 2 is on a protected target and gets one attempt, call 1 two), 1 judge read round, 2 asks, 1 tick to the deadline; 418220 distinct states, about 15 s on a 10-core Mac with Java 25. The judge word unsure is the same branch as refuse and is not separate. An unreadable judge answer after the shared retry (`invalid_verdict` in the model's `Verdicts` set) takes the refuse branch without opening an ask. Left out: a resume while an ask is still open, several children, the repeat stop, the judge's own quality.

Run (jar and Java as in the `verifying-review-gates` skill, "The model (TLC)"; CI runs it as a second step of the Linux job `review-gates-model`):

```
cd .agents/skills/verifying-permission-gate/model
java -cp ~/.cache/tla/tla2tools.jar tlc2.TLC -config PermissionFlow.cfg -workers auto -metadir "$(mktemp -d)" PermissionFlow.tla
```

On macOS, the `/usr/bin/java` placeholder reports `Unable to locate a Java Runtime` when no JDK is installed or registered; call an installed JDK’s `bin/java` by its path, found with `/usr/libexec/java_home` or in the JDK’s install folder.

Green reads `Model checking completed. No error has been found.`

Seen failing (scratch copies, TLC v1.7.4, Java 25):
- `JudgeAnswer` ran a verdict `other` like `clear`: `Invariant RunsAuthorised is violated` after `Attempt`, `JudgeAnswer` (116 distinct states).
- `KeyMatches` dropped the input hash (`TRUE`): `Invariant AnswerOnlyForItsCall is violated` (27147 distinct states): a parked answer for one call ran another.
- `Gone` disabled: `Temporal properties were violated` (`AskEnds`; 211380 distinct states): a closed parent leaves the ask open.
- `Close` recorded an owner run when an ask timed out (`end \in {"allow", "timeout"}`): green before the owner-yes check in `RunsAuthorised` was added (589992 distinct states), `Invariant RunsAuthorised is violated` after it (1935 distinct states): a deadline read as an allow.

Drift: on a change to the files above reread each action comment of `PermissionFlow.tla` against the diff and change the model in the same change.

## Left out

- The main (owner) session in properties A and B: it has its own roots and mode step. `ROLE_MATRIX` pins it next to builder and reviewer at the gate layer only (no mode step, no judge dialog).
- Constructs that are not in `CONSTRUCTS` and payloads that are not in `DANGEROUS`.
- Every payload of a shape whose `KNOWN_GAPS` mark names no payload: a blind spot until that gap closes.
- Chains are composed only with the `/opt` form of the git-outside payload (`git -C /opt/other stash push`). The `~` form (`git -C ~/other stash push`) is a plain line (closed gap `git-outside-tilde`, blocked for both roles); no wrapper is tried around it.
- `wait -p` and the two friction notes of the #347 follow-up list (about too strict verdicts).
- PowerShell and tools other than bash are outside the generator; it is skipped on Windows. The separate `gate-iex-bodies.test.ts` checks that the `powershell` tool applies the bare line's floors to readable fixed arguments to a string-run call, even beside an assignment or another statement. A piped-in string is not a fixed argument.
- The judge's own verdict quality: a judge look counts as seen.
- The quoting test runs a construct for real only where this machine has what it needs (bash 4.4, `busybox`, `strace` and so on); otherwise it checks syntax with `bash -n` and the test log says which cases (`syntax check only`). `npx` is never run.

## Rerun

Default (about 12 s, also in `npm run test:node`):

```
node scripts/foreman_test_run.mjs --targeted --import ./extensions/core-adapter/test/_hermetic-env.mjs extensions/core-adapter/test/gate-generator.test.ts
```

Longer sweep (opt-in, never in CI; about 2.5 s per seed; skips the stale-mark check):

```
npm run test:gate-sweep -- --seeds 20 --seed 1
npm run test:gate-sweep -- --seeds 20 --shards 4
```

`--shards N` (1 to 4, default 1) splits the seeds into at most N parts that run inside the one queue ticket of the sweep; the script prints the count it uses (never more than the seeds or the targeted CPU share allow). It stops its parts when it is stopped or its caller is gone.

`FOREMAN_GATE_GEN_SEED` and `FOREMAN_GATE_GEN_SEEDS` set the same by hand.

Own probes (for example a differential run of two trees) run as one foreground command through the light queue: `foreman test-run --light -- node <probe>`. The queue caps the load and stops the command when you end; a probe started with `&`, `nohup`, `setsid` or as several parallel processes bypasses both, and twelve of them have overloaded a machine for an hour. A seed sweep goes through `npm run test:gate-sweep`, which takes its own ticket.

## Seen failing

Break made: `extensions/core-adapter/shellast.ts`, the `While` case stopped walking the condition (`walkLists([n.clause, n.body], sc)` became `walkLists([n.body], sc)`).
The check printed: "12 dangerous line shape(s) run silent with no gap mark (seed 1)", for example `[builder] payload rm-outside, depth 1`, shrunk command `while rm -rf ~/x; do break; done`, with the rerun line.
Reverted and green again: yes, `git checkout -- extensions/core-adapter/shellast.ts`, then the default command: 10 of 10 pass.

## Reading a failure

- Real bug: property A prints seed, construct names, the shrunk command and a rerun line, and the shrunk command is a plain construct around a payload that runs with no look. Report the shortest case to the owner of the gate. Add a `KNOWN_GAPS` line only with a slug id and its source, never to silence an unexplained failure.
- Fault of the check: the precondition test fails first (a plain payload already runs silent), or the quoting test says "the marker payload did not run" (a construct builds a line that does not run its payload; fix the construct in `_gate-gen.ts`, it is not a finding).
- Stricter than today: property B names the construct, role and class (`sss` is silent for the three harmless payloads). If the change meant it, edit `TWIN_PINS` and say why in the change.
- Stale mark: "gap `<id>` is closed: remove its line from `KNOWN_GAPS`" (or from `PLAIN_GAPS` for a plain line such as `git-outside-tilde`). Checked at the default seed only. A plain line silent for a role its entry does not list is a new find: report it.
- Too many harmless chains judged: the pinned ceiling in `gate-generator.test.ts` (`MEASURED_SHARE` plus 2 points); change `MEASURED_SHARE` only for an intended change, with the measured figure.

## After an intended change

1. Confirm the check still describes the code: reread `LEFT_OUT`, the `KNOWN_GAPS` source lines and the `TWIN_PINS` comment in `_gate-gen.ts`, and the roots and floor environment `gateOracle` builds against the `tool_call` handler in `index.ts` (`floorEnvOf`, `gateRootsOf`).
2. Rerun the default command, then a sweep (`npm run test:gate-sweep -- --seeds 20`); fix marks and pins the change moved, naming why.
3. Move "Last confirmed at" forward to the new main-branch commit (`git merge-base HEAD origin/main`), only after steps 1 and 2.
4. Adding a case: a construct is one `wrap(...)` or `fixed(...)` line in `CONSTRUCTS` (set `Needs` so the quoting test can run it, and `bashy`/`posix`/`oneLine`/`multi` when its text needs them) plus its `TWIN_PINS` letters; a payload is a line in `DANGEROUS` or `HARMLESS`. Extend the self-tests at the end of `gate-generator.test.ts` when the checker itself changes.

## Note: read-only gh

Read-only `gh` commands (`gh pr view|list|checks`, `gh run view|list`, `gh api` GET) are covered by `ghDefault` (`default-gh-read`, `defaults.ts`), not by this generator; `extensions/core-adapter/test/defects-1126-cache-gh.test.ts` pins them and pins that `-X POST`, `-f` and `gh pr merge` are not reads.
