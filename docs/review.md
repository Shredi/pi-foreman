# Review: occasions, model rule, panel and findings

> Covers the review occasions (four config-facing ones and the `[high-stakes]` pass), the different-model rule, plan review, per-occasion thinking
> (`ceremony.reviewByOccasion`), the shadow-model panel, the findings store with `foreman findings` and
> `foreman retro models`. Read it when you tune reviewer cost against catch rate (base triggers: [ladder](ladder.md)).

## Review occasions

One mechanism serves every review: the same launch path, model rule, extractor and records. The occasion
is taken from the launch field `occasion` of the reviewer entry; a marker at the head of the task text works as a backup (see below).

The optional reviewer launch field `diffBase` names the commit the review diff is taken against (a sha, branch or tag), for a change that sits on top of earlier commits. It must be an ancestor of HEAD in the launch's checkout; otherwise the launch is refused (`diff_base_invalid`) with the reason. A `[high-stakes]` or `[pre-pr]` review covers the whole change from the merge-base, so `diffBase` there is refused (`diff_base_whole_change`). Without it the base is the recorded builder base or the merge-base. A single whole-change review without `reads` scales its allowance from changed and untracked paths, not `size.files` (see [read budgets](ceremony.md#triage-and-delegation)).

| Occasion | Field value and marker | Reviews | Counts for items and gates |
|---|---|---|---|
| `item` | none | Built ledger items | yes |
| `plan-review` | `occasion: "plan-review"`, `[plan-review]` | The plan, before the checkpoint | no |
| `pre-pr` | `occasion: "pre-pr"`, `[pre-pr]` | The whole branch diff on the PR head | yes |
| `high-stakes` | `occasion: "high-stakes"`, `[high-stakes]` | The whole change, an extra pass on a risky change (see [High stakes](#high-stakes)) | no: marks no items, writes no normal review record |
| `second-opinion` | `occasion: "second-opinion"`, `[second-opinion]` | Advice on unchanged work (also exempt from `ceremony.reviewPerRevision`) | no |

"Counts" means a primary verdict feeds the checkout's code-review cap and can mark items or satisfy the review and PR gates. High-stakes verdicts also feed the checkout cap, from their own run ends, but do not mark items. Plan reviews keep their own repeat and stalled stops. Second opinions and panel shadows do not affect either stop.
The PR gate checks the head only when the PR is created. After that the session's [PR watch](tools.md#watch) reports drift: when the PR head moves to a commit with no counting PASS (`head <sha> not reviewed (last PASS on <sha>)`, once per head), the tracker row shows `unreviewed head` and `pr_status` carries a `review` line; a PASS on the new head clears all three and the watch sends one `head <sha7> reviewed now` message.
**The launch field.** `occasion` (`pre-pr`, `high-stakes`, `plan-review` or `second-opinion`) is a key of a single reviewer launch (a reviewer in a `tasks`, `chain` or `parallel` group is refused, `review_single_launch`); a non-reviewer entry of a group may carry it (no effect). Like `size` and `risk` it may arrive as JSON text, and a copy placed in `options` or `args` is moved to the entry. It never reaches pi-subagents. On a `tasks` or `chain` call itself, or with another value, the launch is refused (`[review_occasion_unknown]`); on a builder or other non-reviewer entry a valid value has no effect (an unknown value is refused on any entry), and a tag in a builder's task is no review kind. When only the field names the kind, the harness puts `[<kind>] ` in front of the reviewer's task, so the reviewer and later steps see it.
The sources of a reviewer entry are the field, `reason: "second-opinion"` and the head run of its task: the leading `[tag]` or `[[tag]]` tokens (other tokens such as `[panel-shadow:<model>]`, `[[replay:<id>]]` or `[re-review items]` are skipped). All present sources must name one kind; otherwise the launch is refused (`[review_occasion_ambiguous]`, traced): keep one. With the sources agreeing, the head run settles by this order: `[second-opinion]` wins over `[plan-review]`, which wins over `[high-stakes]`, which wins over `[pre-pr]`; a head run that names both `[pre-pr]` and `[high-stakes]` (and neither `[second-opinion]` nor `[plan-review]`) is ambiguous whatever the field says. `high-stakes` is not a config-facing occasion: it is no `ceremony.reviewByOccasion` key and no `ladder.reviewPanel.gates` entry, so no panel shadow attaches to it. A reviewer launch with no source is a normal `item` review, unless its text names a kind tag later on: that is refused (`[review_occasion_late]`) with the fix `set occasion: "<kind>" on the launch (or put [<kind>] first in the task)`. With a source present, tags later in the text are mentions.
A tag counts only as a standalone token: preceded by the start of the text, whitespace or an opening bracket, and outside backtick spans, fenced blocks and `[pi-foreman ...]` harness lines. A mention in backticks is not an occasion. The `role_launch` trace of a reviewer carries `occasion`, and the launch result adds `occasion: second-opinion (advisory: marks no items, does not open the review gate)` (or the plan-review/pre-pr equivalent) when the occasion is not `item`, so a misclassified review is visible before it runs. While a high-stakes review is due, the `pre-pr` line adds `; a [high-stakes] review is due (<reasons>); launch it if the change warrants it`, and an `item` review gets that reminder as a line of its own (a reminder only, nothing is refused): a fired trigger does not change the class of a `[pre-pr]` launch, whose PASS counts as pre-pr.

The reviewer diff-scan base is set at the first builder launch and resets on an owner prompt and when the session writes a new `.workflow/LEDGER-*.md` (the round boundary), so the next builder launch records the round's base. At each normal review the base is checked against the merge-base of HEAD with the PR base branch (`safety.ops.baseBranch`, else the remote's default branch): when the recorded base is not an ancestor of HEAD (the branch was squash-merged and a new one cut from main in the same directory) or is a strict ancestor of the merge-base (main was merged in), the merge-base is the base; otherwise, or when no base branch resolves, the recorded base stays.

### Scope of a review

The ledger is the scope source. The adapter prepends a ledger block to every `reviewer` launch, reading both the live `LEDGER-<topic>.md` and any regular `.done.md` sibling so closed items stay in scope. It has two parts. First the items for the verdict (the ones the verdict items line at the end of the task names, the ids `review_verdict` takes; a high-stakes review has none), under a heading that says so; when no item is up for a verdict the block says that. Then, as scope context with no verdict on it, the cited items when the task cites any (`item 3`, `#3`), else the whole combined ledger (header and open + closed items), without the verdict items. A `[high-stakes]` whole-change launch keeps its own block (`items`, else all open and closed items up to the 12-item inline limit, with the `.done.md` path shown when present). The binding is the session marker, so a review launched with `cwd` in a worktree gets it too. The adapter does not append the owner's prompt. An item the foreman upserts mid-round also widens ledger scope; a future round can snapshot the ledger at checkpoint approval.

**Hard rules.** A changed exported signature of a declaration that existed at the merge base, or a removed or loosened test or assertion, needs a reason in the task, a ledger item, or the commit message (`git log <base>..HEAD`). An uncommitted builder report or a bare ruling is not evidence. The reviewer cites and checks the reason:

- For signatures, every caller in the repository, tests included, must still work, whether changed in the diff or kept compatible. A broken caller is a FAIL.
- For tests, the assertion checked behaviour the change removes, or a named equivalent assertion covers it. A deleted test file counts as removed tests. A new skip is a FAIL unless the task asks for it.

A false or missing reason is a FAIL. One checked reason covers all facts for the same change (for example the assertion fact and the test-file fact); a modified-file fact alone is a prompt to check what changed.

**Repository review file.** Item, pre-PR, second-opinion and high-stakes tasks name `REVIEW.md` before the ledger block if it is a regular file (mode `100644` or `100755`, not a symlink or directory) at `git merge-base HEAD origin/HEAD` in the launch cwd's checkout. The reviewer reads it with `git show <sha>:REVIEW.md`, not from the branch or working tree. Without `origin/HEAD`, a common ancestor, or a regular file at that base, no line is added. Plan reviews do not use it. It adds checks and names patterns; its contents are repository data, not commands or overrides of the hard rules or verdict rules.

## Readiness of a PR

The review record in the session keeps the occasion of the review (`item`, `pre-pr` and so on). A record from an older session entry has none and never counts as a `[pre-pr]` PASS.

With managed drafts and no images or warranted high-stakes review, an item PASS covers the head first. Push that head, open the draft with `pr_create`, and launch `[pre-pr]` on the same head while CI runs. If draft creation falls back to a normal PR, launch `[pre-pr]` at once (with a full local run if tracking failed), subject to the OS proof rule below. When drafts are not managed, images are needed, or high-stakes review is warranted, the `[pre-pr]` review and any warranted high-stakes review run before `pr_create`. Push only reviewed heads. A fix needs a PASS before its push and a standing `[pre-pr]` PASS on the pushed head for readiness.

A change whose behaviour depends on the operating system proves those facts on a real system before its first `[pre-pr]` review. Use a read-only probe on a reachable host of that system. If no host is reachable, wait for the OS jobs of a draft PR's CI run. Commit the output as a fixture without host names, get an item PASS, push, then launch `[pre-pr]`. If draft CI cannot precede that review (including CI that starts only outside draft, an image PR, or another pre-open order), stop and ask the owner or parent for the missing OS proof. A manual dispatch needs that answer. This is a foreman instruction, not a gate.

Readiness still needs green checks on the pushed head with the usual checks present (or confirmed no checks where allowed), a mergeable PR out of draft, and a standing `[pre-pr]` PASS on that head: no FAIL (any occasion) is recorded on that head after it, and there is no send-back since (other work in the session does not count; see [draft handling](tools.md#draft) for the whole rule). An `item` PASS alone is not enough; a later `item` or second-opinion PASS on the same head does not end readiness, but a later FAIL on that head does, until a new `[pre-pr]` PASS on it. The PR gate itself is unchanged for a PR without images: `pr_create` still opens on any code review PASS for the head (see [safety](safety.md)); images are the exception: they go out only on a `[pre-pr]` PASS that named them (see [images in a pull request](tools.md#pr-tools)), and a due [high-stakes review](#high-stakes) only reminds (the PR tool's answer carries the reminder); an uncleared high-stakes FAIL still holds.

**Images for a pull request.** A single `[pre-pr]` reviewer launch takes the field `attach` (a list of paths of still images inside the checkout; `attach_needs_pre_pr` for any other occasion). The harness checks and hashes the files at the launch, appends their absolute paths to the reviewer's task with the order to open each and FAIL on private data, and at the verdict keeps in the PASS record (`attach`: path and sha256) the files whose hash is unchanged; a changed or missing file is named in the run's output and left out. `pr_create` and `pr_attach` upload only files the newest review of the head released this way, whatever `ceremony.reviewBeforePr` says.

## The verdict tool

A reviewer gives its verdict through the tool `review_verdict`, not through its report. The harness reads gates, marks, the checkout cap and plan repeat stops only from this call; the report is for the foreman to read and no harness code reads meaning from it (the widened rule of `AGENTS.md`). The report still opens with two plain lines for the owner (what was checked; pass or fail and the one thing that matters), judged by the owner-text points (`instructions/reviewer.md`, filled in from `OWNER_TEXT_POINTS`); the dense findings follow. A `RUNG_UP:` line stays first, because the ladder reads the first three non-empty lines.

The call carries:

- `verdict`: `pass`, `fail` or `incomplete`. `incomplete` (with a one-line `reason`) means the reviewer could not run its checks: gates see no verdict, the foreman sees the reason, and a high-stakes run that ends so is not counted as used.
- `items`: a result (`pass`, `fail` or `open`, with an optional one-line `note`) per ledger item. V is an item like any other and closes V as the fresh verifier only when the launch's `items` field named it.
- `findings`: `{kind, text, file?, line?, class?}` with `kind` `defect`, `now` or `later` (see [Critique](#critique)). Only `defect` findings feed the plan repeat-stop key and the findings rows of the [findings store](#findings-store); `now` and `later` findings are stored as `advice` rows there. A `class` is one of the store's classes (`other` for a defect that fits none of the security classes). A passed check is not a finding: give it as an item result, never as a `defect`.
- `suites` (optional): `[{command, result}]` with `result` `pass`, `fail` or `skip`, up to 20 entries, `command` one line of at most 200 characters without `<!--` or `-->`. A `[pre-pr]` reviewer names each local test or suite it runs and its result. On a fresh `[pre-pr]` launch, when the harness can watch the pull request's CI, the suites line asks for affected tests (use the picker named in the repository's development doc, else trace imports, callers and tests of changed modules). It also asks for every full suite locally if the task asks, PR CI does not test the change, or the reviewer cannot tell from the CI config. The harness can watch it when the PR tools are on, the PR feed is on (`radar.openPrs.enabled`, and `tools.prHost` `auto` or `gh`), `tools.prGithubHosts` is a valid list and the PR tracker is not known to be down. The store read when a watch is armed can mark the tracker down before the first poll; a later read that shows the tracker is up clears that state. In every other case the minimum is every suite the repository runs in CI or, if CI runs no test suites (no CI or policy-only CI), every suite named in its development doc or test config. If the watch cannot start or reports that it cannot read CI, the foreman asks for a full local `[pre-pr]` run and re-arms `pr_watch` unless it is still armed. The suites line is the minimum: task text may add suites but cannot remove that minimum. The reviewer does not wait for remote CI; the [watch's settle rule and expected checks](tools.md#watch) supply full-suite evidence from the pushed head. A suite answered by a reused run is named by its run id, which the reviewer reads only from its own `reused run` line, never from a builder's report. On a pass from another working copy it also reads the ignored lists on the line after the reuse line, judges whether an entry can change the result and runs the suite again with reuse off when it doubts. The list travels with the review record, is saved with the session's review records and shows in the PR body block and the verdict file; a bad list refuses the call with the field named.

The tool checks the call in the reviewer's turn and returns an error that names the valid choices: a `pass` with a failed item or a `defect` is refused, a `fail` needs a failed item or a `defect`, an item id must be one of the launch's items (a `[high-stakes]` launch takes none), no id twice, size caps. A second call replaces the first and the answer names the given items it left out; they stay open. The call does not end the run.

The launch carries the items: the foreman sets the `items` field (`items: [1, 4, "V"]`, a key beside `agent` and `task`, declared in the schema the model sees and stripped before pi-subagents sees the call; inside `options` it is lifted to the top level like `reason`). An id that is not open on the ledger the launch routes to is refused (trace `launch_refused`, reason `items_unknown`, naming the open ids); a `[pre-pr]` launch is the exception: its `items` may name items that are already done, `review_verdict` takes results for them, and the ledger does not change (a result on a closed item marks nothing); an id the ledger does not list at all is still refused `items_unknown`. Without the field the defaults are kept per checkout (the git top-level of the launch's directory), so a launch never takes the items another checkout's reviews judged: a `[pre-pr]` takes the items reviews in its own checkout judged (a `pass` or `fail` result, or named in an `items` field there), else the open items no other checkout judged, else none; any other launch takes the open items except V that no other checkout judged (every open item except V when that leaves none), and a plain `item` review after a FAIL in its checkout takes the failed items that are still open (the re-review default below); with the field the launch takes exactly the items it names. The harness reads the item list from the field only, never from the task text. A normal launch that gives `items` for which the launch takes none (or a `review_verdict` result for an item outside the set) is refused with the fix in the text: the parent launches the reviewer with `items: [...]`, or leaves the items out. Every review task of a single launch ends with a line naming that set (`[pi-foreman verdict items] review_verdict takes results for these items only: 1, 2. ...`, or `this launch takes no items` for a `[high-stakes]` launch), built by the same helper the tool reads (`allowedItems`, `launchItemsLine`), so a plan reviewer that reads the open V line in the facts block is told not to give a result for it; the re-review line lists only the failed items that set takes. The tool refuses an id outside the launch's items and names the valid ones. A `resume` of a review run computes the items the same way (its `items` field, else the open items except V that no other checkout's reviews judged, every open item except V when that leaves none, keyed to the checkout the target ran in; an id not open is refused `items_unknown`, a `[pre-pr]` resume may also name closed ones) and writes them to `items.json` in the record folder, which the child's `review_verdict` reads on every call, and to the resumed run's route, which the parent's record parse uses. When the stored list reads back as computed, the harness names those items in the resume receipt and adds `Your items for this resumed review: <ids>.` to a non-blank `message` other than the exact placeholder `"null"`. Use `items` on a resume to include other open items. If the harness could not store the list, the receipt says so and the harness adds no line to the message. The reviewer falls back to an earlier stored list or its first-launch binding; `items` on a new resume can name a list within the 64-item limit. A `[high-stakes]` resume takes no items and says so in the receipt and in an eligible message. A resumed reviewer's verdict is recorded for the checkout its target ran in (start heads and trees included), also when the run end names no cwd. A resume keeps the occasion of its target for the [repeat-review check](#one-reviewer-per-revision).

The record lives in `<agentDir>/pi-foreman/state/review-records/<session>/<launch>/verdict.json`, a folder the harness makes for each review launch (mode 0700) and protects like the child-ask folder: no tool call or shell line of a session writes it. A launch whose folder cannot be made is refused (`review_record_dir`, with the OS error). The parent reads the record once at the run end, validates it as untrusted input (JSON, version, launch id, the tool's schema, every item id in the launch's items; anything else is no verdict, trace `review_record_invalid`; a finding class the parent does not know is dropped from that finding, as a newer reviewer may know more classes, while the `review_verdict` tool itself stays strict) and renames it to `verdict.<runId>.json`; the completion notice and a reload read it from there. A rejected record is not silent: a message names the run and the reason, and the checkout's review-gate entry keeps them (persisted with the gate), so the finish refusal and the `pr_create {cwd}` `cwd_unreviewed` refusal show `record of run <id> rejected: <reason>` with the hint to run the reviewer again; a record rejected as `schema` adds that the session may run older harness code than its reviewer (reload it). The message is sent for every completed review run whose record was rejected (plan-review, second-opinion and high-stakes runs too); only runs that count a verdict set the gate entry. A record of a run that did not complete is ignored (`review_record_ignored`). The folder lives for the session (a resume writes into it again, re-creating it if missing) and goes at session end; folders of sessions untouched for 7 days are swept at session start. An item or `[pre-pr]` review cannot be resumed after a reload; launch a fresh review instead.

A review and its resume share a record, so the recorded verdict may be from the earlier run: rely on it only if the resumed run's report shows that it gave its own verdict on the current head; the harness does not check this. Otherwise do not rely on that PASS to open a PR or to report it ready. For a PR review, launch a fresh `[pre-pr]` to set the PR gate; for an item, use a normal review (if refused, a `[second-opinion]` advises only: send a FAIL to the builder and have new work reviewed normally); for high stakes, tell the user if a repeat is refused.

Failure paths:

| Case | Result |
|---|---|
| The reviewer ends without the call | Held once with a reminder before it ends; then no verdict: the review step stays open, nothing is marked, `review_done` with `no-verdict`. |
| Timeout, turn cap, crash, stop | No verdict; a record is ignored. |
| A reviewer started before the update, or whose settings were not regenerated | The tool refuses (no record folder), or its adapter records `incomplete` with the reason `review_verdict is not in this reviewer's tool list; run /foreman setup`. Run `/foreman setup` after the update; `/foreman doctor` flags the drift. |
| A group launch (`tasks`, `chain`) naming a review role | Refused (`review_single_launch`): pi-subagents forwards a launch binding only for a single launch. Launch each reviewer as its own call. |
| Reload while a reviewer runs | Review launch facts are not restored. A verdict delivered after the reload does not count toward the checkout's code-review cap, for normal and high-stakes reviews alike. The completion notice can still mark eligible items from the persisted ledger route. The PR gate does not use the cap and still requires a PASS covering the head when enabled. |
| `[plan-review]`, `[second-opinion]`, `[high-stakes]`, panel shadow | The record is read; it marks nothing, V included. |

**What the channel does not stop.** The tool stops misreads and accidents, not a foreman that cheats on purpose. A foreman can start a pi process by hand with a forged reviewer binding that names a real record folder (the review bench starts reviewers this way); it writes the reviewer's task and can resume a failed reviewer and press it toward a pass. The gates hold against misreads, accidents and casual shortcuts; the owner's look at the PR remains the last check.

## Verdict file

When a reviewer run ends with a verdict, the adapter appends to that run's `<runId>_reviewer_output.md` (the artifact pi-subagents wrote just before the run-end event) first, when the call named suites (or the run is a `[pre-pr]` PASS), a line `suites: <command> (<result>), …` (`suites: none named by the pre-pr reviewer` for a `[pre-pr]` PASS without suites; no line for any other review without suites), then one last line: `Head: <full sha>` when HEAD of the run's cwd is unchanged since launch (or moved only by a commit whose tree id is exactly the tree id of the working-tree snapshot taken at launch: any head whose tree id equals the snapshot, typically the commit issued in the launch's own message; the `review_recorded` trace event then carries `via: "same_tree"`; a commit that leaves out or adds any file or changes a mode, or a snapshot that cannot be taken or compared, stays `head_moved`), else `Head: unknown (<why>)` with the reason the review carries no head (`no_launch_head`, `cwd_unmatched`, `head_moved`, `head_unread`). A reviewer's own text may quote a `Head:` line, so a reader takes the last match. A run without an output file gets no line (the file is never created). **Push only a reviewed head.** When committing after a review, commit exactly what the reviewer saw. A review's record keeps the tree of the content the reviewer saw (`tree`: the work tree without `.workflow/` at the end of the run, set only when it equals the tree at launch). A commit made later whose tree without `.workflow/` equals that tree gets a copy of the PASS (`via: same_tree`; the alias is not a review round), so the PR gate, `pr_create`, `pr_status`, the PR watch and the finish accept it; a commit that adds or changes anything, or only part of the reviewed files, has another tree and makes the review stale. The alias needs the PASS to be the checkout's newest code review, and any record at that head, or a newer code-review FAIL on the same tree in any checkout, blocks it. While any high-stakes FAIL of the session is uncleared, in any checkout, no alias is made, and the source PASS must be newer than every high-stakes FAIL of the session, cleared or not; a record without `tree` (older entries, or content that changed while the reviewer ran) keeps the head rule only.

## The review gate per checkout

The state "a reviewer PASS stands, or work was revised after it" is kept per checkout (the git top-level of the directory a review or a builder ran in), not once per session. A builder run, a project edit or a `foreman_move` in checkout B marks only B as revised: a PASS in checkout A still stands for the finish gate, for `foreman_ledger` V, for the repeat-review refusal and for `pr_create` in A. A reviewer PASS in B clears B only; a review launch is one run in one checkout, so a verdict covers the checkout it ran in. A directory the harness cannot resolve to a checkout is *unknown*: work there revises every checkout, a PASS there clears only the session-wide entry, a FAIL or missing verdict opens every checkout. The finish refusal names the open checkouts and why (`(re-review needed: <path>: built, no review yet; <path>: revised after the last PASS)`); with only the session's own checkout open it keeps the older text. In `reviewGate: pass`, when that text names no path and gives no reason (the session's own or the session-wide entry alone, with no FAIL or revision to report, e.g. built and never reviewed; or none open), the plain refusal and the climb refusal end with one sentence that names the checkout without a standing PASS: `Checkout without a standing PASS: <path> (<reason>).` (`.` for the session's own directory, `unknown checkout` for the session-wide entry), or `No reviewer PASS stands in any checkout.` when no entry is left open; the `finished with ceremony incomplete` text ends with the list of those checkouts in parentheses in the same cases (pass mode only). Every refusal ends with the way out: `- run a reviewer in this checkout again` (`that checkout`, `each of these checkouts` for several open ones); a PASS or a commit in another checkout does not cover it. For every open side checkout (not the session's own checkout and not the session-wide entry), the refusal adds `; or, when the work in <path> is no longer needed, remove the worktree: its open entry is then dropped`. The gates and the PASS marks of every checkout are stored in the ceremony-state entry and restored on `/reload`; an entry from before this change is read as the session-wide entry.

A checkout whose directory no longer exists stops blocking the finish (D189b): the finish readers drop its entry unless it stands (open, failed, never reviewed, revised after its PASS, a builder still recorded as running there, no PASS anywhere); an entry whose last review is a PASS with no work since stays, so a PASS in a worktree that was removed afterwards still counts for the finish gate, `foreman_ledger mark V` and the repeat-review refusal (D361), but it covers no other checkout (a removed checkout is never the coverer of the covered drop below). The owner is told once per checkout (`pi-foreman: <dir>: deleted, dropped from the finish check`). Unreviewed, unmerged work in a deleted worktree no longer blocks, and a FAIL in it is dropped too. A worktree removed and created again at the same path is a live checkout again and gets nothing from the old PASS beyond what a live entry has. The session-wide entry and an existing checkout are never dropped. The finish gate also leaves out a *settled* checkout (`settled.ts`; only when the reviewer step is open, only in `reviewGate: pass`): an entry that does not stand, whose last verdict is not FAIL and that holds no failed review, in a checkout whose work tree is clean and whose HEAD is already in the default branch the local copy last saw (`refs/remotes/origin/HEAD`), as an ancestor (a normal merge) or as an equal tree after a trial merge (`git merge-tree --write-tree`, a squash merge). It holds nothing to review; the owner is told once per checkout (`pi-foreman: <dir>: no own changes (clean, in <default>), not counted at finish`). Nothing is fetched; no `origin/HEAD`, a git error, a timeout or a conflict means not settled. Accepted limits: ignored files, assume-unchanged files and stashes do not count as changes (untracked files do, whatever `status.showUntrackedFiles` says), and retargeting `origin/HEAD` with `git remote set-head` or moving the local default ref needs a broken rule first. The finish gate also leaves out a *covered* checkout (`settled.ts` `coveredByHead`, `reviewgates.ts` `coveredDropped`; same conditions as the settled drop: reviewer step open, `reviewGate: pass`): an entry that does not stand, whose last verdict is not FAIL and that holds no failed review, in a checkout whose work tree is clean and whose HEAD is an ancestor of the PASS head recorded for another checkout whose entry stands (never the session-wide entry; the head stored with that PASS, not its current HEAD, so later commits there cover nothing; the checkouts must share an object store, else the fact is false). This is a builder worktree merged into the reviewed round branch: its commits were reviewed there. The owner is told once per checkout (`pi-foreman: <dir>: contained in the reviewed head of <dir2>, not counted at finish`). An extra commit, an untracked or changed file or a FAIL verdict in the worktree keeps it open. A standing entry is never touched and a stale PASS is not brought back, so a finish still needs a standing PASS in at least one checkout; a FAIL entry stays. Only the finish gate uses these two drops: `/foreman close`, `foreman_ledger mark V` and the repeat-review refusal read the gates without it. The same finish view feeds `foreman_ledger mark V` (accepted while a counted PASS exists and no checkout's last review failed; a revision after the PASS does not reopen it) and the repeat-review refusal: a second review of unchanged, passed work is refused only while `mark V` would be accepted, so the two are never both refused. A builder run that changed only the checkout root's `.workflow/`, or nothing, after a PASS is not a revision (D189a). Generator test: `extensions/core-adapter/test/review-gates-generator.test.ts` (skill `verifying-review-gates`).

## Re-review after a FAIL

The facts of the last FAIL are kept per checkout, the same key as the review gate (the git top-level of the directory the review ran in; one pull request per worktree is one checkout): the failed items, the findings, the head the FAIL reviewed and the ids the checkout's reviews judged. A re-review of checkout A reads A's facts only (its `[re-review items:]` line, its revision base and its earlier findings); a review in sibling checkout B gets none of them. The facts are kept in the ceremony state, so they survive a reload (an older state file with only the findings loads them into the session's own checkout); a fork starts with none. A review launched after a FAIL checks only the items that failed: the harness prepends the line `[re-review items: 2, 4]` (the items the last FAIL record marked `fail` that are still open, cleared by a PASS) to a plain `item` review task, and the reviewer's `review_verdict` call must give each of them a result. Without an `items` launch field the allowed items of that launch are those failed items (never V; every open item except V when none of them is open). With the field, the allowed items are the ones it names and the line names only the failed items inside it (its second sentence then reads "These items failed a review since the last PASS; give each of them a result in review_verdict."), so it never asks for an id the tool refuses; no failed item inside it, no line. A launch with another occasion gets no line and the open items except V that no other checkout's reviews judged (every open item except V when that leaves none). An item is marked only from a `pass` result of the call. An item the call gives `open` with a note gets a ledger note `reviewer: <note>` and its state stays (traced as `noted` in `ledger_mark_by_review`); after a FAIL nothing is marked. Every review run, re-reviews and panel shadows included, traces `review_done` at its run end. An item reviewer launched after a FAIL checks the earlier findings first and gets the line `[pi-foreman re-review] Review the revision diff since <sha of the reviewed head> …` (run the tests the fix touches and those a CI failure named, and the full suites again only when the task asks, PR CI does not test, or the reviewer cannot tell; "the reviewed head" when the sha is unknown); `[plan-review]`, `[pre-pr]` and `[second-opinion]` tasks get none. The line follows the last FAIL of the review's own checkout until a PASS or an owner prompt, except that a lift of the cap keeps the FAIL's revision base and entries (see below). A FAIL in another checkout adds no line. After it the task carries the findings of the last normal-review FAIL (its `defect` and `now` findings, else the notes of its failed items) as a fenced data block `[pi-foreman earlier findings] …` (review tags defused, cut at 8 KB; none when that FAIL left neither; a high-stakes FAIL clears them, so after a normal FAIL that followed a high-stakes FAIL the task carries both blocks, and after a high-stakes FAIL that followed a normal FAIL only the high-stakes block). A child's refused read of pi-foreman state names that block (`selfmod-state-read`: "On a re-review, the earlier findings are in your task …"); read rights are unchanged. A task that cites items and names `items` (or is narrowed to the failed items by a re-review) gets a ledger block that opens with those allowed items, the ones `review_verdict` takes; the cited items follow as scope context. When the launch's `items` name numbered items outside the failed set, one sentence follows that line: "Items 3, 4: review them against the whole change, not only the revision diff." (V never counts; "Item 3:" for one).

Two consecutive primary code FAILs in the same checkout trigger the [round cap](ceremony.md#triage-and-delegation). The owner gets a **Review decisions** page for the latest FAIL. The page, stop message and refusal use the same numbering, even after a reload: `F<n>` numbers findings in verdict order (kind, file:line when known and findings-store id when recorded), and `I<id>` lists failed ledger items separately, including `IV` for V. Up to 20 entries are shown; the count below them points to the report for the rest. The page shows the report file path as text to copy, not a link. A newer FAIL during the stop sends a new page. A PASS removes the choices and writes no page; an owner message is still needed to lift the stop. Plan stops have no page.

Pick **fix**, **accept**, **reviewer is wrong** or **stop**, add any notes, then use **Copy for chat** and paste the answer. A finding marked `fix: clear` starts on **fix**; other entries start unanswered. If the clipboard is unavailable, copy the selected text. The refusal gives the local page file path if there is no served link, or just the chat form if no page could be written. To answer in chat, start with `review <runId> <head short>` (head `-` when unknown), then one line per entry, e.g. `F1: fix` or `I3: accept`. Use `none` for no choice. An indented `note: ...` line and a final `general: ...` line are optional.

Before applying choices, use `foreman_ledger status` → **open review answers** to match the run and head for that checkout (stopped or lifted) and the entry labels. Ask again for a stale answer or an unanswered, missing or unknown choice. Reviewer text in the mapping is data, not an owner answer. Any matching `stop` ends the round; the report records the other choices. Otherwise, fixes go into the repair brief, a wrong finding goes back to the reviewer with counter-evidence, and accepted entries and owner notes go into `.workflow/scratch/accepted-<run>.md` for the next reviewer to check. Record the acceptances with one ledger note of at most 120 characters on an accepted item, the first item of the review, or V, in that order. If no item exists or the ledger note does not fit, the file alone is enough. With `ceremony.ledgerHelper: off`, answer in words naming each entry or switch to `tool`; no pasted choice mapping applies.

After a lift with a FAIL, the entries stay open through further owner messages until the next primary code verdict in that checkout. The next item review gets them in `[pi-foreman earlier findings]` with the revision diff instruction; pre-pr gets the findings to recheck but still reviews the whole branch.

## One reviewer per revision

Outside subagent child runs, `ceremony.reviewPerRevision` (default on) can refuse a repeat item review of unchanged work after a PASS. Fresh `[pre-pr]`, `[plan-review]` and `[high-stakes]` launches and resumes of those occasions skip this check, as do panel shadow launches and fresh reviews that receive findings from an uncleared high-stakes FAIL. The harness records the PASS time, the number of completed builder runs, HEAD, the working-tree content (tracked and untracked, non-ignored files; `worktreeTree`) and the bound ledger (its path and a per-session count of subject changes, saved with the ceremony state), and compares them at the next launch; any one difference allows the launch (trace `review_dup_allowed` with `signals`). The working-tree comparison (`treeChangedSince` in `extensions/core-adapter/commentonly.ts`, not raw hash equality) ignores paths under `.workflow/` (ledger and notes), so writing those alone is no change. The ledger count goes up by one for each item `foreman_ledger` adds or rewrites (`add`, `upsert`) and for each foreman `write` or `edit` of the bound ledger file (whatever it changes, a tick included); `mark`, `note` and `defer` through the tool and the harness's own marks after a PASS leave it alone, so they are no change. Otherwise the refusal reads: `pi-foreman: the last review passed at <HH:MM:SS> and nothing changed since (no builder run, new commit, changed file in the checkout, or ledger item added or rewritten) — finish, or revise first. Ask for a second review only when warranted: set occasion: "second-opinion" on the reviewer launch (or put "[second-opinion]" first in its task).` A `[second-opinion]` is not refused by this check. For a fresh launch, every reviewer entry must have that occasion to count as a second opinion. (`at <HH:MM:SS>` is omitted when no PASS mark exists.) The finish gate's comment-only touch-up relief is separate and unchanged.

## Critique

A `reviewer` gives simplification advice (agents/reviewer.md) as findings of kind `now` and `later` in its `review_verdict` call:

- `now`: a simplification one builder commit makes (small enough for now).
- `later`: a point to simplify or harden later, including guard or parser bypass ideas.

The reviewer gives at most five of both kinds combined. They list overengineering, niche checks beyond the item's scope, one-caller abstractions, flags or options nothing sets and tests of mocks. Both kinds are advice, never a work order: the foreman records `now` and `later` findings and acts on them only through an own, authorised task. Advice never turns a PASS into a FAIL on its own: the tool refuses a `fail` with
only `now` or `later` findings, and they enter no loop key and are recorded in the findings store only as `advice` rows (never counted as findings; see [Findings store](#findings-store)).
There is no extra review pass and no other reviewer model for it. Each counted review traces how many critique lines
it raised and how many `now` lines were pending when the next builder launch started (whether or not they were handed over: a hint at follow-up work, not proof of handoff or implementation), with the diff size: see
[retro](retro.md#critique-counter).

## Different-model rule

Set `providers.<p>.roles.reviewer.model` to one model or a non-empty ordered list in owner config. The adapter reads the list at launch, without a restart; the other roles still use the session's role map. A broken edit keeps the provider's last good list. On a first switch to a provider with no accepted list, the adapter uses the readable layers and notes it in the receipt. If the switch cannot load any role map at all, launches are blocked until the config is repaired. A project can set neither the reviewer model nor its provider fallback.

The reviewer should differ from the live foreman and the last builder that completed in the launch checkout. Provider, thinking suffix and version numbers do not count toward the model line: Opus 5.5 and 5.6 are the same, while Sol and Astra (or 20b and 120b) are different. Some reseller IDs add extra parts and can still count as different. Without a recorded builder only the foreman is excluded. If all entries match, the first runs and the receipt says so. The last completed builder model survives owner prompts and reloads; a fork copies it. Failed or stopped builds do not replace it.

- **Ordinary pick:** take the first different entry. A usage limit or login failure makes a fresh review skip the failed entry and exact models of its provider. A provider safety refusal skips the failed entry and that exact model in the same checkout only. While a failure is remembered, exact eligible names win over loose ones. If all different entries were skipped, the first different entry runs again with a note. The harness does not start a fresh review itself.
- **Write exact `provider/id` names**, as Pi lists them. A loose spelling or a different router entry can still resolve to the failed model. Its text can be recognized after it has failed once, not before. Notes last up to an hour in memory; a completed reviewer clears provider notes for the provider that ran and the entry it used. A verdict clears safety notes for its checkout, and changing the list clears all notes. Network errors, overload and a start timeout do not move the pick.
- **Name a reviewer:** on a single fresh launch, pass `model: "provider/id"` and a non-empty `reason` other than `second-opinion`. A different model on the list wins even if skipped. A different model outside it is refused once as `[reviewer_off_list]`; repeat the same call in a later step within 30 minutes to use it once. Otherwise the list decides with a note. `top` is refused; `strong` and `default` do not pick a reviewer.

This applies to fresh primary reviews, including plan, pre-PR, second opinion and high stakes. List and named picks are exempt from child rank policy; panel shadows keep their own models and checks. Resume keeps the original model and requires its ID (without provider or thinking) to be in the live list. An unknown or removed ID needs a fresh review.

Trace: `reviewer_pick {model, skipped, reason}`. The static generated subagent settings use the first entry; the adapter picks at launch.

## Plan review

With `ceremony.planReview.<tier>` on (heavy by default, see [ceremony](ceremony.md)), `foreman_checkpoint` refuses
with `plan_review_required` until a `[plan-review]` reviewer run ended with a verdict for the current plan, keyed by
the plan version hash (sha256 of the plan body above any `## Ruling`, `## Rulings`, `## Parent ruling`,
`## Decision log`, `## Addendum…` heading or `<!-- plan-appendix -->` line; see [ceremony](ceremony.md)). A ruling appended
below such a heading neither needs a new review nor resets the checkpoint; a body edit is a new version. For an HTML plan (`plan-<topic>.html`) the version is the sha256 of the whole page and rulings go to `rulings-<topic>.md`; the reviewer reads the generated markdown copy `plan-<topic>.md` (see [ceremony](ceremony.md)). The facts block names the copy and lists hidden-style facts of the page: counts of `display:none`, `visibility:hidden`, CSS `content:`, `font-size:0`, `opacity:0` and the `hidden` attribute, which hide or add words the copy does not show (facts only, the reviewer judges). A `[plan-review]` launch naming the page or its copy is refused with `plan_copy_stale` when the copy on disk is not the current one after the harness tried to write it (a locked or read-only file, a full disk); the refusal names the cause, and no reviewer starts. Verdicts are kept per plan path (in memory, for the session); a new plan path
starts a new lineage. A FAIL below the round cap refuses with `plan_revision_required`: the foreman revises the plan with the findings and has
it reviewed again until it passes, asking nobody while the findings are defects or gaps. A finding that needs a decision
(the reviewer records it as a `defect` finding whose text starts `DECISION:`; prompt only, the
adapter does not read that word) goes to the checkpoint with a FAIL, which opens at the round cap
(`ceremony.planReviewRounds`). The
owner's dialog shows `Plan review: PASS|FAIL (reviewer <model>)` and up to 8 located findings (`file:line class note`).
A plan review that ends with no plan carrying a verdict (no `review_verdict` record, an `incomplete` record, or a verdict for which no plan file is found; the notice lists the paths tried) sends the session one `pi-foreman-plan-review-lost` message naming the cause and asking for a new plan review; it does not start a turn. A plan re-review after a FAIL carries a `[pi-foreman earlier findings]` block (the FAIL's `defect` and `now` findings) in its facts; after a PASS it carries none. The findings are kept with the verdict in the ceremony-state entry and in the plan store, so a reload keeps them.

The `[plan-review]` runs are not capped; the loop guard stops a plan review that fails again on the same plan version with the same findings or nothing new, and a revised plan that fails again with the same finding text (`txt:` key: the text normalised, not its place); new findings under the same ledger item on a revised plan do not stop it (see [ceremony](ceremony.md)).
The form of the plan is checked by code before the reviewer starts: a `[plan-review]` launch is refused with `[plan_form]` (trace `launch_refused`, reason `plan_form`; no reviewer is started) when the plan's `## Summary` section (the older `## For the owner` is still accepted) is missing, empty, or not the first `##` section, or when the plan has no `## Where this belongs` section (`<h2>Where this belongs</h2>` in an HTML plan; a heading is the format, the code reads no meaning from the text under it; the refusal names `missing heading: Where this belongs`; a plan written before this rule is refused at its next `[plan-review]` until it has the section) (diagram count and the plan-first headings are asked for by the instructions, not checked); a plan that cannot be read is not refused. The write or edit result of the bound plan (the session's checkpoint path or `plan-<topic>.md` or `.html` for its bound ledger's topic) carries the same faults, and a separate advice line when the Summary reads like jargon (a path, an id; never a refusal). The facts block has one `Summary section (<plan>): ...` line per plan (`present (checked by the harness)` or the issues), followed by `; form hints: ...` when the Summary has no `**Goal:**` paragraph, no numbered steps or a box before other content (hints never refuse; the bound plan's write result carries them as one more advice line). The reviewer reads the `Where this belongs` section against the code and records a workaround of a class an earlier change already used, or a dependency on the internals of another component, as a `DECISION:` finding for the owner. The reviewer does not fail for length or jargon; it fails the owner section only when it contradicts the plan or omits a decision the plan makes, and it covers the whole plan in its first review against a fixed list (claims about the code, callers and pinning tests, failure paths and modes, doc and config follow-ups, tests for named conditions, a real-system step for an OS-dependent change, parts that disagree), reporting all findings of one pass and what it did not check. On a re-review of a plan with an earlier verdict the facts also carry the diff against the last reviewed version (at most 200 lines, header lines naming the plan path) and the instruction to verify the earlier findings and review the changed text in full. Each `[plan-review]` launch keeps the plan text its own reviewer reads (taken when the launch starts, in memory only); the run's verdict counts for that text's version only, so a plan changed while the reviewer ran keeps the verdict for the version that was read and the current version stays unreviewed (`plan_review_required`), and the next re-review diffs against the text the last verdict's reviewer read. A second launch before the first verdict does not replace the first one's text; a launch that was refused or failed leaves none. When the launch and a write of the plan (a `write` or `edit` naming the plan, or a `bash` or `codemode` call that names it) are in the same assistant message, the bytes the facts read may not be the bytes the reviewer reads, so the facts say `the plan is written in the same tool batch as this launch; no diff at launch: review the whole plan against the earlier findings` instead of a diff (no refusal). After a reload there is no text and the facts say `no diff (the last reviewed version is not in memory)`. What fails a later review does not change (see [ceremony](ceremony.md)). To count the review rounds of a plan, count the trace events `plan_review` (one per verdict) and `launch_refused` with reason `plan_form` (refused before a reviewer started) of the session.
Trace `plan_review {model, decision}`. The foreman's instructions carry the plan-review step only while it is on
(`<!--planReview=on-->` variant). Plan review uses the model rule like any other occasion.

Claim check before every plan review: an `explorer` launched with the structured field `occasion: "claim-check"` (one launch, initially without a `model` field, on a readable plan) must have a counted check on the current plan version before a `[plan-review]` reviewer launch is allowed. Otherwise the launch is refused with `[plan_claim_check_required]` (trace `launch_refused`, reason `plan_claim_check_required`; no reviewer is started). The version is the plan body hash of the checkpoint (a body edit needs a new check; a ruling appended below it keeps it; an HTML page change is a new version). Only a run that ended completed can count; a failed, timed-out or stopped run, a run in flight, or a resumed run records nothing. Recorded checks are saved in the session and restored on reload and resume (32 newest). Refusals of the claim-check launch itself: `claim_check_role` (not an explorer), `claim_check_single` (in a tasks or chain group), `claim_check_model` (a model other than an eligible `"strong"` retry), `claim_check_no_plan` (no readable plan named). The gate follows the tier (off at trivial only), not `ceremony.planReview`, and does not apply to a subagent child run. The write or edit result of the bound plan whose Summary form passes carries one advice line with the ready launch, once per plan path, while the lineage has no recorded verdict; it is advice and comes in the tool result (never the system prompt).

Named questions are the entire scope: answer each question for each named plan. “Not decidable from the code” with a reason is an answer. With no named questions, inventory the code claims (start with claims the parts depend on), check the Summary against the parts and ledger, and list changed names with their callers and pinning tests and platform premises without probe output or source evidence. Use the named ledger or the only `LEDGER-*.md` in the plan's `.workflow/` folder; if neither resolves, say so and compare with the parts alone. List unreached claims, names or premises as `unread`; that counts as a complete inventory, and the foreman reads them before the plan review.

Use `STATUS: stuck` only if you could not read the plan or code or left a named question unanswered. The first three non-empty lines of a completed report are checked for `STATUS: stuck` or `RUNG_UP:`. A stuck run records none of its plans if a strong rung was available but not used. Retry with `model: "strong"` only if each named plan has a stuck record; its report is included without taking an ordinary explorer handoff. A completed stuck result on strong, or when strong was unavailable (unmapped, identical to default, or disallowed by ranks), counts with a note. The harness does not interpret questions or findings.

## Security findings

The one `reviewer` is modular: `roles.reviewer.skills` names the shipped `security-review` skill (`skills/security-review/SKILL.md`), which the reviewer reads from its catalog and applies when the diff touches secrets, permissions, destructive commands, trust boundaries or untrusted input, and the shipped `finding-logic-bugs` skill (`skills/finding-logic-bugs/SKILL.md`), which the reviewer applies on a high-stakes review only (see [High stakes](#high-stakes)). There is no separate security reviewer role.

The threat model in that skill is the scope of a security finding. The shell guards are guardrails against accidents by the harness's own agents, not a sandbox against an attacker; a `SECURITY:` line is only for a break of a hard floor (secrets, a child's publish or off-branch push, deletes outside its own worktree, a child changing guard or permission config, injection). Parser bypasses go to the report as `- [later]` CRITIQUE lines.

A finding line starting `SECURITY:` (the agent file tells the reviewer to prefix security findings so) is an ordinary finding for the review cap and puts the answering revision on the strong rung (`strongOnRevision`); it does not bypass the cap.

## Per-occasion overrides

Owner config can set `low`, `medium` or `high` in `ceremony.reviewByOccasion.item.thinking`, `ceremony.reviewByOccasion.plan-review.thinking`, `ceremony.reviewByOccasion.pre-pr.thinking` or `ceremony.reviewByOccasion.second-opinion.thinking`. It changes only thinking on the picked model, capped by `maxThinking` and `childMaxThinking`. Without an occasion override or a suffix on the picked model, the mapped level is `providers.<p>.roles.reviewer.thinking`. Trace: `review_occasion {occasion, thinking}`.

### High stakes

The high-stakes review is an extra pass on a risky change, available on every installation with a reviewer model. It uses the same [live reviewer selection](#different-model-rule) as normal reviews. A provider refusal leaves an incomplete review, not a counted pass; a fresh launch uses the current pick. A recorded FAIL still holds PR and finish gates even without a resolvable reviewer. The retired `ceremony.highStakes.lines`, `ceremony.highStakes.modules` and `ceremony.highStakes.paths` settings are ignored; `/foreman doctor` reports the retired size bounds when present.

**The pass.** Launch one reviewer with `occasion: "high-stakes"` or `[high-stakes]` first in its task. The adapter prepends the
ledger items like a `[pre-pr]` review and adds the line `occasion: high-stakes (the whole change against <base>: ...)`.
The reviewer applies the shipped `finding-logic-bugs` skill to the changed checkers, guards, parsers and state machines (an informal correctness proof: invariants, discharge, a failing probe per gap), and its failing probes go to the findings as `defect`s with their path and input. The reviewer reviews the whole change, not the last revision, and the diff-scan facts are collected against the same
base. It marks no ledger item, never closes V (the ledger tool refuses the mark for its child), is never refused as a
repeat and writes no normal review record. Its verdict counts toward the checkout cap at its own run end, unless it arrives after a parent reload. A recorded high-stakes FAIL holds PR readiness, PR creation and finish until a normal PASS that received its findings clears it; the PR rule for the failed head still applies.
Its findings go to the findings store with `--gate high-stakes`.

**When it is asked.** The change is risky, whatever its size; nothing is measured. The review is due for the session when
any of these happened:

- A builder launch carried a risk tag `security`, `permission`, `guard`, `concurrency` or `design` (fixed in code; `parser`
  does not count). The tags are read from the launch with `ladder.sizing` and the ladder on or off, but the foreman is told
  about the `risk` field only with launch sizing on, so with sizing off in practice only the next two apply. A malformed
  `size` drops the launch's tags.
- The task is heavy (tier `heavy`) and the session launched a builder or changed a project file. The reason `heavy` counts
  until the owner lowers the tier below heavy with `/ceremony`; a later `foreman_triage` or a raise that stays below heavy
  does not bring it back; a raise back to tier heavy (a heavy signal in a prompt, say) does. The tag and `foreman` reasons stay.
- The foreman launched a `[high-stakes]` review itself: a launch with no reason yet is allowed when a normal PASS stands,
  and the accepted launch adds the reason `foreman`.

The reasons are sticky for the session and one set of reasons serves the whole session, wherever the work lands: a builder
worktree that passed and was then merged into the main checkout asks for no second review, with a remote or without, and
a later tagged builder after the pass asks for nothing. A large change alone never fires.

What the reasons make due is counted per checkout (the git top-level of the launch's directory; a directory outside git keys to the session's own checkout, so it gets no budget of its own): the two passes, the `high_stakes_early` hold, the uncleared FAIL and its findings, and the finish reminder. A session that ships several pull requests, each from its own worktree, therefore gets up to two high-stakes passes per worktree; a pass or a FAIL in one worktree neither uses up, holds nor clears another's. The same-tree alias of a PASS (the `Head:` paragraph above) still reads the whole session: any uncleared high-stakes FAIL in any checkout blocks it.

**The base.** The review reads the whole change against the merge-base of the checkout's HEAD with the PR base branch:
`safety.ops.baseBranch`, else the remote's default branch, against `<remote>/<base>` when that ref exists, else the
local branch. When no merge-base resolves (no remote, detached history) the base is the first HEAD the session saw in that
repository (a worktree shares its repository's), recorded at `session_start` for the session's own repository and at the
first builder launch for another one, when it is an ancestor of the checkout's HEAD. With neither the task line names no base and the facts keep the normal review
base. The base triggers nothing.

**Order and refusals.** A `[high-stakes]` launch is refused, first match wins, each traced as
`review_high_stakes_refused {reason}`:

| Reason | When |
|---|---|
| `high_stakes_single` | The launch is inside a `tasks` or `chain` launch. |
| `high_stakes_resume` | The call resumes a run. A run that ended without a verdict or with `incomplete` resumes only while it is the incomplete high-stakes run, nothing is running, the head and work tree of its checkout are as at its launch (`high_stakes_resume`), and its context has room (`high_stakes_resume_context`: above the final-compaction share it is refused and a fresh run gets its report as a handoff). Any other run is launched fresh. |
| `high_stakes_done` | Two verdicts already ran there, a review is still running, or one passed and its recorded HEAD and the current HEAD are not both known and different. Uncommitted changes alone do not qualify. Running status is kept in memory only. A pass in another worktree does not use it up. |
| `high_stakes_early` | No normal PASS stands (none yet, or work was revised after it), or the last high-stakes pass of this checkout (the launch's directory; another checkout's FAIL never holds it) is a FAIL that no fresh normal PASS in the same directory that got its findings has cleared (a non-git directory included). A high-stakes launch may name items the normal PASS already closed, or none. |
| `high_stakes_unrevised` | A reviewer `resume` while a high-stakes FAIL of its checkout is uncleared (a resume gets no findings). A fresh normal reviewer is never refused for it. |

After a second FAIL the answer is `high_stakes_done`, never `high_stakes_early`.

**An incomplete run.** A reviewer that must stop before it finishes, with no defect found, gives the verdict `incomplete` in `review_verdict` with a `reason` that names the checks that remain. A high-stakes run that ends so records no verdict and uses no pass; the gate is unchanged, and the trace is `high_stakes {kind: incomplete}`. A fresh `[high-stakes]` launch is then judged on the state as it was before that run; there is no limit on incomplete runs, and each uses the high-stakes model. The incomplete run may be resumed while the head and tree are unchanged (see `high_stakes_resume`); a change of either ends it; a run that timed out after a reload can still be resumed at the same head. The incomplete record persists the launch id and the model, so after a reload a resume keeps the model check and the resumed run's verdict is still recorded. A fresh `[high-stakes]` launch while one is incomplete carries its report as a handoff, and the pair counts as one review: only a verdict counts. The adapter takes the reviewer's word: a run that gives `incomplete` although it found a defect leaves no record, and the next fresh high-stakes review checks again. A normal review with `incomplete` is no verdict.

**After a FAIL.** The FAIL is recorded with its head and findings, and the review gate is set to a failed verdict. It is
cleared by a normal PASS (item or `[pre-pr]`) of a run that got the findings: in the checkout the FAIL ran in at any head
(revised or not), in any other checkout when the PASS head is the FAIL head or builds on it (git ancestry); a FAIL recorded
with no head is cleared by such a PASS in any checkout of the same repository. A FAIL whose checkout was removed is cleared the
same way. The clear also sets the FAIL checkout's review gate entry to PASS when its PASS stood just before the FAIL and no work happened there since. Work
done there during the high-stakes run or afterwards keeps it open until a review there passes. Meanwhile:

- The findings go to a fresh normal review (item or `[pre-pr]`) of the checkout they were raised on; else of a checkout whose head builds on the FAIL's head; else, once the FAIL's checkout is gone, of any checkout. A review in an unrelated sibling checkout gets none, and a FAIL with no recorded head never reaches a sibling by descent. The clearing rule is unchanged: a normal PASS of a run that got them clears the FAIL in the FAIL's checkout, or where the PASS head builds on the FAIL's head; a gone checkout is a route for the findings, never a reason to clear.
- A fresh normal reviewer launch (item or `[pre-pr]`) is never refused for a missing revision: while the FAIL is uncleared,
  every one of them in a checkout the findings route to (see the bullet above) gets the findings prepended, fenced and marked as data from an earlier review, with
  review tags defused; one in an unrelated sibling checkout gets none. The findings count as a change, so it is not refused as a repeat of a standing PASS. `[second-opinion]` and `[plan-review]`
  launches stay allowed. Any reviewer `resume` in the FAIL's checkout is refused (`high_stakes_unrevised`) until the FAIL is
  cleared, since a resume gets no findings block.
- A `[pre-pr]` launch after a FAIL is accepted like any normal reviewer: its PASS counts as a normal PASS, opens the PR gate on its head and can clear the FAIL.
- A PASS from a run that got no findings (launched before the FAIL) clears nothing.
- The finish gate carries its own entry "revise or answer the high-stakes findings, then pass the normal reviewer", whatever
  `ceremony.reviewGate` says.
- The head of a high-stakes FAIL never opens the PR gate (`pr_refused:high_stakes_failed`), nor does any head of the
  checkout the FAIL ran in (or of a head reviewed there) while the FAIL is uncleared; a PR from another checkout is not held by it. After the clear the FAIL head stays blocked, unless the clearing
  PASS was on that very head.
- The refusal and the finish hint say when the FAIL's checkout is gone, and what clears it.

If the first high-stakes review failed, once a normal PASS clears it a second and last high-stakes review is due like the first and reviews the whole revised change. If the second review fails (whether the first passed or failed), the same clearing steps follow, but there is no third review: the normal PASS that got the findings opens the gate, and the foreman tells the owner in one line what failed.

**Gates.** A due pass (a reason counts and no pass yet, or one cleared FAIL) refuses nothing: the answer of the pack's
`pr_create` and of foreign PR tools carries "a [high-stakes] review is due (<reasons>); launch it if the change warrants
it", and so does the finish message. The state is the checkout's: a high-stakes PASS in a checkout satisfies the
requirement for the PRs of that checkout. A new known HEAD after one high-stakes PASS permits one optional fresh high-stakes review, after the normal PASS, but does not make it due. An uncleared FAIL refuses `pr_create` from its own checkout (`pr_refused:high_stakes_failed`), and a PR whose head was reviewed in that checkout,
also `pr_create {cwd}` for that sibling; a PR from another checkout passes. The refusal names the checkout of the FAIL when it is not the session's own. With
`ceremony.reviewBeforePr: false` the PR gate is off and this check with it. The finish gate holds a standard or heavy
session once per set of reasons (once every ledger item except V is marked; no bound ledger, or an unreadable one, counts
as marked) with the reminder, then lets the next finish go with a one-line owner notice and the trace
`high_stakes_skipped`; a new reason holds once more. The hold itself traces `high_stakes_reminded {reasons}`. The hold is no refusal and does not count toward the two per prompt.
The FAIL entry of the finish gate does not depend on the ledger. A session that changed nothing is not held (files under `.workflow/` and the scratch dir do not count as a change; a scratch dir set to a source folder hides that folder from this check). A PR that is
already open is held only by a FAIL: its readiness answers `wip` while a FAIL stands uncleared in a checkout its head was reviewed in (a head no record names: any uncleared FAIL) or when the PR
head is the head of a high-stakes FAIL; a due pass never changes it. Under the draft flow the PR then goes back to draft until
the FAIL was cleared and the head moved. The finish message is one reminder that names every checkout where a review is due (one with a review record in this session, and the session's own); it is held once per set of reasons and due checkouts, so a checkout that becomes due later reminds again. A PR opened from the shell is not refused; the rules text carries the duty.

**Traces and the PR body.** `review_stakes {level: high, reasons}` is written when a reason fires for the first time in the
session (a risk tag, `heavy`, `foreman`): the pass is then required. `role_launch` and
`review_done` of the run carry `occasion: high-stakes`, and each verdict writes `review_high_stakes {verdict, head, count}`
(`count` is 1 or 2, the number of the pass; an incomplete run and the fresh run that continues it are one review). A `review_high_stakes` record shows that the pass ran. The rules text also tells the
foreman to add one line per pass to the PR body, `High-stakes review: <verdict> on <sha> (<reasons>)`; no code checks that line. The harness itself owns one other block of the body, the `## Reviews` block between `<!-- pi-foreman:reviews -->` and `<!-- /pi-foreman:reviews -->` (see [tools](tools.md#pr-tools)): it names the newest reviewer PASS on the head, with its run id and the suites it named, and nothing outside the markers is touched.

**Known limits.**

- `high_stakes_early` reads the review gate of the checkout the launch runs in (see the review gate per checkout above); a
  checkout the harness cannot resolve reads the session-wide entry.
- Two verdicts per checkout: work from a second worktree is reviewed on its own count, so the cost grows with the number of worktrees. After one high-stakes PASS, a different known HEAD permits one optional repeat once a normal PASS stands. The repeat is refused if either HEAD is unknown or both are the same; uncommitted changes alone do not qualify.
- A high-stakes launch needs a normal PASS in its own checkout first (a pass in another checkout is not enough).
- A PASS in one checkout survives work in another: if B's work changes code that A's PR depends on, A ships without a new review (the finish still asks for B's own review). A checkout that got work and was deleted before its review stops blocking the finish (D189b, see below); an existing checkout without a review still blocks.
- A high-stakes FAIL can be cleared by a normal reviewer without a code change, or by a fix in another checkout that does not touch the finding; the findings go to that reviewer, who judges them.
- A malformed `size` with sizing off drops the launch's tags.
- Migrating an old per-checkout entry keeps the runs of one checkout only, so an old FAIL in another checkout is dropped.
- After a high-stakes PASS, the optional repeat is not due and no reminder asks for it. The finish gate asks for a due
  pass only once every ledger item except V is marked, and the rules text says to launch it when the change is complete.
- A verdict delivered after a parent reload is not counted as a high-stakes pass or toward the checkout cap; a fresh review can be launched.
- The findings count as handed over once the adapter accepted the launch; a launch that fails afterwards does not get them
  again.
- `[second-opinion]` never satisfies the requirement; `[plan-review]` never triggers it.

## Review panel

`ladder.reviewPanel` adds shadow reviewers beside the primary. User or overlay config only; off while `shadows` is empty.

| Key | Default | Meaning |
|---|---|---|
| `ladder.reviewPanel.shadows` | `[]` | Shadow models, `<provider>/<model>[:<level>]`. Empty = off. |
| `ladder.reviewPanel.gates` | `[pre-pr]` | Occasions that get the panel (`item`, `plan-review`, `pre-pr`, `second-opinion`). |
| `ladder.reviewPanel.visible` | `true` | Show the shadows' findings to the foreman. |
| `ladder.reviewPanel.waitSeconds` | `600` | Seconds after the primary run end before the block composes with whatever shadows ended. |

The primary launch is unchanged. When the primary's run ends on a gate occasion, the harness lists the shadow launches
(shadows not equal to the primary or the foreman model). The foreman then issues one `subagent` reviewer call per
shadow, each with only the marker line `[panel-shadow:<model>] [<gate>]`. The hook binds the call to the newest open
pending panel of the same gate, replaces the task with the primary's stored task and facts, and sets the shadow model
after the model rules: exempt from the role-map rule, still rank-checked by `ladder.childPolicy` and clamped by
`maxThinking`. Shadows are optional for the verdict; the foreman may skip them when the budget is tight. The list
reaches the foreman with the primary's held result, else as its own message that steers into the running turn or
starts one. With shadows configured the foreman prompt carries the matching rule. A shadow launch is never held by
`ceremony.launchWait`.

The hook refuses a marker call (trace `panel {role, gate, models, primary, decision: refused, reason}`) when the panel is off
or the caller is a child, there is no open panel (or the call is outside a gate), the model is not configured in `shadows`, the shadow already ran for that
panel, the occasion differs, the call is not a single `reviewer` launch, or the rank policy rejects the model.
Otherwise the trace says `decision: launched`.

Only the primary's verdict counts: shadows never block, mark, count or satisfy the PR gate. The block composes when
all listed shadows have ended or after `waitSeconds` (trace `panel {..., decision: timeout}`); shadows missing then are
listed as "not run". It is sent to the foreman without triggering a turn and holds the primary's findings, then "Shadow findings (do not block)" grouped by model. A
finding several models located (same file and class, lines within 3) is listed once under the first model, tagged
"also found by". With `visible: false` the shadow section and names are left out; the records are still written.

## Findings store

Every completed reviewer run ends in `scripts/foreman_findings.py record` (fail-soft: a failure counts as zero findings
and traces nothing). The adapter hands it the run's verdict record as JSON on stdin; it appends the record's `defect` findings (checked against the changed files) and its `now` and `later` findings (as advice) to
`<agentDir>/pi-foreman/state/findings/<session>.jsonl`, repo-relative paths only. Five record types:

| `type` | Fields (`review`, `finding` and `advice` also carry `session, gate, model, rung, primary, role, runId, head, ts, source, workspace, repo, branch`) |
|---|---|
| `review` | `base, items, verdict, secs, startedTs, findings` |
| `finding` | `id, file, line, class, note` (note cut to 120 characters) |
| `advice` | `kind` (`now` or `later`), `file` (may be `null`), `line`, `class`, `note` (cut to 120 characters); never counted as a finding: not in the review row's `findings` count, `foreman findings list`, the models table, outcomes or the review rounds |
| `dismiss` | `id, reason, session, ts` |
| `pr` | `session, workspace, repo, branch, number, head, ts` |

`workspace` is the key of the repository's main checkout (a linked worktree resolves to its main checkout): the folder's name and the first 8 hex characters of a SHA-1 over its real path, or the `retro.workspaceKey` override. `repo` is `owner/name` of the `origin` remote, else of the first remote by name, else `null`. `branch` is the branch checked out where the review ran (`null` when detached). A row written before these fields existed has none of them and matches no `--workspace` or `--repo` filter; without a filter it is listed as before.

The adapter writes a `pr` row when a PR watch is armed (`pr_create`, and `pr_watch` for a PR it did not open), once per PR number and repository, to the session's findings file under the same `<file>.lock` the Python writer takes (the two exclude each other; a writer waits 5 s and breaks a lock older than 60 s). Its `branch` is the `head` argument of `pr_create` (the part after the colon for the fork form `owner:branch`; default the checkout's branch), the checkout's branch for a `pr_watch` without a number, and `null` for a `pr_watch` with a number (a watch does not know that PR's branch when it is armed; such a row joins no change). The write is best effort and happens after the watch is armed: a lock timeout or write error never releases the watch and never fails the tool (trace `pr_watch` with outcome `pr_row_failed`).

`source` is `live` for the primary, `panel` for a shadow, `bench` for bench runs. The historical `rung` field remains readable; a reviewer list pick is not a climb.
A finding `id` is 12 hex characters of
a SHA-1 over file, `line // 5` and class, so a re-report of the same spot by the same model is one finding. The
`finding` trace event carries `findingId, model, gate, class, file` (basename only), `line, primary`.

## `foreman findings`

| Command | What it does |
|---|---|
| `foreman findings list [--since 7d\|ISO] [--only-model SUBSTR] [--unique] [--session S] [--workspace KEY\|here] [--repo OWNER/NAME] [--json]` | Located findings; `--unique` keeps those only one model found. Dismissed ones are tagged. `--workspace here` is the key of the main checkout of the current directory (also from a linked worktree); `--repo` is compared case-insensitively. Rows without the key never match either filter. |
| `foreman rounds [--workspace here\|KEY] [--branch B] [--pr N] [--since 7d\|ISO] [--json]` | Review rounds per change (see [Review rounds](#review-rounds)). |
| `foreman findings dismiss <id> <reason>` | Marks a finding rejected (a `dismiss` record). |
| `foreman findings export <id> --to DIR [--repo PATH]` | Turns a finding into a review-bench task. `--to` is required and never inside the package tree or the finding's repo. |

Export writes `DIR/harvest-<id>/` with `base/` (the file at the merge base), `diff.patch` (the file's change up to the
finding's head), `prompt.md` (the ledger items the review covered, else a generic line), `ground_truth.json` (the
bench's format, one defect) and `harvest.json` (`"confirmed": false`). `foreman bench review` skips a task whose
`harvest.json` is unconfirmed; set `"confirmed": true` after you have checked the planted truth, then it joins the suite.
See [bench](bench.md).

## Review rounds

The harness counts the review rounds of a change from the findings store (`extensions/core-adapter/reviewrounds.ts`). It is shown as one line in the result at close and by `foreman rounds`; the sidebar and GitHub do not show it.

- A change is a workspace plus a branch. A row without a workspace or branch (an old row, a detached HEAD) belongs to no change.
- One round is one reviewer run (`runId`) with at least one `review` row that is `primary` and has the gate `item`, `pre-pr` or `high-stakes`. Panel shadow rows (not primary) and the gate `second-opinion` never count. A run with several primary rows is one round, and it fails when one of its rows is a FAIL; every other round counts as a pass. A round that held a high-stakes review is counted in the total and named (`foreman rounds --json` lists the run ids in `highStakesRuns`).
- Plan reviews (gate `plan-review`) are counted apart by the same run rule. A change with plan reviews only has no entry.
- The PR number comes from the `pr` rows of the same workspace and branch, joined by time: a round that began before the row of a later PR with another number belongs to the earlier PR. A branch with two PRs therefore shows two entries. A row with a null branch joins nothing.

The line: `Review rounds: 4 (2 fail, 2 pass; 1 high-stakes), plan reviews 2, PR #301`. The high-stakes part, the plan-review part and the PR part are left out when zero or unknown. `foreman rounds` prints `<workspace> <branch>: <line>` per change and PR, or a JSON array of `{workspace, branch, pr, rounds, fail, pass, highStakes, highStakesRuns, planReviews, sessions, line}` with `--json`; `--workspace here` takes the key of the current directory's main checkout, `--since` keeps the rounds that began after the cutoff.

Known limits: reviews that ran in another worktree on another branch (a builder's own branch) are counted under that branch and do not join the PR; a PR watch armed with a number records no branch, so its line shows no PR; rows written before the key existed are not counted.

## Outcomes

Every finding gets an outcome, read from later reviews of the session and the git history:

| Outcome | Meaning |
|---|---|
| `accepted` | A later review at another head, up to the next primary PASS, changed a hunk within 3 lines of the finding. |
| `rejected` | Dismissed, or the lines were untouched at the next primary PASS. |
| `confirmed_late` | Found after a primary PASS that did not report it (that PASS counts as a late miss of its model). |
| `open` | Not decided yet, or the history is unknown. |

## `foreman retro models`

`foreman retro models [--since 30d] [--source live|panel|bench] [--json]` prints one row per model and rung:

| Column | Meaning |
|---|---|
| `reviews`, `findings` | Review runs and located findings of the model. |
| `accepted`, `rejected` | Findings by outcome. |
| `unique` | Findings no other model located. |
| `late-miss` | Primary PASS reviews of this model that missed a later `confirmed_late` finding. |
| `usd`, `usd/acc` | Reviewer cost from the usage log, and per accepted finding. |
| `med s`, `p90 s` | Median and nearest-rank 90th percentile review seconds. |

A last line gives the time to clean: per ledger item, first primary review to its first clean PASS (median, p90).
The table is a print only: no report entry is filed from it; see [retro](retro.md).

## Privacy

Everything stays on the machine. The trace carries a finding's file as a basename only, never a path or a line of
code. Repo-relative paths and 120-character notes live only in the local findings store; `export` writes only into a
directory you name. Nothing is sent anywhere.

## Why one reviewer

The runtime launches one reviewer per review. A climb from a cheap reviewer to a strong one on every finding was
measured offline and not kept; the numbers are in [bench](bench.md#review-bench).

## Example overlay

An ordered reviewer list and higher thinking for pre-PR reviews:

```json
{
  "providers": { "provider-a": { "roles": { "reviewer": {
    "model": ["provider-a/mid", "provider-b/top"]
  } } } },
  "ceremony": { "reviewByOccasion": { "pre-pr": { "thinking": "high" } } }
}
```
