# Ladder rungs and climbs

> Covers the two-rung role ladder at run time: the live rung, context and failure climbs, `rung_top`, the
> reviewer's own climb (`ladder.reviewerClimb`, `securityRung`) and the trace records. The role map, rank policy
> and presets are in [roles](roles.md); the review occasions, per-occasion overrides and panel in [review](review.md).

## Rungs and the live rung

Each role has a bottom rung (`roles.<id>.model`) and an optional top rung (`roles.<id>.strong`). The harness keeps,
per role, the model of the role's latest launch: single, `tasks`, `chain` and `chain[].parallel` launches all count.
This is the live rung. A climb starts from it: `rung_up {role, from, to, reason}` names the live model as `from`.

When the live model already is the strong rung there is nothing to climb. The trace records
`rung_top {role, model, reason}` instead of a `rung_up` and the launch proceeds on the strong rung unchanged. A
second climb after a context climb therefore never reports a stale `from` of the bottom rung.

## Context climb

A bottom-rung child whose last call's context (input + cacheRead + cacheWrite) has grown by more than `strongAbove`
above its first call's context is steered once (the first call's context, the system prompt, tool definitions and
brief, is a fixed baseline a stronger model pays too; the first call is never steered)
to stop and return a handoff report starting `RUNG_UP: context` (also `RUNG_UP: turns` past `childMaxTurns`, and a
`STATUS: stuck` or "own checks failed" report). The run is climb-eligible: the foreman's next `model: "strong"`
launch of that role needs no reason, gets the prior report prepended to its task, and the trace records
`rung_up {reason: "context"}` (or `turns`, `stuck`, `checks_failed`). When the rank policy refuses the builder's strong rung for the launch, no strong launch will happen: the next builder launch on any other rung gets the prior report instead, the report is used up, and the launch result says the report was prepended because the strong rung is not allowed by the rank policy (trace `rung_top` with reason `strong rung refused by rank policy`). With the strong rung allowed, a default-rung launch gets nothing and the report waits for the strong launch.

The foreman's own strong launch passes `reason` as a top-level field of the `subagent` call (the adapter declares it in the
tool schema the model sees, see [launch fields](#launch-fields-in-the-tool-schema), and removes it before the tool runs). Without a reason, and without a
climb-eligible run, the launch is refused: `strong launch of builder refused [strong_no_reason]: pass `reason` as
an extra top-level field of the subagent call ...`.

## The keyword `top`

`model: "top"` resolves to the entry with the highest rank tier across the whole role map (every role's `model` and `strong`
in `providers.<p>.ranks`, tier 0 is the top). Without ranks, or when no mapped model is ranked, it resolves like `strong` and
the launch result says so. It exists for the steward's analysis helper (docs/retro.md) and is narrow on purpose: only role
`explorer`, only in the steward session, only with a `reason` (the same top-level field as the strong launch). Every other
use is refused with one line, `launch refused [top_not_allowed]: ...`, and the trace records `launch_refused` with that
reason. A `top` explorer is not held to `ladder.childPolicy`: the strongest model is the point of the launch. The trace
records `launch_top {role, model, ranked}`. Whether the session is the steward comes from session state set by
`/foreman steward on`, never from text.

`strongAbove` is 100000 by default and 200000 for the explorer (`roles.explorer.strongAbove` in the defaults): an
explorer's read-only map grows its context by reading, a 276 s map ended climb-eligible at the old limit, and a
stronger model would start from the same context. Raise or lower it per role, provider or ladder.

## Turn limit

`ladder.maxTurns.<role>` is the assistant-turn limit of a role (default `{builder: 100}`); roles without an entry use
`childMaxTurns` (default 60), which stays the fallback. The reviewer's default is 100, set as `roles.reviewer.childMaxTurns`:
your own `ladder.maxTurns.reviewer` or `roles.reviewer.childMaxTurns` still wins, but a `ladder.childMaxTurns` or
`providers.<p>.childMaxTurns` no longer reaches the reviewer. A child with a limit of 10 or more gets one warning at 80 % of
it (`N of M turns used; finish your work and do your end step within the next K turns`, a steer; the trace records
`child_turn_warning {role, turns, limit}`); below 10 turns there is none. A child past its limit is steered once; the trace records
`child_turn_limit {role, turns, limit}` next to `child_turn_cap`.

## Context cap

`ladder.contextCap.<role>` is an absolute limit on the context of one call (input + cacheRead + cacheWrite), default
`{builder: 250000}`, `0` = off, roles without an entry have none. It applies to single launches on any rung, like the
turn limit; grouped (`tasks`, `chain`) and resumed runs get none, and a model whose window is below the cap meets Pi's
compaction first. A child at or above the cap is steered once to stop and return a handoff report starting
`RUNG_UP: context` (trace `rung_up_steer` with `reason: "context_cap"`); the check comes after the growth check and before
the turn limit. On the bottom rung the run is climb-eligible as for the growth limit. A top-rung run has no rung above, so
its handoff is kept apart (`topHandoffs`): the next single launch of that role with a `model: "strong"` the foreman wrote
(not one sizing chose) takes it, needs no `reason`, stays on the strong rung (when none is mapped the keyword is dropped)
and gets the report and ledger items prepended (trace `rung_top`, reason `context`); the launch result of the stopped run
says so. A `tasks` entry, a launch without `strong` and a sizing-written `strong` leave it pending. A builder read budget is
off by default; `ceremony.childReads.builder` adds one, whose texts tell the builder to write the code, not to return the report.

## Failure climb

A builder revision launched while the latest reviewer verdict is FAIL goes to the builder's strong rung when
`strongOnRevision` resolves true (`rung_up {reason: "review_fail"}`; lookup in [roles](roles.md)). While the
builder's live rung is the bottom one and the rank policy allows its strong rung, the finish gate refuses with the climb hint
(`finish_refused {climb_available: true}`). This refusal counts as one of the state's two refusals (the same count as the
usual valve, kept per unchanged state; an owner prompt does not reset it): after two, the finish passes with
`ceremony_incomplete` even if the climb is still open.

An explicit builder `model` that the rank rules do not allow is refused before any run starts (`[model_not_allowed]`, see [roles](roles.md#role-ladder-rank-policy-and-presets)); an explicit model equal to the strong rung's own is read as `strong` and launches on the strong rung without a `reason`.

A `resume` of a run keeps its model. A run launched with an explicit `model` that the rank policy honoured resumes while that model is still allowed for the role (the role map's current model does not matter); once the policy no longer allows it the resume is refused (`resume blocked: ... an explicit model that the rank policy no longer allows`) and a fresh launch is the way. A run on the role map's model resumes only while the map still gives that model (or its strong rung).

The `review_fail` target is the higher of the launch model and the strong rung by provider rank (`providers.<p>.ranks`), unless the launch names an allowed explicit builder model with a stated `reason` (or the builder's own default model when no ranks are configured). Such an explicit model + `reason` launch is honoured on a revision (`review_fail`, and `revision` with `providers.<p>.strongOnRevision: true`) instead of climbing to the strong rung: it keeps its non-climb thinking level, emits no `rung_up` or `rung_top` event and no strong receipt note, records launch kind `revision`, and traces `revision {decision: "unchanged"}`. Without a `reason`, an explicit lower model still climbs to the strong rung on `review_fail`. A model that ranks above the strong rung stays: the trace is `rung_top` with reason `already above strong rung`. A disallowed explicit model is still refused (`[model_not_allowed]`).

The automatic climb (`review_fail`, and `revision` with `providers.<p>.strongOnRevision: true`) never ends in a rank refusal. When the strong rung is refused by the rank policy for the builder under this foreman (the same decision the launch check makes, `ladder.equalOnStrongRisk` included), the climb is skipped: the launch keeps its model (the one it names, else the live rung; with no live rung, the bottom rung), the trace is `rung_top` with reason `strong rung refused by rank policy`, and the launch result says the climb was skipped and names the model and the policy. A live rung that is itself the refused strong rung (an earlier launch ran on it through the risk tag) falls back to the bottom rung, with that rung's own thinking level. A lower model named with a `reason` is thus honoured. For a builder, any other model value except `strong`, the refused strong rung itself and the role's mapped model (unranked, misspelt, no provider prefix, above the strong rung) is refused with `[model_not_allowed]`; for the other roles it still runs on the live rung, else the bottom rung, with the same trace and a `model switched:` line in the launch result. The kept model is still checked by the rank policy, and the finish gate offers no climb. An explicit `model: "strong"` (or the refused strong model by its id) is not capped: the rank policy still refuses it.

The same skip covers a climb the harness picks by itself: a launch sizing rule (`risk_strong`, `risk_top` that falls back to strong), and the heavy-tier default of a builder with no `model`. When the rank policy refuses the strong rung (not the tie of a `strongRisks` tag under `ladder.equalOnStrongRisk`, which still runs on it), the builder launches on the model it would have had without the pick (the live rung, else the bottom rung), the launch result carries the same one line (the `launched` receipt also names the trigger, see Receipt triggers), and the trace is `rung_top` with reason `strong rung refused by rank policy` and `source` `sizing:<rule>` or `heavy`. The skip never loosens the rank rule: the model it lands on is checked like any other, so a builder whose own normal model is refused under this foreman is still refused. What stays refused: a foreman-written `model: "strong"` (or the strong model's id), also when sizing rates the launch strong, and any other model the rank policy refuses.

`strongOnRevision` (default true) also covers a revision that answers a FAIL with a `SECURITY:` finding: it launches
on the strong rung; with `strongOnRevision` false it stays on the bottom rung. On the top rung the revision is a `rung_top`, the finish gate offers no
climb, and the usual two-refusal valve applies: two refusals, then `ceremony_incomplete`
(see [ceremony](ceremony.md)).

Every builder launch counted as a revision traces `revision {decision, reason}` once the ladder has chosen the rung: `climb` (the rung rose), `unchanged` (already on or above the strong rung, or an explicit builder model honoured with a `reason`), `no_strong` (no strong rung mapped; `revision_no_strong` is traced too) or `keyword` (the launch named a model keyword, which wins); `reason` is the climb reason (`review_fail`). A further fresh builder launched in the same user prompt while the latest verdict is still FAIL and a revision already answered it is a revision too: it takes the same climb (traced `rung_top`/`unchanged` when the first revision already moved the live rung) and adds no second round. A builder after a PASS, or one naming another phase, does not.

## Part reports

A builder launched alone may carry `parts: <integer 1 to 20>`: how many numbered parts its brief has (a top-level key of the `subagent` call, lifted from `options` or `args` like `size`; declared in the tool schema; refused on a `tasks` or `chain` entry with `[parts_single_only]`, because only a single launch has the record folder below). Without `parts` the launch is unchanged.

- At the launch the harness makes the launch's record folder (the same folder family as the `review_verdict` record, `<agent dir>/pi-foreman/state/review-records/<session>/<launch>/`, protected like it), writes `parts.json` (`{launchId, parts}`) into it and puts the folder in the launch binding (`workDir`). At the tool result, where the run id exists, a route entry maps the run to the launch and the part count; it is kept in the session file, so a reload or restart still finds it, and a resume keeps it (the resumed run is checked against the same parts, `parts.json` is written again).
- The builder child gets the tool `work_report` (registered with `defaultActive: false` like `review_verdict`; `scripts/foreman_config.py` `with_work_tools` adds it to the builder's tool list, so run `/foreman setup` after an update). `parts: [{n, status: "done" | "not-done", note?}]`, `reason?`. A second call replaces the first. The harness prepends `[pi-foreman parts] this brief has N numbered parts: call the work_report tool with every part number before you finish; never write the part report as text or a fenced JSON block, which does not count` to the builder task; the role file keys on that line, and a resume of a parts launch gets the same line before its message. The tool refuses outside a single builder launch with `parts` (`no_channel`; the text says the launch asked for no part report and the builder goes on). It writes `work.json` into the folder; only this code writes there.
- At the run end the harness reads `work.json` once (it becomes `work.<runId>.json`, so a resumed run must report again) against `parts.json`. Every number from 1 to `parts` present and `done`: no cause. A number missing or `not-done`: cause `stuck`, naming the numbers. No `work.json`: `stuck`, `no part report`. A folder or `parts.json` that cannot be read: `stuck`, `part check lost`, never silently off. `climbCause` still reads only the report's markers; the part cause is combined where the run end reaches the ladder, and it counts as `stuck` when the report itself asked for no climb, so a bottom-rung run becomes climb-eligible.
- At the run end the foreman gets its own message (`pi-foreman-parts-not-done`, no turn triggered, in every launch-wait mode, not in the launch result) that shows `parts not done: 3, 5` (or `parts not done: no part report` / `parts not done: part check lost`) on every rung, the top rung included, where a stuck run gets no climb hint. The trace has `parts_not_done {runId, open}`, `work_report_call {accepted, ...}` and `work_record_dir_failed`.
- A builder started with settings written before `work_report` existed (its tool list lacks it): at start the child writes a fixed marker `no-tool.json` into the folder (trace `work_report_call {accepted: false, reason: "no_tool"}`). The run end then shows `work_report is not in this builder's tool list; run /foreman setup` instead of `parts not done`, and the run is not `stuck` and does not climb (a stronger model has the same tool list). Run `/foreman setup` after the update; the reviewer's `review_verdict` has the same fallback (docs/review.md).
- The builder role names the failing-first test of each part in that part's note (`agents/builder.md`), so the reviewer can find the test that proves the condition.
- Known gap: after a reload a stuck run is shown but does not climb (the ladder's run list is in memory, the same for every stuck cause).

## Reviewer climb

`ladder.reviewerClimb` gives the reviewer its own climb. It is off in the generic defaults; both `claude-bridge`
presets turn it on. It applies only to `reviewer` launches the foreman passed no model for, and only user or overlay config can set it.

| Key | Default | Meaning |
|---|---|---|
| `ladder.reviewerClimb.enabled` | `false` | Turn the two triggers below on. |
| `ladder.reviewerClimb.securityRung` | unset | Model of a reviewer launch on a security-shaped diff, `<provider>/<model>[:<level>]`. |
| `ladder.reviewPanel.shadows`, `ladder.reviewPanel.gates`, `ladder.reviewPanel.visible`, `ladder.reviewPanel.waitSeconds` | `[]`, `[pre-pr]`, `true`, `600` | Shadow reviewer models the foreman launches after the primary ends, on the named occasions (`item`, `plan-review`, `pre-pr`, `second-opinion`); their findings never block. Empty `shadows` = off. `waitSeconds` is the wait before the block composes without late shadows. User or overlay config only; see [review](review.md#review-panel). |

- **Repeated FAIL.** The harness reads the items each reviewer run's `review_verdict` record marks `fail`. When the same ledger item fails in a second reviewer run,
  the next reviewer launch goes one rung up, to `roles.reviewer.strong`: `rung_up {role: "reviewer", from, to,
  reason: "review_fail_repeat", item}`. Without a strong reviewer rung nothing happens.
- **Security-shaped diff.** Before the reviewer's model is picked, the harness takes the work diff the reviewer will
  review (the same diff the facts block uses; it is taken once per launch). It is security-shaped when a changed path
  has a part like `auth`, `crypto`, `security`, `secret`, `exec`, `shell`, `net`, `listen` or `socket`, or an added
  line has a call shape like `exec(`, `spawn(`, `child_process`, `subprocess.`, `os.system(`, `Command::new(`,
  `net.Listen(`, `ListenAndServe(`, `.listen(`, `bind(`, `os.Remove(`/`RemoveAll(`, `unlink(`, `fs.rm`,
  `remove_file(`, `rmtree(` or a crypto, hash or cipher import. The reviewer then launches on `securityRung`:
  `rung_up {role: "reviewer", from, to, reason: "security", hits}` (`hits` lists pattern labels such as
  `path:auth,spawn(`, never a path or a line). The scan is line-based, a floor and not a proof.

Without `securityRung` the harness takes the mapped strong rung (of any role) or literal ranks entry in the next rank
above the reviewer's strong rung, by `providers.<p>.ranks`. A role's plain model is never a candidate, since a
project layer may set it; strong rungs and ranks come from the user or overlay config only. With no ranks or no such model there is no extra climb and the
trace records `security_rung_unset {role: "reviewer", reason: "security", hits}`; the repeated-FAIL climb still
applies. The security rung is explicit config: it is written after the rank check, so `ladder.childPolicy` does not
refuse it. Its thinking level is capped by `maxThinking` and `childMaxThinking`.
When the rung goes beyond what `ladder.childPolicy` would allow, its `rung_up` (or `rung_top`) record carries `policy_override: true`.

## Idle rung (foreman downshift)

`providers.<p>.roles.foreman.idle` is a third rung of the foreman role, `{model, thinking}` like `strong`. It is user or
overlay config only (a project or session value is ignored) and unset by default, which switches the downshift off. The
`claude-bridge` presets map it to Sonnet 5.5 (medium).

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
  judge the base model. The reviewer different-model rule (`review_model`, including `ceremony.reviewModel` pairs,
  [review](review.md#reviewer-pairs)) compares against the model running the turn, so a downshifted foreman is
  reviewed against the idle rung. The rank checks of child launches and the shadow checks compare against the base
  model, never against the idle rung. The child role map stays keyed by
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

A launch entry (single, `tasks`, `chain` or `parallel`) whose task text carries a marker (case-insensitive) is routed on its own role:

| Marker | Rung |
|---|---|
| `[research]` | At least the role's strong rung: an entry on a weaker model (by `providers.<p>.ranks`, or any model without ranks) is moved to it, one already as strong or stronger stays. Written before the rank check, so `ladder.childPolicy` still applies. With no strong rung mapped the model stays. |
| `[fact-critical]` | Implies `[research]` and wins over it. The rung is the first of `ladder.research.factCriticalRung` (default unset; user or overlay config only), the security rung (`ladder.reviewerClimb.securityRung`, else the default security rung), the role's strong rung. Written after the rank check like the security rung, with its thinking level capped by `maxThinking` and `childMaxThinking`. |

Use `[research]` on an explorer launch that reads the web or PDFs; add `[fact-critical]` only when a wrong fact is costly. Code search needs no tag. In the claude-bridge presets this moves the explorer from its bottom to its strong model, and a fact-critical one to the security rung.

## Launch sizing

A builder launch may carry two extra top-level fields (like `reason`, per `tasks`/`chain`/`parallel` entry too; the entry wins). The adapter strips them from every launch and picks the rung from them. A launch without them runs as before (`launch_sizing` rule `undeclared`). They (and `reason`) are keys of the `subagent` call itself, beside `agent` and `task`, never inside `options` or `args`: the `subagent` schema belongs to pi-subagents, so the adapter adds the fields to the schema the model sees (see [launch fields](#launch-fields-in-the-tool-schema)) and a sentence naming `size`, `risk` and `reason` to the foreman's tool description, moves a value found in `options` (or in `args` of a launch without `workflow`) to the top level (trace `sizing_lifted`; a top-level value wins; `reason`, `occasion`, `items`, `reads` and `install` move the same way, and none of them in `options` is refused; `mcp` in `options` stays refused and the refusal names it as a top-level key) and, when pi-subagents still refuses the call (`unknown options key 'size'`, `'risk'` or `'reason'`, `args requires workflow`), appends the fix text to the refusal (trace `sizing_hint`). The hint on a refusal naming `reason` says it is a top-level key.

- `size: { files: string[], largestFileLines?: number, modules?: number }`: the files the builder will touch.
- `risk: string[]`, from `guard, permission, parser, concurrency, security, design, format, migration, delete`. The first six pick a rung. All nine also set a tier floor: a launch naming a kind above the current tier raises the tier to its floor (`guard`, `permission`, `parser`, `concurrency`, `security`: standard; `format`, `migration`, `delete`: heavy; `design`: none), see [ceremony](ceremony.md#triage-and-delegation). A heavy-floor kind at standard raises the tier to heavy and the same launch is then refused with `plan_required`: heavy work needs your plan approval first.

Some provider paths send these keys as JSON text (`size: '{"files": ["a.py"]}'`, `risk: '["guard"]'`). The adapter accepts a string that parses, once, to exactly the declared type (an object for `size`, an array for `risk`) and runs every check on the parsed value; the launch fields `mcp` (array), `reads` (number), `install` (`true`/`false`) and `occasion` (one of `pre-pr`, `high-stakes`, `plan-review`, `second-opinion`, a string) get the same strict treatment. Any other string is refused as before. An empty filler (`''` or `{}`) given for an optional declared launch field (`size`, `risk`, `mcp`, `reads`, `install`, `occasion`, `items`) counts as absent, not refused.

Malformed fields (wrong type, unknown tag, negative or non-integer number, an entry in `files` that is neither a file nor a directory) refuse the foreman's launch with `[sizing_invalid]` and a one-line fix. Other roles ignore the fields.

**Measurement.** The adapter reads at most 20 named files, each against the entry's `cwd` (else the session cwd), inside that checkout only. A missing file counts 0 lines (new file); a file over 1 MiB or an unreadable one counts as large; files past the 20th count as large. A directory in `files` is accepted: its files are walked breadth first (`.git` and symlinks skipped) until 20 regular files are found or 2000 entries are visited, and those files give the line count (one over 1 MiB sets large, as for a named file). The directory counts as one entry in `files` and adds its own component to `modules`. `modules` counts distinct components: the first two directory segments of each file, leaving out root files, `docs/`, `*.md` and test directories. The claim only raises: the measurement sees `max(declared, measured)`. The measurement only fills the `launch_sizing` trace: the size and the module count pick no rung. Only the risk rows and the failure and revision climbs do.

| Rule | Condition | Rung |
|---|---|---|
| `risk_top` | a risk in `topRisks` (design) | top |
| `risk_strong` | a risk in `strongRisks` (guard, permission, parser, concurrency, security) | strong |
| `small` | anything else (also a large file or many modules, and the tags `format`, `migration`, `delete`, which are tier floors) | default |

The first matching row wins. Sizing only raises the rung:

- **Precedence.** With no `model`, the final rung is the higher of the usual logic (heavy tier, revision climb, handoff) and the sizing rung. A sizing climb needs no `reason` and traces `rung_up` reason `sizing`. An explicit `model` at or above the sizing rung keeps the usual logic; a lower one needs a `reason`, else the launch is refused (`[sizing_below]`); with a reason it wins (`override`). With no strong rung mapped nothing is refused and the trace says `capped`.
- **Top rung.** `ladder.sizing.topRung`, else the next rank above the builder's strong rung (`providers.<p>.ranks`), else strong (`capped`). A top refused by `ladder.childPolicy` falls back to strong; a harness-picked climb to a strong rung the rank policy refuses is skipped (see the automatic climb above), while a foreman-written `strong` model that ties with the foreman's own is still refused, and only a risk-tagged builder without a `model` may run on the foreman's own model under `ladder.equalOnStrongRisk` (see below).
- **Pressure and trivial.** Pressure delays, never downgrades: at high pressure (launches one at a time) and critical (launches deferred) every climb keeps its rung, the sizing strong or top climb included; a top falls back to strong only through `capped`, never through pressure. At the trivial tier a sizing strong or top launch escalates to standard, like a `reason` strong launch.
- **Receipt rung note.** A launch that stays on the bottom rung although a strong climb was asked or wanted says why in its receipt: `builder on <bottom> (bottom rung: no strong rung mapped)`; a revision climb wanted with no strong rung also traces `revision_no_strong {role}`.
- **Receipt triggers.** A builder launch that climbed (or was skipped by the rank policy) names the rung and every trigger the ladder and sizing already computed, in one parenthetical per role: `builder on <model> (strong rung: risk parser, revision after FAIL)`. Triggers: `risk <tags>`, `heavy tier`, `explicit strong` (a `model: "strong"` with a `reason`), `revision after FAIL`, `revision` (a `strongOnRevision` climb with no FAIL), `<cause> handoff` (`context`, `turns`, `stuck`, `checks_failed`), `already above strong rung`. A `design` risk rated to the top rung reads `top rung`. A skipped climb reads `(strong rung skipped by rank policy: <trigger>)`, next to the line that names the model and policy. With a bottom-rung note both share one parenthetical, separated by `;`. The text is added to the launch result once, from the launch's own climb records (no second calculation); a launch with no trigger and a refused launch keep the receipt unchanged. Other receipts are unchanged.
- **Foreman's own model.** With `ladder.equalOnStrongRisk` true (user or overlay config; a project or session can only set false), a builder whose `strongRisks` tag sent it to the strong rung may run on the foreman's own model when that is exactly its strong model, although the rank policy `below` refuses the tie ([roles](roles.md#role-ladder-rank-policy-and-presets)). "Own model" means exactly the same model, so launch without an explicit `model`. The launch result gets the line `pi-foreman: builder runs on the foreman's own model <model> (ladder.equalOnStrongRisk, risk: <tags>).` A `design`-only climb is not a tie case: it is skipped (see the automatic climb above); a revision climb with a risk tag is covered.
- **Bypass probes.** A builder launched with a `strongRisks` tag makes the next `item` or `pre-pr` reviewer launch carry a first line `[pi-foreman risk] <tags>: probe for bypasses ... and list each probe you ran.` An `item` or `pre-pr` PASS clears it.

Keys (user or overlay config only; a project layer cannot change them): `ladder.sizing.enabled` (false: the fields are stripped and ignored), `ladder.sizing.strongRisks`, `ladder.sizing.topRisks`, `ladder.sizing.topRung`. A project or session can set `ladder.equalOnStrongRisk` to `false` only.

`foreman retro` lists per rule the launches, the final rungs, later climbs and later review FAILs. The join is heuristic: a record belongs to the last `launch_sizing` of the same role before it, so parallel builders and rounds that overlap can be misattributed. Read it as a trend, not a count per task.

### Launch fields in the tool schema

The `subagent` schema belongs to pi-subagents and declares none of the launch fields. A model that fills in only the declared parameters would never send them, so the foreman's `prepareLoadout` (the triage tool's hook) sets an extended copy of the schema on Pi's per-refresh declaration of `subagent` (`launchschema.ts`). pi-subagents' own schema object and a recorded transcript declaration are never changed. The copy adds, as top-level keys with a one-sentence description each:

| Key | Declared | Typed as (the description names the allowed values) |
|---|---|---|
| `reason`, `items`, `occasion`, `reads`, `install`, `parts` | always | text; item numbers and `"V"`; text; number; boolean; number (single builder launches, 1 to 20) |
| `size`, `risk` | with `ladder.sizing.enabled` | `{files, largestFileLines?, modules?}`; list of tags |
| `mcp` | when a role has an MCP ceiling (`roles.<role>.mcp`) | list of `server` or `server/tool` |

`skill` is not declared (no gate reads it). Every added field is `anyOf: [<typed branches>, {}]`: the typed branches tell the model the shape, and the empty branch lets Pi's argument check pass every value unchanged and unconverted. The gates keep their own checks and refusal texts, so a value they refused before is refused with the same text, and a value they accepted (JSON text, numeric item strings, `"v"`) is still accepted. The copy is cached per source schema, so its bytes are stable; an old session that is resumed gets the longer declaration once, which restarts its prompt cache at that point. A truly unknown key inside `options` is still refused by pi-subagents at execute, after the launch folders exist; they are swept after 7 days.

**What makes a provider strict.** Pi sends `strict: true` for a tool only when its definition sets `constrainedSampling` with `strict` `prefer` or `require`, on an API that supports it (OpenAI completions with `compat.supportsStrictMode` not false, Anthropic and Bedrock through the same resolver; OpenAI responses defaults to non-strict). The `subagent` tool sets none, so it is sent non-strict on every provider, and a model that omits undeclared keys does so by its own behaviour, which declaring the fields fixes.

## Trace records

A child's records carry `role` and `runId` (the launch id) in its own `trace-<launchId>.jsonl`; see [retro](retro.md).

| Event | Fields | When |
|---|---|---|
| `rung_up` | `role, from, to, reason` (+ `item` or `hits`, and `policy_override` for the reviewer) | A launch climbs from its live rung. |
| `rung_up` reason `sizing` | `role, from, to, reason` | A builder launch climbed because its `size`/`risk` asked for a higher rung (see Launch sizing). |
| `launch_sizing` | `role, rule, rung, base` (+ `files, lines, declaredLines, modules, declaredModules, outside, risk, note`) | Once per builder entry that carried `size` or `risk` or none (`undeclared`), and for another role that carried them (`not_builder`). `rung` is the final rung (`default`, `strong`, `top`), `base` the rung before sizing; `note` holds `capped`, `override`, `explicit`. A climb skipped by the rank policy adds `rated` (the rung sizing asked for) and the note `rank_capped`; `rung` is then the rung launched. |
| `rank_equal_model` | `role, model, foreman, policy, risk` | `ladder.equalOnStrongRisk` let a risk-tagged builder run on the foreman's own model; `risk` lists the tags. |
| `rung_top` | `role, model, reason` (+ `item` or `hits`, `policy_override`, `source`) | A climb was due but the live rung already is the top one, or the rank policy refuses the strong rung (reason `strong rung refused by rank policy`; `source` `sizing:<rule>` or `heavy` when the harness picked the climb). |
| `child_policy_block` | `role, runId, kind, outcome, exit, decision` | A child stopped on a permission-policy block: `kind` is `policy_block`, `decision` is `stopped`. It is never climb-eligible and the harness does not relaunch it; the report says so. |
| `child_repeat_refusal` | child: `runId, role, reason, decision`; foreman: `role, runId, kind, outcome, exit, decision` | The child got the same overlay deny reason twice in one run and stopped it (`run failed: repeated guarded-token probe`, `decision` `stopped`); every later tool call of the run is blocked. The foreman's record (`kind` `repeat_refusal`) treats it like `child_policy_block`: failed, never climb-eligible, not relaunched. |
| `readonly_state_diff` | foreman: `runId, role, outcome, reason, cause, roots, count, lines, items` | Run end of a reviewer or explorer launch: the checkout's state compared with its state at launch. `outcome` is `changed`, `unchanged`, `settings_changed` (files not compared), or `not_compared` (`reason` names why, `cause` the underlying cause when known: `deadline`, `not a git tree`, `git failed, exit N`/`timeout`, `aborted`, `settings file unreadable`). `items` holds the change lines (names only). A difference is also one notice; nothing is blocked. |
| `REPEAT_STOP_REASONS` (`launchwait.ts`, a constant, not a trace event) | — | The deny reasons a repeat may stop a child on (`child_repeat_refusal`): split or concatenated guarded literals, `HOME`/`FOREMAN_SCRATCH`/`$S` rebinding, a self-ruling write, and protected-config or credential path reads and writes. A repeated `cd` outside the workspace, worktree paths, npm/install asks, temp-dir writes, and read-budget or review-cap refusals never stop a run. |
| `foreman_model` | `from, to, reason, cause` or `outcome` | The foreman model changed: `reason` `idle_cold` (downshift, with the turn `cause`), `owner` (restore on owner input), `answer` (restore after an owner answer), `session_start` (restore of an open downshift); `outcome: "unavailable"` when the idle rung cannot be used. |
| `review_model` | `role, from, to, reason` | The different-model rule moved a reviewer off the foreman's model (`same_as_foreman`) or found no alternative (`no_alternative`). |
| `review_occasion` | `occasion, thinking, model_overridden` | A reviewer launch for that occasion (`item`, `plan-review`, `pre-pr`, `second-opinion`); `ceremony.reviewByOccasion` applied (see [review](review.md#per-occasion-overrides)). |
| `panel`, `finding` | see [review](review.md) | Shadow launch; a located finding. |
| `research_rung` | `role, marker, model` (+ `kind`: `single` or `entry`) | Once per marked launch entry, with the model it launches on. `foreman retro` counts explorer launches by model from the usage lines (single launches) and these events (`kind: entry`; tasks and chain children log role `child` in usage). |
| `launch_entry` | `role, kind, model` | Once per agent entry of a tasks or chain launch that carries no research marker (`kind: entry`; `model` is the entry's base model or null). `foreman retro` counts the `explorer` ones into the explorer line; marked entries emit only `research_rung`, so nothing is counted twice. |
| `security_rung_unset` | `role, reason, hits` | A security-shaped diff found no security rung. |
| `rung_up_steer` | `role, count, baseline, rung, reason` | A child was steered to hand off (context or turns). |
| `finish_refused` | `climb_available` | A refusal while the builder's failure climb is open; it counts toward the state's two refusals. |
