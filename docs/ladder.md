# Child model selection and handoffs

> Covers launch floors, handoffs, sizing and the foreman's idle model.
> Configure child models in [roles](roles.md#child-model-lists).
> Reviewers use their own [preference rule](review.md#different-model-rule).

## How launches pick a model

Without a provider note, the harness proposes the first entry for ordinary work and the last for work that needs a **strong** entry. You can name any listed entry that meets the floor without giving a reason. The last entry is strong. Another entry is strong only if both its rank and its written thinking level meet or exceed the last entry's. A thinking cap does not change that test. With one entry there is no weaker entry.

For builders and explorers, a usage-limit or login note makes the harness scan forward for ordinary work, or backward through strong entries when a floor applies. If every eligible entry has a note, it retries the usual first or last entry with a notice. A note never changes an explicit model pick or lets it bypass a floor. The launch receipt names the skipped or retried entry and why, or reports the note on an explicit pick. This also applies to claim-check retries, handoffs, revisions, research and each entry in `tasks` or `chain`.

Builder, explorer and reviewer runs share the [limit and login notes](review.md#different-model-rule); safety notes are reviewer-only. Notes stay in memory for up to an hour, and a success clears notes for the provider that ran and the entry it used. In `tasks` and `chain` runs, failures are recorded together and a success cannot clear notes for a provider or entry with a limit or login failure in that run. Notes clear when the harness observes a changed live reviewer list or switches to a role map with different written child lists, and are lost on session reload; a provider switch with identical lists does not clear them.

| Floor | Applies when |
|---|---|
| Risk | The builder's effective risks include guard, permission, parser, concurrency, security or design. A reason cannot lower this floor. |
| Handoff | The role has a handoff from context, turns, a stuck run or failed checks. A claim-check retry uses handoffs for its plans instead. |
| Review FAIL | A fresh builder revision answers a failed review. |
| Heavy | A builder launches at the heavy tier. |
| Research | An ordinary explorer launch starts its task with `[research]`. |

The first applicable row wins. Except for risk, a weaker **listed** entry needs a one-line `reason`. An off-list trial needs a qualified `provider/id`, a reason, a rank strictly below the foreman, and must meet any floor. See [refusals and resume](roles.md#refusals-and-resume).

The receipt names the model, who picked it and the floor cause, for example `builder on example/code-large:high (strong: risk parser; picked by harness)`. Host pressure delays a launch without changing its model. Picking a strong entry by itself does not change the task tier.

## Context climb

If the context (input + cache read + cache write) of a child on a weaker entry grows past `strongAbove` over its first call, the harness steers it once: return a handoff report starting `RUNG_UP: context`. The first call is not steered. The default growth limit is 100000 tokens, or 200000 for the explorer. `roles.<role>.strongAbove` wins over `providers.<p>.strongAbove`, which wins over `ladder.strongAbove`.

Relaunch the role without a model after a handoff. The harness proposes a strong entry and prepends the previous report (up to 8000 characters), its result path and the relevant ledger items. Every entry of a group launch with that role gets the same pending report; ledger items are selected per entry. The report is reserved for that call and is available for another try if the call does not start a run, unless a newer report has replaced it. The same applies after `RUNG_UP: turns`, `STATUS: stuck` or failed own checks. A run that was already strong still hands off when it reports one of these causes; the next receipt says no stronger entry exists. Provider content stops and repeated-refusal stops do not create a handoff. Handoffs stay in memory and do not survive a reload.

When a provider stops a builder or explorer for its content, the foreman gets a notice whether it held the launch or let it run in the background. The notice tells the foreman to ask its parent, or the user if there is no parent, rather than relaunch with a stronger model of the same provider. A builder notice is followed by a list of uncommitted changes per checkout, compared with the session's baseline. The changes may predate the run. With no baseline the notice says so and lists all dirty paths; if the checkout cannot be read, it says that instead.

## Turn limit

`ladder.maxTurns.<role>` is the assistant-turn limit of a role (default `{builder: 100}`); roles without an entry use
`childMaxTurns` (default 60), which stays the fallback. The reviewer's default is 100, set as `roles.reviewer.childMaxTurns`:
your own `ladder.maxTurns.reviewer` or `roles.reviewer.childMaxTurns` still wins, but a `ladder.childMaxTurns` or
`providers.<p>.childMaxTurns` no longer reaches the reviewer. A child with a limit of 10 or more gets one warning at 80 % of
it (`N of M turns used; finish your work and do your end step within the next K turns`, a steer; the trace records
`child_turn_warning {role, turns, limit}`); below 10 turns there is none. A child past its limit is steered once; the trace records
`child_turn_limit {role, turns, limit}` next to `child_turn_cap`.

## Context cap

`ladder.contextCap.<role>` sets an absolute token cap per call (input + cache read + cache write). The default is `{builder: 250000}`; `0` or no role entry means no cap. It applies to single launches at any strength, not groups or resumed runs. Pi may compact first if the model's window is smaller. At the cap the child is steered once to return `RUNG_UP: context` (trace: `rung_up_steer` with `reason: "context_cap"`). The check comes after the growth limit and before the turn limit.

## Failure climb

A fresh builder revision after a FAIL needs a strong entry by default. A revision without a FAIL and a resume do not gain that floor. While a reviewer step is still open on a FAIL and the last builder used a weaker entry, a refused finish asks for a fresh revision launch (`finish_refused {climb_available: true}`). It counts toward the two refusals of unchanged state; an owner prompt does not reset them. After two refusals the finish passes with `ceremony_incomplete` (see [ceremony](ceremony.md)). With no live entry or a strong one there is no climb hint.

## Part reports

A builder launched alone may carry `parts: <integer 1 to 20>`: how many numbered parts its brief has (a top-level key of the `subagent` call, lifted from `options` or `args` like `size`; declared in the tool schema; refused on a `tasks` or `chain` entry with `[parts_single_only]`, because only a single launch has the record folder below). Without `parts` the launch is unchanged.

- At the launch the harness makes the launch's record folder (the same folder family as the `review_verdict` record, `<agent dir>/pi-foreman/state/review-records/<session>/<launch>/`, protected like it), writes `parts.json` (`{launchId, parts}`) into it and puts the folder in the launch binding (`workDir`). At the tool result, where the run id exists, a route entry maps the run to the launch and the part count; it is kept in the session file, so a reload or restart still finds it, and a resume keeps it (the resumed run is checked against the same parts, `parts.json` is written again).
- The builder child gets the tool `work_report` (registered with `defaultActive: false` like `review_verdict`; `scripts/foreman_config.py` `with_work_tools` adds it to the builder's tool list, so run `/foreman setup` after an update). `parts: [{n, status: "done" | "not-done", note?}]`, `reason?`. A second call replaces the first. The harness prepends `[pi-foreman parts] this brief has N numbered parts: call the work_report tool with every part number before you finish; never write the part report as text or a fenced JSON block, which does not count` to the builder task; the role file keys on that line, and a resume of a parts launch gets the same line before its message. The tool refuses outside a single builder launch with `parts` (`no_channel`; the text says the launch asked for no part report and the builder goes on). It writes `work.json` into the folder; only this code writes there.
- At the run end the harness reads `work.json` once (it becomes `work.<runId>.json`, so a resumed run must report again) against `parts.json`. Every number from 1 to `parts` present and `done`: no cause. A number missing or `not-done`: cause `stuck`, naming the numbers. No `work.json`: `stuck`, `no part report`. A folder or `parts.json` that cannot be read: `stuck`, `part check lost`, never silently off. `climbCause` still reads only the report's markers; the part cause is combined where the run end reaches the ladder, and it counts as `stuck` when the report itself asked for no climb, so the next launch needs a strong entry.
- At the run end the foreman gets its own message (`pi-foreman-parts-not-done`, no turn triggered, in every launch-wait mode, not in the launch result) that shows `parts not done: 3, 5` (or `parts not done: no part report` / `parts not done: part check lost`) even when the run was already strong. The trace has `parts_not_done {runId, open}`, `work_report_call {accepted, ...}` and `work_record_dir_failed`.
- A builder started with settings written before `work_report` existed (its tool list lacks it): at start the child writes a fixed marker `no-tool.json` into the folder (trace `work_report_call {accepted: false, reason: "no_tool"}`). The run end then shows `work_report is not in this builder's tool list; run /foreman setup` instead of `parts not done`, and the run is not `stuck` and does not climb (a stronger model has the same tool list). Run `/foreman setup` after the update; the reviewer's `review_verdict` has the same fallback (docs/review.md).
- The builder role names the failing-first test of each part in that part's note (`agents/builder.md`), so the reviewer can find the test that proves the condition.
- Known gap: after a reload a stuck run is shown but does not climb (the ladder's run list is in memory, the same for every stuck cause).

## Reviewer models

Reviewers use a separate [preference list](review.md#different-model-rule). A claim check is an explorer launch without a model field. If any readable named plan has an uncounted stuck check, the retry gets the handoff floor and includes the pending reports, once per stuck run. It does not consume any ordinary explorer handoff.

## Idle rung (foreman downshift)

`providers.<p>.roles.foreman.idle` sets an optional `{model, thinking}` for notice turns. Set it in user or overlay config; project and session values are ignored. The `claude-bridge` presets use Sonnet 5.5 (medium).

- **Rule.** A foreman turn that a notice starts (cause `child`, `wake`, `intercom` or `other`, the list
  `ladder.idleDownshift.causes`) and that begins on a cold cache runs on the idle rung. The cache counts as cold when the
  last cache touch is older than 0.95 x the TTL of the current model, or a compaction dropped it. The reason is cost:
  the turn re-reads the whole prompt anyway, so it pays the cold price on a cheaper model. The foreman footer shows `↓ <id>` after the warms as this step, and no step while downshifted. `ladder.idleDownshift.enabled`
  (default true) switches the rule off; a project or session can only set it false, or remove causes.
- **Restore.** The base model comes back on the owner's next input (cause `user`), on the answer to `ask_user_question`
  or `foreman_checkpoint` (applies to the next request of that turn) and at every session start that finds an open
  downshift. The model switch drops the provider cache once, so the restore pays one cold resume; the warm compaction
  keeps that small ([cache](cache.md)).
- **User `/model`.** A model the owner picks while downshifted becomes the base; the downshift stays enabled for later idles.
- **Gates use the base model, the review rule the live one.** The review rule judges the live model; the other gates
  judge the base model. The [reviewer list pick](review.md#different-model-rule) compares against the model running the turn, so a downshifted foreman is
  reviewed against the idle rung. Off-list child trials compare against the base model. The child role map stays keyed by
  the base model's provider (children and the finalizer keep the base provider's roles), and `foreman doctor` judges the base model's
  cache and the idle rung. A model the owner picks with `/model` becomes the base, so these re-key with it.
- **Another provider.** The rung may name `<other-provider>/<model>`. After the switch the idle model's own provider
  entry supplies TTL, keep-alive and warm budget (`providers.<q>.cache`). It needs a `cache` entry with a TTL
  for that provider, and `keepalive.enabled: true` too when that provider is outside the built-in table (without a TTL there is no cache bar and no warms while downshifted; `foreman doctor`
  warns), and a `promptCache` entry for the idle model in Pi's `models.json` (Pi's own warmer is always told `stop`; its `cacheWarming` setting is not read). The model and
  its provider login must exist; `foreman doctor` lists the rung with the other mapped models (label `.idle`). The
  thinking level is capped by `maxThinking` like any rung.
- **Switch timing.** The switch happens on the first notice turn that finds the cache cold, not at the end of the warm
  budget: the idle model has no cache before its first request, so switching earlier would save nothing, and the
  turn pays the cold price anyway. The warms of the base model stop being paid once its budget ends; the cold notice is
  the trigger.
- **Unavailable rung.** An idle rung that is not in the model registry, or a failed switch, leaves the base model in
  place and traces `foreman_model {outcome: "unavailable"}` once per session.
- **Cost.** While downshifted the idle model has its own keep-alive, TTL (its `cache.byModel` row, else the provider's TTL, [cache](cache.md#ttl-by-family)) and warm budget.
  `/foreman cost` and `foreman retro` book the turns to the idle model; the retro cache line counts them as
  `downshifted turns K`. The footer shows a downshift glyph ([sessions](sessions.md)).

| Key | Default | Meaning |
|---|---|---|
| `providers.<p>.roles.foreman.idle.model`, `providers.<p>.roles.foreman.idle.thinking` | unset | The idle rung; the thinking level is capped by `maxThinking`, unset keeps the base level. User or overlay config only. |
| `ladder.idleDownshift.enabled` | `true` | Switch the downshift on or off. A project or session can only set `false`. |
| `ladder.idleDownshift.causes` | `child`, `wake`, `intercom`, `other` | Turn causes that may downshift. A project or session can only remove entries. |

## Research markers

Put `[research]` at the head of an explorer task for web or PDF research. It may stand beside other leading tags, in any order. A mention later in the task or in backticks has no effect. The floor applies to each marked explorer entry, including in groups, not to reviewers or claim checks. Code search needs no tag.

## Launch sizing

For a builder, send `size: {files: ["path", ...], largestFileLines?, modules?}` and `risk: [...]` alongside `agent` and `task`, not in `options` or `args`. Entries in `tasks` or `chain` can set their own values. The adapter lifts misplaced values from `options` or from `args` without a workflow; the top-level value wins. Use the same placement for `reason`. The tool supplies a placement hint if pi-subagents still refuses a misplaced field.

- **Risk.** Omit the field to use recorded task risks. An explicit list, including `[]`, stands for this launch; the receipt names any recorded model-floor kinds it leaves out. Guard, permission, parser, concurrency and security also keep the tier at standard or higher. Format, migration and delete keep it at heavy. Design has no named tier floor, but a risk-floor launch raises trivial to standard. A launch that raises the tier to heavy needs an approved plan.
- **Size.** The adapter measures files for the trace, not to pick a model. It reads up to 20 files in the entry's checkout (or the session checkout if none is named). A new file counts as zero lines; files over 1 MiB, unreadable files and files past the limit count as large. Directory walks skip `.git` and symlinks and stop at 20 regular files or 2000 entries. Module counts come from the first two path segments, excluding root files, docs and tests. The measurement takes the greater of the declared and measured counts.
- **Input.** The adapter accepts JSON text of the right type (an object for `size`, an array for `risk`). Empty string and empty-object fillers count as absent. Malformed declarations or invalid file targets refuse the launch with `sizing_invalid`. Other roles do not use size or risk for their model choice.
- **Review probes.** A builder's model-floor risk tags ask the next item or pre-PR reviewer to probe for bypasses and list the probes. An item or pre-PR PASS clears the tags.

### Launch fields in the tool schema

The foreman extends Pi's copy of the `subagent` schema so the model can send launch fields it would otherwise not see. It adds these fields and describes the existing `model` field without changing its validation. It does not mutate the source or recorded schema.

| Key | Declared | Typed as (the description names the allowed values) |
|---|---|---|
| `reason`, `items`, `occasion`, `reads`, `install`, `parts` | always | text; item numbers and `"V"`; text; number; boolean; number (single builder launches, 1 to 20) |
| `size`, `risk` | always | `{files, largestFileLines?, modules?}`; list of tags |
| `mcp` | when a role has an MCP ceiling (`roles.<role>.mcp`) | list of `server` or `server/tool` |

`skill` is not added here. Added fields use `anyOf: [<typed branches>, {}]`. The typed branches describe the shape and the empty branch lets values pass unchanged to the adapter's own checks. The copy is cached per source schema and flags. Unknown keys in `options` are still refused by pi-subagents.

**What makes a provider strict.** Pi sends `strict: true` for a tool only when its definition sets `constrainedSampling` with `strict` `prefer` or `require`, on an API that supports it (OpenAI completions with `compat.supportsStrictMode` not false, Anthropic and Bedrock through the same resolver; OpenAI responses defaults to non-strict). The `subagent` tool sets none, so it is sent non-strict on every provider, and a model that omits undeclared keys does so by its own behaviour, which declaring the fields fixes.

## Trace records

A child's records carry `role` and `runId` (the launch id) in its own `trace-<launchId>.jsonl`; see [retro](retro.md). `rung_up` counts are not comparable with older fixed-rung traces.

| Event | Fields | When |
|---|---|---|
| `rung_up` | `role, from, to, reason` | A floor moved a launch from a weaker entry to a strong one. Causes include `sizing` (risk), `heavy`, `review_fail` and handoff causes. |
| `rung_top` | `role, model, reason` | A floor applied when the live entry was already strong. |
| `launch_sizing` | `role, rule, rung, base, floor, picked, model, callId` and measurements when present | Once per builder entry and per other role entry with size or risk. Rules: `risk_strong`, `small`, `undeclared`, `not_builder`. The launched entry is `strong` or `default`; `picked` says `harness` or `foreman`. |
| `child_policy_block` | `role, runId, kind, outcome, exit, decision` | A provider stopped the run for its content: `kind` is `policy_block`, `decision` is `stopped`. The harness uses Pi's stop code first, with the existing error-phrase fallback for missing codes, never the child's report. Builders and explorers do not climb, and the foreman gets a separate notice. A fresh review uses the next allowed choice when the refusal was recorded from the child session. |
| `child_repeat_refusal` | child: `runId, role, reason, decision`; foreman: `role, runId, kind, outcome, exit, decision` | The child got the same overlay deny reason twice in one run and stopped it (`run failed: repeated guarded-token probe`, `decision` `stopped`); every later tool call of the run is blocked. The foreman's record (`kind` `repeat_refusal`) treats it like `child_policy_block`: failed, never climb-eligible, not relaunched. |
| `readonly_state_diff` | foreman: `runId, role, outcome, reason, cause, roots, count, lines, items` | Run end of a reviewer or explorer launch: the checkout's state compared with its state at launch. `outcome` is `changed`, `unchanged`, `settings_changed` (files not compared), or `not_compared` (`reason` names why, `cause` the underlying cause when known: `deadline`, `not a git tree`, `git failed, exit N`/`timeout`, `aborted`, `settings file unreadable`). `items` holds the change lines (names only). A difference is also one notice; nothing is blocked. |
| `REPEAT_STOP_REASONS` (`launchwait.ts`, a constant, not a trace event) | — | The deny reasons a repeat may stop a child on (`child_repeat_refusal`): split or concatenated guarded literals, `HOME`/`FOREMAN_SCRATCH`/`$S` rebinding, a self-ruling write, and protected-config or credential path reads and writes. A repeated `cd` outside the workspace, worktree paths, npm/install asks, temp-dir writes, and read-budget or review-cap refusals never stop a run. |
| `foreman_model` | `from, to, reason, cause` or `outcome` | The foreman model changed: `reason` `idle_cold` (downshift, with the turn `cause`), `owner` (restore on owner input), `answer` (restore after an owner answer), `session_start` (restore of an open downshift); `outcome: "unavailable"` when the idle rung cannot be used. |
| `reviewer_pick` | `role, model, skipped, reason` | `different`: the live list selected a different model line; `loose_entry`: only a loose spelling remained eligible; `retry_failed`: every different entry had failed; `first_entry`: no line differs; `named`: the launch named a different model with a reason. |
| `review_occasion` | `occasion, thinking` | A reviewer launch for that occasion (`item`, `plan-review`, `pre-pr`, `second-opinion`); `ceremony.reviewByOccasion` applied (see [review](review.md#per-occasion-overrides)). |
| `panel`, `finding` | see [review](review.md) | Shadow launch; a located finding. |
| `research_rung` | `role, marker, model` (+ `kind`: `single` or `entry`) | Once per marked launch entry, with the model it launches on. `foreman retro` counts explorer launches by model from the usage lines (single launches) and these events (`kind: entry`; tasks and chain children log role `child` in usage). |
| `launch_entry` | `role, kind, model` | Once per agent entry of a tasks or chain launch that carries no research marker (`kind: entry`; `model` is the entry's base model or null). `foreman retro` counts the `explorer` ones into the explorer line; marked entries emit only `research_rung`, so nothing is counted twice. |
| `rung_up_steer` | `role, count, baseline, rung, reason` | A child was steered to hand off (context or turns). |
| `finish_refused` | `climb_available` | A refusal while the builder's failure climb is open; it counts toward the state's two refusals. |
