# Roles, ladder and presets

> Covers the neutral roles, display-name presets, the two-rung model ladder, the rank policy and the opt-in model presets.
> Read it when you choose models per role or cap what children may run on.
> Children climb to a stronger model only through the foreman, with a stated reason.

## Roles

Role ids are neutral: `foreman` (the main session: triage, plan, ledger, delegate, integrate), `explorer`
(read-only search), `builder` (one scoped
change) and `reviewer` (diff review against ledger items, plan review; it loads the shipped `security-review` skill
when the diff touches secrets, permissions, destructive commands, trust boundaries or untrusted input, and the shipped `finding-logic-bugs` skill on a high-stakes review). The foreman
writes the heavy plan itself. `session-foreman` is not a launchable role: its mapped model is the model of sessions opened by `/foreman session open` (default: the opening session's own model; only the `model` of the mapping is used, the opened session keeps Pi's default thinking; `--model` overrides; `subagent({agent: "session-foreman"})` is refused). Role files are in `agents/`. Display names come only from config: the preset
`classic` shows personal names, `plain` shows the ids; no code compares a display name. Builders and reviewers run the tests the change can affect. Use the picker named in the repository's development doc, or trace imports, callers and tests of the changed modules. Full suites normally run in PR CI. A builder asked for a full run, or working in a repository without PR CI, runs each full suite once on its committed final files. A reviewer runs full suites when its task lines ask for them (see [review](review.md#readiness-of-a-pr)). For a local full run use the `test_run` queue, start detached and collect with `action: "wait"`; on `not finished`, wait again with the same id. Reuse needs the same repository, subfolder, code and setup, including the Node that runs the test runner. See [development](development.md#tests). Models are mapped per
provider in `foreman.json` (see [install](install.md)). Design record: `design/architecture.md`
[section 4](../design/architecture.md#4-role-model).

## Role ladder, rank policy and presets

Each role has two rungs: `model` (bottom) and an optional `strong`. The foreman role has a third, `idle`: a cheaper
model for notice-driven turns that start on a cold cache, restored on the owner's next input (see
[ladder](ladder.md#idle-rung-foreman-downshift)). A child climbs only through the foreman,
which relaunches it with `model: "strong"`:

- **Context**: a bottom-rung child whose context (input + cacheRead + cacheWrite) has grown by more than
  `strongAbove` (default 100000) over its first call's context is steered once to stop and return a handoff report starting `RUNG_UP: context`.
- **Turns**: at 80 % of a turn limit of 10 or more the child gets one warning to finish and do its end step (trace `child_turn_warning`); past the role's turn limit (`ladder.maxTurns.<role>`: builder 100; otherwise `roles.<role>.childMaxTurns` (reviewer 100), then `childMaxTurns`, default 60)
  a bottom-rung child hands off (`RUNG_UP: turns`); a top-rung child is told to stop and report. Trace events:
  `child_turn_cap` and `child_turn_limit {role, turns, limit}`.
- **Context cap**: a single-launch child on any rung whose call context reaches `ladder.contextCap.<role>` (builder 250000, 0 = off)
  is steered once to hand off (`RUNG_UP: context`; trace `rung_up_steer` with `reason: "context_cap"`). See [ladder](ladder.md#context-cap).
- **Stuck**: a report with `STATUS: stuck` or "own checks failed".
- **Foreman**: `model: "strong"` plus a `reason` passed as a top-level field of the `subagent` call (the adapter
  declares it in the schema the model sees, [ladder](ladder.md#launch-fields-in-the-tool-schema), reads it and removes it). A strong launch with no reason and no
  trigger is refused (`strong_no_reason`); a heavy-tier builder and `strongOnRevision` count as triggers.
  A builder launch may also carry `size` and `risk` (top-level keys of the `subagent` call, never inside `options` or `args`); the adapter reads and removes them and a large or risky
  task goes strong without a `reason` (see [ladder](ladder.md#launch-sizing)).
- **`model: "top"`**: only an `explorer` launched by the steward session, with a `reason`, may use it (the strongest ranked model; every other use is refused `top_not_allowed`), see [ladder](ladder.md#the-keyword-top).
- **Review FAIL**: a builder revision launched while the latest reviewer verdict is FAIL goes to the builder's
  strong rung without a keyword or reason (`rung_up` reason `review_fail`) when `strongOnRevision` resolves true:
  `roles.<id>.strongOnRevision`, else `providers.<p>.strongOnRevision`, else `ladder.strongOnRevision` (default
  true). A revision without a FAIL climbs only with `providers.<p>.strongOnRevision: true` (reason `revision`);
  `false` there switches the FAIL climb off for that provider. No strong rung: no climb. A strong rung the rank policy refuses for the builder under this
  foreman: no climb either; the launch keeps its model and the result says so (see [ladder](ladder.md#failure-climb)).
  While the climb is open the finish gate refuses once more without counting the refusal (see [ceremony](ceremony.md)).

After a context, turns or stuck report the launch result says the run is climb-eligible; the next strong launch
of that role gets the prior report (at most 8000 characters), its result path and the ledger items prepended to
its task, and the trace records `rung_up {role, from, to, reason}`. A builder whose strong rung the rank policy refuses under this foreman has no strong launch: the next builder launch on any rung gets the report instead and uses it up (the result says so; trace `rung_top`). Knobs: `ladder.strongAbove`,
`ladder.childMaxTurns`, per provider `providers.<p>.strongAbove|childMaxTurns`, per role
`roles.<id>.strongAbove|childMaxTurns` (the most specific wins; user or overlay config only), and
`strongOnRevision` with the same lookup (a project or session can only set it false). A rung's own
`thinking` wins over the foreman's level: the ladder climbs by model, never by thinking. `childMaxThinking`
(unset by default) caps every child launch's level, rungs included, on top of `maxThinking`.
The live rung, `rung_top`, the reviewer list and the trace records are in
[ladder](ladder.md).

**Rank policy.** `providers.<p>.ranks` lists `{match: <model-id glob>, tier: <0 = top>}` entries, highest first.
`ladder.childPolicy` (one value for all providers) is `below` (default: children strictly below the foreman's
tier), `at-or-below`, or `any`; `ladder.rolePolicy.<role>` overrides it for one role (unset = `childPolicy`). An
explicit launch `model: "<provider>/<id>"` is passed through when the rank policy allows it for that role (ranks
configured, model ranked). A builder launch naming any other model (not the role's mapped model, `strong`, `default` or the strong rung's own model) is refused `[model_not_allowed]` with the reason and, with ranks, the allowed models; with no ranks configured that means every model outside the builder's own. For an explorer, the role map replaces a model the rank policy does not allow and the launch result says so (`model switched: <requested> -> <used> (<reason>)`). For a primary reviewer, the live list picks the model unless a fresh single launch names a different `provider/id` with a reason (see the [different-model rule](review.md#different-model-rule)). Neither form is rank-checked. A replacement is named in the launch result. Panel shadows keep their named model and still follow the reviewer rank policy. Tiers are compared across providers, so a foreman on one provider may launch
rank-compatible children on another. Once any ranks exist, a model in no list is allowed only under `any`. With
no ranks anywhere the policy does nothing. A refused launch is traced `launch_refused {policy, foreman, requested}`. There is no automatic climb.

`ladder.equalOnStrongRisk` (user or overlay config; default `false`; a project or session can only set `false`) lets a builder whose risk tag (`ladder.sizing.strongRisks`) sent it to the strong rung run on the foreman's own model, although `below` refuses the tie. It applies only when both models are ranked, the foreman's model is exactly the builder's strong model, and every entry of the launch on that model is such a builder. "Own model" means exactly the same model, not another model of the same tier, and the launch must be made without an explicit `model`. The launch result then says `pi-foreman: builder runs on the foreman's own model <model> (ladder.equalOnStrongRisk, risk: <tags>).` and the trace records `rank_equal_model`. While the key is off (or the tie does not apply), a climb the harness picked by itself (a sizing rule, the heavy-tier default) is skipped like a revision climb: the builder runs on its normal model and the launch result says so. A foreman-written `model: "strong"` is still refused, and its refusal also says to relaunch with `model: "default"` and a `reason`, on the default rung. A tie refused while the key is off (or does not apply) ends with the sentence naming the key: a builder launch whose risk tag sends it to the strong rung may run on the foreman's own model when `ladder.equalOnStrongRisk` is true (user or overlay config).

When the refused model is a role's own normal (mapped default) model and both it and the foreman's model are ranked, the refusal adds the cause and the way out: `<model> is the <role>'s normal model: run the foreman on a model ranked above it.` (`ranked at or above it` for a role under `at-or-below`). The sentence names the first role of the launch whose own policy refuses; it is left out for a strong rung and when either model is unranked. This is why the `claude-bridge` presets need an Opus or stronger foreman: under a Sonnet foreman the explorer's and the builder's Sonnet tie and are refused, under a Haiku foreman both roles are refused; the reviewer list is exempt. `/foreman doctor` says so before a launch does (`FAIL <role>'s normal model <m> is not launchable under the foreman model <f>`). Every other refusal keeps its text.

**Session model.** A session opened from Pi needs the owner's confirmation, whatever model it runs on (see [sessions](sessions.md)); there is no rank rule for sessions. The `claude-bridge` and `github-copilot` presets map `session-foreman` to Opus 5.5; `openai-codex`, `openai` and `google` map it to their foreman model.

**Presets** under `config/presets/` are opt-in overlay files, never merged by default. Apply one with
`foreman config apply-preset <name> [--foreman <model id>] [--dry-run]` (`foreman config …` means `/foreman config …` in Pi or `bin/foreman config …` in a checkout; merges into `<agent dir>/foreman.json`,
keeps your other keys, backs up the old file; see [install](install.md)), or copy the parts you want by hand. The rank-tier `inexpensive` preset is in [presets](presets.md):

- `claude-bridge.json`: ranks fable > opus > sonnet > haiku; foreman Opus 5.5 (high); explorer and builder Sonnet 5.5 (medium) with a strong Opus 5.5 rung; reviewer list Sonnet then Opus; the permission classifier (`review.model`) on Sonnet 5.5 (the judge bench: Haiku cleared owner rows at every thinking level, Sonnet at low did not; Haiku stays an explicit opt-in);
  `childPolicy: below`, so an Opus builder or explorer strong rung needs a Fable foreman or
  `rolePolicy.<role>: at-or-below` (under an Opus foreman the builder's FAIL climb is skipped unless its risk tag calls for the strong rung); `ladder.equalOnStrongRisk: true`, because for coding the two lower models are mostly enough and the foreman's model is for work where security or safety is crucial: only a builder launch whose risk tag calls for the strong rung runs on the foreman's own model, while a failed review, context and stuck stay on the lower rung; `childMaxThinking: high`; the foreman idle rung on Sonnet 5.5 (medium); and the
  1-hour cache values ([presets](presets.md#claude-bridge-cache-values)).
- `claude-bridge-sonnet-reviewer.json`: the same with only Sonnet 5.5 (medium) for the reviewer;
  explorer, builder and auto-review unchanged. Opt-in, not the default: the bench rows decide whether it pays.
- `github-copilot.json` and `openai-codex.json`: the subscription presets (GitHub Copilot and ChatGPT login); ranks, role maps and the Sol-only-reviews rule are in [presets](presets.md#subscription-presets).
- `openai.json` (astra > sol > terra > luna: `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna`; Sol only in the reviewer list) and `google.json`
  (`gemini-*-pro*` > `gemini-*-flash*`; `at-or-below`, because the strong rung is the foreman's own pro model). Ids
  are from Pi's model registry; tiers follow capability class so cross-provider comparisons hold.
- Astra models (`gpt-6-astra`, `gpt-6.2-astra`, `gpt-6.3-astra`) reject thinking `off` (on the `openai` provider also `minimal`); Pi raises an unsupported level upward, to `low`, without a message. A judge or reviewer set to `:off` on such a model therefore runs on `low`. The harness passes the suffix as written; the presets are unchanged.

To keep Opus for children (for example `strong` under a Fable foreman), name it in that
role and either set `ladder.childPolicy: "any"` (every model available) or rank the foreman above it.

## Auto review model

The model of the permission classifier (the `review` role; see [permissions](permissions.md#the-judge)) uses the `review` role (`providers.<p>.roles.review.model`); when unset it picks the
cheapest role-map model (by registry input price, with auth) and traces it as `by: "auto"`; with none, every judge-first call is refused with the no-model reason and nobody is asked. The judge thinks at `providers.<p>.roles.review.thinking`, else the model's `:level` suffix, else `high` (capped by `maxThinking`). `/foreman doctor` prints `classifier model: <p>/<m> (configured, thinking <level>, timeout <n> ms)`; `/foreman doctor` and `/foreman setup` print a WARN when the model came from the auto pick (it can change with the registry; set `providers.<p>.roles.review.model`) or when there is none.

## Review critic

The config list `review.critic` (default: four questions: is it lean and the right layer, real repeated friction or an
invented edge case, code or config we would not miss, does it move toward the Pi top-chair switch) is rendered as a
`[pi-foreman critic]` block into every `reviewer` task, after the ledger block. The review answers
each question once per ledger item as a line `CRITIC: <item> Q<k>: <answer>`; an item that fails question 3 is dropped, not
built. The harness does not parse or enforce the lines. A builder or explorer task gets no block. An overlay or preset
replaces the list through the normal config layering; an empty list renders no block.

Design record for the ladder: `design/architecture.md`
[role ladder and rank policy](../design/architecture.md#role-ladder-and-rank-policy).

## Further role and provider keys

| Key | Meaning and layer rule |
|---|---|
| `displayPresets.<name>` | Named display-name presets, each a map `{role id: display name}`; chosen by `displayNames`. |
| `roles.<role>.promptAppend` | Text appended to the role prompt, as its own system section (`pi-foreman-role`) of the launched child. Read once per child session, so every request carries the same text. |
| `roles.<role>.file` | A role file that replaces the role prompt: setup writes its body (frontmatter dropped) into the generated `agentOverrides.<role>.systemPrompt`. A relative path resolves against the directory of the config file that sets it. User or overlay config only; a project or session value is ignored. Applies to `explorer`, `builder` and `reviewer`. Re-run `/foreman setup` after you change the file; `/foreman doctor` reports a drift. |
| `roles.<role>.tools` | Strict tool allowlist, written into the generated settings (informational for the foreman); project/session can only narrow it. |
| `roles.<role>.searchable` | Tools a child of the role finds on demand through `tool_search`: part of its generated allowlist (`tools` plus `searchable`, after the child-denied filter) and declared in the child's requests like the rest of the allowlist: since pi-subagents 0.89 a child aborts when a tool its role allowlists is missing from the request, so a child hides nothing (a foreman session ignores the key). The key keeps the names findable and costs the tokens of their declarations. Default: the builder has `foreman_move` and `foreman_copy`, other roles none. A project or session can only narrow it, and a name dropped from `tools` cannot come back through it. Re-run `/foreman setup` after a change; `/foreman doctor` reports a drift. |
| `roles.<role>.mcp` | The MCP ceiling of a child role, by configured name: `server` for all its tools, `server/tool` for one. A child gets only what its launch names inside it (`mcp` on `subagent`); a launch without `mcp` gives the child no MCP tools, and a launch can never widen the ceiling. The tools load on demand through `tool_search` in the child (on a `mcp.directProviders` provider the allowed deferred ones are preloaded, see below); no `mcp:` entries are written to the generated tools. Default none. User or overlay config only; a project or session value is ignored with a warning. A launch that names a server inside this ceiling lifts every `denyTools` entry for that server's tools (also entries a user or project layer added), so the read-only roles can use a named server; a config error for `foreman` and `session-foreman`, which already load every enabled server in `mcp.json`. |
| `roles.<role>.skills` | Skills a child role gets as catalog entries, by name (one plain path segment; no `/`, `\`, `.`, `..`, glob characters or `:`). A `skills` list in your config replaces the default list of that role, it does not add to it: repeat the defaults you want to keep (for example `security-review` on the reviewer). A role gets only the skills it names: `inheritSkills` stays off and the system prompt is replaced, so an unnamed skill is not listed. Written to the generated `agentOverrides` only when non-empty. Default none. User or overlay config only; a project or session value is ignored with a warning. |
| `roles.<role>.denyTools` | Tool-name globs (`*` wildcard) a child of the role never gets: the call is denied, never asked, before the permission gate. Defaults: `mcp__*` for `explorer` and `reviewer`, so MCP tools are denied for the read-only roles unless the launch names a server inside `roles.<role>.mcp` (that lifts the deny for that server's tools only; unnamed MCP tools stay denied, non-MCP entries are untouched). Layers only add entries; none removes one. A child whose launch binding cannot be read gets `mcp__*` denied. The check runs in the `tool_call` hook, and every inner call of a codemode script runs through the hooks on its own, so the deny applies to those calls too. |
| `roles.<role>.timeoutMinutes` | Run-time default of one launch (defaults: explorer 20, builder 60, reviewer 60): written as the launch's `timeoutMs` when the launch passes none. A launch `timeoutMs` (or `maxRuntimeMs`) wins in either direction; every written deadline is capped at `ceremony.launchTimeoutCapMinutes` (default 120), the only hard ceiling on a limit. A launch whose own limit the cap cut gets one line in that launch's result (`pi-foreman: the time limit <asked> ms asked for the <role> was cut to <written> ms by ceremony.launchTimeoutCapMinutes.`), next to the model-switch lines; the trace keeps its `launch_timeout` event. For a single builder or reviewer launch the limit counts active time only: the time the child waits in the shared test queue and the time its test runs take are not counted (overlaps count once), and the written deadline (the hard end) is the limit plus the cap (at most twice the cap), so test time has room; the child's own tool calls are refused once its active time passes the limit (the notice names the limit, the active time and the test time). A `tasks` or `chain` launch with a builder or reviewer entry gets the same deadline (limit plus cap) but no clock of its own: pi-subagents passes no per-helper binding to group entries. The launch answer carries one line with the limit, the rule and the hard end. |
| `roles.<role>.childMaxTurns` | Ladder: assistant turns after which a child of this role is steered once to stop and hand off (rung up when on its bottom rung). Default: reviewer 100. It wins over `providers.<p>.childMaxTurns` and `ladder.childMaxTurns`; `ladder.maxTurns.<role>` wins over it. |
| `providers.<p>.roles.<role>.model`, `providers.<p>.roles.<role>.thinking`, `providers.<p>.roles.<role>.codemode` | The provider's model for the role as `<provider>/<model>`, its thinking level (capped by `maxThinking`) and a per-provider codemode override. |
| `providers.<p>.roles.foreman.model`, `providers.<p>.roles.foreman.thinking`, `providers.<p>.roles.foreman.codemode`; `providers.<p>.roles.session-foreman.model`, `providers.<p>.roles.session-foreman.thinking`, `providers.<p>.roles.session-foreman.codemode` | Each main-session role takes a single model string, not a list, with its own thinking level and codemode override. `providers.<p>.roles.session-foreman.idle.thinking` sets the thinking level on its optional `idle` entry. |
| `providers.<p>.roles.<role>.strong.model`, `providers.<p>.roles.<role>.strong.thinking` | Stronger model for the role, picked by the strength keyword `strong` (the builder also on a heavy tier). User or overlay config only. |
| `providers.<p>.roles.reviewer.codemode` | The same per-provider codemode override for the reviewer. |
| `providers.<p>.roles.foreman.idle.model`, `providers.<p>.roles.foreman.idle.thinking` | The idle rung of the foreman: the model (and thinking level) a notice turn on a cold cache runs on. Unset: no downshift. The reviewer compares against the live model; rank checks keep using the base model. User or overlay config only. The reviewer does not downshift; `providers.<p>.roles.reviewer.idle.model` and `providers.<p>.roles.reviewer.idle.thinking` do not affect its pick. |
| `ladder.idleDownshift.enabled`, `ladder.idleDownshift.causes` | The idle downshift on or off (default true) and the turn causes that may use it (default `child`, `wake`, `intercom`, `other`); a project or session can only set false or remove causes. |
| `providers.<p>.childMaxTurns` | `childMaxTurns` for every role of this provider. User or overlay config only. |
| `ladder.maxTurns` | Per-role turn limit, `{role: turns}` (default `{builder: 100}`); wins over `childMaxTurns`, which stays the fallback. User or overlay config only. |
| `ladder.contextCap` | Per-role absolute context cap in tokens of one call, `{role: tokens}` (default `{builder: 250000}`, 0 = off). User or overlay config only. |
| `ladder.rolePolicy` | Per-role rank policy (primary reviewer list picks are exempt), `{role: below\|at-or-below\|any}`, overriding `ladder.childPolicy`. User or overlay config only. |
| `ladder.strongOnRevision` | A builder revision after a reviewer FAIL launches on the strong rung (`rung_up` reason `review_fail`; default true); project/session can only set false. |
| `roles.<role>.strongOnRevision` | Per-role override of `ladder.strongOnRevision`, wins over the provider key; project/session can only set false. |
| `providers.<p>.strongOnRevision` | `true`: every revision round relaunches the builder on its strong model (reason `revision`); `false`: no climb, also not after a FAIL; unset: `ladder.strongOnRevision` decides. Project/session can only set false. |
| `providers.<p>.review.timeoutMs` | No effect on the permission gate: `gate.reviewTimeoutMs` (default 60000 ms) sets the judge's time limit, and a timeout refuses the call with a reason. |
| `providers.<p>.fallback.provider` | One explicit fallback provider for roles this provider does not map (auth failure or unavailability only). |

A skill's `SKILL.md` may carry extra frontmatter keys (`metadata`, `compatibility`, `allowed-tools`, `context`, `agent`); both Pi and pi-subagents tolerate and ignore them, so they change neither the catalog entry nor the role.

## Skills and MCP per role

The table above has the key rows; this section gives the behaviour.

### `roles.<id>.skills`

- A child role gets the skills it names, as catalog entries (name, description, location). `inheritSkills` stays off and the system prompt is replaced, so an unnamed skill is not listed. The child reads the body with the `read` tool.
- A name is one plain path segment. The repo copy (`<repo>/.agents/skills`) wins over a user copy (`~/.agents/skills`, `<agentDir>/skills`) of the same name. Pi's loader takes the frontmatter `name` and falls back to the directory name; the role resolver matches by directory name, so keep the two equal.
- User or overlay config only; a project or session value is ignored with a warning.
- Visibility: the skills a role names follow the same three inputs as the foreman's skill list (`skills.visible`, `skills.hidden`, frontmatter `metadata.visibility: search`; see [tools](tools.md#deferred-tools-and-searchable-skills)). `/foreman setup` writes only the visible ones into the agent file. The child computes the hidden ones itself from the same config, finds them with `tool_search` and gets a `pi-foreman-skills` prompt line naming them.
- Read scope: shell reads are granted per role, only for the skill dirs that role names. The `read` tool sees the union of the skills any role names. `/foreman setup` re-renders the `external_directory_read` keys, so re-run it after changing `skills` (see docs/permissions.md, "Skill reads").
- Residual: a package skill under `{agentDir}/npm/node_modules`, or a skill from a settings `skills` path, still asks when a child reads its body. An in-repo named skill stays denied to a child's shell read (the `read` tool works).
- The package ships two generic skills, listed in `pi.skills`: `skills/skill-authoring` (writing and debugging skills) and `skills/prompting-guides` (writing system prompts, role files and briefs for a target model family). Name either in a role's `skills` to give that role the guide. It also ships `skills/handoff`, for the main session (session briefs and rulings), and `skills/receiving-findings`, for triaging findings from outside the work before a round takes them; no role needs either. It also ships `skills/repo-audit`, a read-only audit of a repository for the main session; no role needs it. It ships `skills/finding-logic-bugs` too, an informal correctness proof of a checker, guard or parser; the reviewer's default list names it, so it is listed for the reviewer on every occasion, and it is read only on a high-stakes review. It ships `skills/creating-verify-skills` too (searchable), which guides the main session in building a check for code that unit tests reach badly (a generator test, or a TLA+ model of a state flow) and in leaving a project-local verify skill; no role needs it. It ships `skills/adding-allow-sentences` too (searchable), which guides any agent in asking the owner for an allow sentence, as a script the owner approves, when the judge keeps sending the same kind of call to the owner; no role needs it. It ships `skills/updating-packages` too (searchable), which guides the session that a [handed-over package update](install.md#update-with-an-agent) starts; no role needs it.
- `skills/reviewing-permissions` is a searchable skill for the steward. Its read-only gate log reader supplies the permission table in the steward report; no child role needs it.
- Per launch: `subagent({agent, task, skill})` gives that one child other skills. `skill` is a name, a CSV of names or an array of names (pi-subagents `SkillOverride`); `false` gives the child no skills for that launch. It replaces the role's `skills` for that launch, so name the role's own skills too to keep them. The launch gets a hint line for each: a skill the task names in an explicit form (`skill <name>`, `<name> skill`, `skills/<name>`, or `skill` within two words of the name; a bare name in prose does not count) that the child cannot load, with a suggested key that lists the role's skills too, and a launch key that leaves out a role skill (trace `skill_drop_hint`). The child gets a catalog entry for each skill it names and reads the body and `references/` with the `read` tool. The read fences above still apply, unchanged: a skill that no role names may be refused by them. A launch that names `skill` is not refused for it. Example: `subagent({agent: "builder", task, skill: "prompting-guides"})`.

### `roles.<id>.mcp`

- A list of strings: the **ceiling** of what a child of the role may load. An entry is `server` (all of its tools) or `server/tool`. Default none.
- The ceiling alone gives a child nothing: a launch names the servers or tools its child needs (`mcp: ["server", "server/tool"]`, see "Per-launch narrowing" below). A launch without `mcp` gives the child no MCP tools, on every provider.
- MCP tools load **on demand**. Nothing is declared in the child's prompt up front, except the tools a launch names as `server/tool` (on every provider; their exposure must be `deferred` or `codemode`, Pi's default for a server in `mcp.json`, since `tool_search` activates both and an activated tool is callable directly) and, on a `mcp.directProviders` provider, the tools of a server named whole without named tools when they fit under `mcp.directMaxTools` (see the paragraph and the table below): every child role's generated tools carry `tool_search` (no `mcp:` entries are written any more), and the child loads a tool when its task needs one. A child with an empty ceiling, or whose launch named no `mcp`, has no MCP tool to find or call and sees no declaration; `tool_search` stays declared in every child (its role allowlists it, and a child never removes an allowlisted tool).
- core-adapter, which runs in every child, loads Pi's MCP extension with a filtered server list. A server outside the ceiling never starts in the child and is not listed; each call to an `mcp__` tool is checked against the ceiling again and refused with `` pi-foreman: `<tool>` is outside the MCP scope of role <role> (roles.<role>.mcp[, launch mcp]) `` (trace `guard: "mcp_scope"`). `denyTools` is lifted for a server or tool the launch names inside the ceiling (D289); every other MCP tool of the role stays denied.
- User or overlay config only; a project or session value is ignored with a warning, because a server runs a command.
- Servers come from Pi's `<agentDir>/mcp.json`; the project `.pi/mcp.json` counts only when the project is trusted. Tool names are `mcp__<server>__<tool>`; a character outside `[A-Za-z0-9_]` becomes `_`. Server names compare in both `-` and `_` forms.
- Adding a server is two lines: the server in `mcp.json` and its name in `roles.<id>.mcp`. A child then gets the server only when its launch names it (`mcp: ["<server>"]`); a launch without `mcp` gives it none. No `/foreman setup` re-run is needed for MCP changes.
- A server that is down is absent from `tool_search` results; the child reports the missing tool with `foreman_report` and you check `/mcp`.
- The read-only roles (`explorer`, `reviewer`) deny `mcp__*` through `denyTools` by default.

Exposure in the child, per allowed server:

| `mcp.json` exposure | In the child |
|---|---|
| `deferred` | stays `deferred` |
| `codemode` | stays `codemode` |
| `direct` | becomes `deferred` (an exact tool name is unknown at setup, and Pi does not declare a `direct` tool under the child's `--tools`; the only up-front path is the `mcp.directProviders` preload below) |
| `hidden` | the server is dropped |

`toolExposure` values map the same way. A `server/tool` entry sets the server `hidden` and lists only the allowed tool names in `toolExposure`; every other override, wildcards included, is dropped. Several `server/tool` entries for one server merge. In the ceiling a bare `server` entry wins over the `server/tool` entries of that server; in a launch the two are kept apart (see the table below). `enabled: false` in `mcp.json` keeps the server off in children too.

Providers that fix the tool list per turn (`mcp.directProviders`, default `["claude-bridge"]`; user or overlay config, `[]` turns it off): pi-claude-bridge builds its tool list once, when a turn starts, so a deferred tool that `tool_search` loads mid-turn is never callable there (the provider answers `No such tool available`). For a child whose model provider id is in that list, core-adapter loads the allowed deferred tools itself before the child's first prompt, as `tool_search` would, so the first request already declares them. It waits up to 10 s for the allowed servers to connect (a server that is down delays the start by that long), loads only tools inside the ceiling and the launch narrowing, and writes the trace event `mcp_child_direct` (`provider`, `servers`, `count`). The prompt grows by the schemas of those tools. When the tools of servers named whole without named tools, plus the named tools, would be declared above `mcp.directMaxTools` (integer, default 40; user or overlay config), none of those server tools is declared (the named tools still are): the trace event is `mcp_child_direct_capped` (`provider`, `count`, `cap`) and a line in the child prompt says that nothing is declared up front, that the tools are found with `tool_search`, and how the launch names tools (`mcp: ["server", "server/tool"]`; or the user raises `mcp.directMaxTools`); the child files it with `foreman_report`. Other providers keep on-demand loading for the tools of a whole server, but still declare the tools a launch names as `server/tool`. The child's provider id is its model's provider, read at each `before_agent_start` until the first prompt on a listed provider (it may be unset earlier). A `direct` server is not an alternative: under a child's `--tools` allowlist Pi will not declare a `direct` MCP tool, which is why `direct` becomes `deferred` above.

If the running Pi has no MCP loader on disk (for example a compiled Pi binary), MCP is refused in that child with the trace event `mcp_child_unsupported` and a line in the child prompt that tells the child to report it with `foreman_report`; there is no silent fallback.

What a launch form gives the child (`s` a server, `t1` a tool of it; the cap is `mcp.directMaxTools`, default 40):

| Launch `mcp` | Direct provider (`mcp.directProviders`) | Other provider | Not reachable |
|---|---|---|---|
| `["s"]` | all of `s` up front if its tools fit under the cap, else none up front and all by `tool_search` | none up front, all of `s` by `tool_search` | other servers |
| `["s/t1"]` | `t1` up front | `t1` up front | the rest of `s` (refused when called) |
| `["s", "s/t1"]` | `t1` up front; the rest of `s` by `tool_search`, never in bulk, whatever its size | the same | other servers |
| `["s", "u/t2"]` | `u/t2` up front; `s` up front if `s` and `u/t2` fit under the cap, else `s` by `tool_search` | `u/t2` up front; `s` by `tool_search` | the rest of `u` |
| more than the cap in `server/tool` entries (duplicates count once) | refused at launch | refused at launch | |

A launch that names more `server/tool` entries than the cap is refused (`launch_refused`, reason `mcp_named_cap`; the text gives the count, the cap, `mcp.directMaxTools` and the way out: name fewer tools, the rest of a server named whole is found with `tool_search`); the child keeps a guard for the same case and declares none of them (trace `mcp_child_named_capped`). A child whose launch named MCP gets one prompt line (system section `pi-foreman-mcp`), which has these parts:

- **Content.** It opens "MCP tools declared in your tool list:", lists the up-front MCP tools ("none", or "all N tools of server s" / "the only tool of server s" for a server declared in bulk; "N tools of server s" when tools of that server that `tool_search` can load (`codemode` ones) stay undeclared, and the server is then also in the `tool_search` sentence; with per-tool `hidden` exposure the line says "No other MCP tool is reachable" instead), says which servers' tools are found with `tool_search` (or that nothing else is reachable, or, beside a no-tool sentence, that nothing else is declared), and lists a named tool that a server which did register tools does not have, or whose exposure is neither `deferred` nor `codemode`, as not available.
- **When the text can change.** It is set from the first prompt that has a model provider. The named tools are declared once, there; the bulk of the servers named whole is decided at the first turn on a `mcp.directProviders` provider, which may be a later one. The text is the same on every turn on one provider and changes only at a turn where the model provider changes to a direct one: tools get declared, or the over-the-cap note replaces the line, where the request prefix changes anyway. A later read of Pi's MCP server list changes nothing in it.
- **A server with no tool.** For a server named (whole or by tool) of which no tool registered by the end of the readiness wait, the line says "MCP server s registered no tool: it did not answer in time or it is hidden in the MCP config, so its named tools (s/t) are not declared; report it with foreman_report." (without the "so its named tools" clause for a server named whole only). The line cannot tell a hidden server from a silent one, does not send the child to `tool_search` for it and does not promise its tools later; beside it the line says "No other MCP tool is declared in this launch.", never "reachable". A later turn on a direct provider judges a server named whole without named tools from what is registered at that turn; the named-tool part stays as decided at the first turn.
- **Over the cap.** A launch of bare servers over the cap gets the over-the-cap note above instead of a line; a launch with named tools gets the line plus one sentence: with the N named tools, the M MCP tools of the servers named whole are over the cap (N plus M), so they are not declared and found with `tool_search`, and the child reports that with `foreman_report`.
- **Trace.** The parent cannot know how many tools a server has, so a launch that names a server without a tool of it, with `mcp.directProviders` not empty, gets a short launch note (trace `mcp_launch_whole`): over the cap nothing of the server is declared up front and the child searches, and how to name tools. Every launch with `mcp` writes the session trace event `mcp_launch` when its `mcp` list is accepted, before the remaining launch checks, so a launch refused later (output path, unchecked heavy launch, no plan) still wrote it, like `mcp_launch_hint` and `mcp_launch_unknown_server`; the event carries (`role`, `upfront` = the count of named tools, `servers` = the servers named whole); the count of tools the child can find with `tool_search` is not known at launch and appears only in the child's trace.

Per-launch narrowing: `subagent({ agent, task, mcp: ["server", "server/tool"] })` gives that one child the named part of the ceiling. Name each tool the task will probably need as `server/tool` (it is in the child's tool list from the first request) and add the bare `server` so the child finds the rest with `tool_search`. Each entry must lie inside the role's ceiling (`server` only if the role lists that server; `server/tool` if the role lists the server or that same entry), else the launch is refused with `pi-foreman: launch mcp entry <x> is outside roles.<role>.mcp`. `mcp: []` and an absent field both mean no MCP for that child: no server starts and no MCP tool is found or callable; `tool_search` stays declared. A launch without `mcp` whose task text names a server of the role's ceiling gets a hint line when the name is explicit: inside `mcp__server__tool`, or as a whole word within two words of the word `mcp` (`chrome MCP`, `MCP server chrome`, `mcp: ["chrome"]`; `-` and `_` forms, any case). A bare server name in prose, or `server/tool` alone, does not count. The hint is a line in the launch receipt, naming the server and `mcp: ["<server>"]`, and the trace event `mcp_launch_hint`; it is a hint, never a refusal. `options.mcp` is refused. A server name that `mcp.json` does not know adds a warning line to the launch receipt and the trace event `mcp_launch_unknown_server`; the launch still runs.

Groups take the same field per entry: `tasks[i].mcp`, `chain[i].mcp`, `chain[i].parallel[j].mcp`, and a dynamic fan-out step (`chain[i].parallel` given as an object with `agent`) carries one `mcp` for its children. Each entry is validated against that entry's role. pi-subagents does not yet forward per-entry bindings to the children of a group, so a group that needs MCP (any entry carrying `mcp`) is refused with `pi-foreman: group launches with MCP need pi-subagents with per-entry bindings (pinned <ver>); launch these roles as single subagent({agent, task}) calls`. A group whose entries carry no `mcp` runs, also for a role with a ceiling: its children get no MCP. A child without a binding fails closed: no MCP; `tool_search` stays declared.

Upgrading from the `mcp:` grant: generated agent files that still carry `mcp:` entries make `/foreman doctor` report the settings block as out of sync; re-run `/foreman setup` once.

One non-error and one config error:

- A `denyTools` entry over a `roles.<id>.mcp` entry is no config error: the launch that names the server lifts it.
- `roles.<id>.mcp: only child roles take mcp; the main session already loads every enabled server in mcp.json` (hits `foreman` and `session-foreman`).
