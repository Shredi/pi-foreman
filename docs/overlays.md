# Overlays

> Covers private and organisation overlays, how to install one, the one-way rule and the extension points.
> Read it when you add your own model map, roles or tools, or ship pi-foreman to a team.
> Overlays consume a released version, pinned exactly; nothing flows back into this repo.

## Three layers

1. This generic harness (public): Pi extensions, `agents/`, the Python core and the installer.
2. A user's private overlay: model map, extra agents, repository list, personal preferences. A Pi package plus `foreman.json` in the Pi agent dir.
3. An organisation-owned overlay: provider gateways, internal tools and skills, default policy for its users. A Pi package that declares `pi.foreman.config` in its `package.json`.

Overlays live outside this repo and only consume released versions of it, pinned to an exact `pi-foreman@x.y.z`.

## Install

```sh
foreman setup --overlay npm:<pkg>@<exact-version>
```

Ranges are refused (from a checkout, `node setup.mjs --overlay ...` is the same command). The installer never edits overlay files and refuses to merge overlay keys into pi-foreman's own files.

## After-update steps

An overlay can tell its users what to do after an update: a new setting, a removed one, a manual step. The steps are data in the overlay's own
repository, one JSON file per step; pi-foreman reads and prints them and never runs anything from them.

1. Name the folder in the overlay's `package.json`, and state the Pi versions it works with:

   ```json
   {
     "name": "@acme/pi-overlay",
     "version": "1.4.0",
     "peerDependencies": { "@earendil-works/pi-coding-agent": ">=1.11.0" },
     "pi": { "foreman": { "config": "./foreman.json", "afterUpdate": "./after-update" } }
   }
   ```

   Write a real Pi range: `>=x.y.z`, `^x.y.z` or `x.y.z`. `"*"` or no entry states no minimum, so nobody can check before an update whether the
   new version runs on the installed Pi, and the user has to decide. If `package.json` has a `files` list, add the folder to it.
2. Add one file per step. This one is `after-update/-acme-pi-overlay-aa4b27-gateway-url.json`:

   ```json
   {
     "id": "-acme-pi-overlay-aa4b27-gateway-url",
     "kind": "config",
     "text": "The gateway address moved to its own key. If you had changed the old one, copy your value over.",
     "settings": [{ "key": "acme.gateway.url", "default": "https://gateway.example.org" }],
     "removed": ["acme.gatewayUrl"],
     "release": "1.4.0"
   }
   ```

3. Check the files from the pi-foreman package folder; the check needs no install of the overlay and changes nothing:

   ```sh
   node scripts/foreman_release_steps.mjs check --dir <overlay folder> --package @acme/pi-overlay
   ```

| Field | Rule |
|---|---|
| `id` | Required. The file name without `.json`. Starts with the package's slug, so ids of two packages never collide: the package name with every character outside `a-z`, `0-9` and `-` replaced by `-`, then `-` and the first 6 hex digits of the name's SHA-256. You need not compute it: the check prints the prefix it expects. |
| `kind` | Required. `setup`, `config`, `restart`, `reload` or `manual`; the steps are printed grouped in this order. |
| `text` | Required. What the user does, and who can skip it. Printed as one line without control characters. |
| `settings` | Optional. New settings as `[{"key": "a.b", "default": 1}]`. |
| `removed` | Optional. Settings the release no longer reads, as dotted key names: `["a.b"]`. A setting named only in `text` is not treated as added or removed. |
| `release` | Required. The overlay version that needs the step, as `x.y.z` or `x.y.z-rc.N` (no other prerelease form). An update from one version to another shows the steps after the old version, up to and including the new one. |

A downloaded package is untrusted, so the folder is read under these limits, and one violation refuses the whole folder: the path in `package.json` is
relative and has no `..` (write `/`, also on Windows); the folder exists inside the package; no folder on the path, no step file and not the
`package.json` itself is a symbolic link or junction; and each of these files is at most 256 KiB. Without `pi.foreman.afterUpdate` a package has no steps.
To see what users of a version range get, run the same command with `list <from>..<to>` in place of `check`; `list` alone prints every step.

## One-way flow

Overlays never patch the harness, and nothing from an overlay is ever copied back here. Changes to the harness
come as public issues or PRs written from scratch. Config merges in the order package defaults -> organisation
overlay -> user -> project -> session (see [install](install.md)); there are no organisation safety bounds, and
only a repository's project file is held to tighten-only.

## Handshake

The core adapter sets `globalThis[Symbol.for("pi-foreman.core.v1")] = { version, pkgRoot, api: 1 }` (`version` from
`package.json`) and emits `foreman:ready` with the same payload on `pi.events` at `session_start`. An overlay checks at
its own `session_start`, not in its factory (load order between packages is not guaranteed). If the key is missing it
posts one notify and returns without throwing:

```ts
pi.on("session_start", (_e, ctx) => {
  const core = (globalThis as any)[Symbol.for("pi-foreman.core.v1")];
  if (!core) {
    ctx.ui.notify("pi-foreman core adapter not loaded; install it with pi install git:github.com/Shredi/pi-foreman", "warning");
    return;
  }
  // core.api === 1; core.version and core.pkgRoot are available
});
```

## Tool or skill

Build a tool when the model needs structured, guarded, frequent calls, or when the overlay must inject policy
(auth, output caps). Build a skill when it is knowledge plus a CLI that already exists. The generic harness ships
at most one optional tool pack, git (`tools.git`, see [tools](tools.md)). Employer-specific tools (CI, artifact
stores, ticket or wiki systems) never go into the harness: they live in the work overlay, which lists pi-foreman
as a prerequisite.

Example work overlay, placeholders only:

- `<ci-system>` status is a tool: frequent, needs auth, and its output must be capped before it reaches the model.
- `<wiki>` lookup is a skill: it explains how to use the wiki's existing CLI.

The overlay's prerequisite check is the existing [Handshake](#handshake): `globalThis[Symbol.for("pi-foreman.core.v1")]`
and `foreman:ready`. There is no second handshake.

## Extension points

| Point | How an overlay contributes |
|---|---|
| Roles | Role files in its package via `pi.subagents.agents`, listed in `roles.<id>.file`; `promptAppend` adds text to an existing role; `file` replaces its prompt. A role `skills` list replaces the default list (repeat `security-review` and `finding-logic-bugs` to keep them). Ids stay neutral. |
| Providers and models | A `providers.<p>` block; the provider itself as a Pi extension (`registerProvider`); [presets](presets.md) resolve role models from its `ranks`; `providers.<p>.models` gives context windows and price tiers for models Pi's registry lacks (see [Models Pi does not list](#models-pi-does-not-list)) |
| Display names | `displayNames` preset or per-id map |
| Skills | `skills/` in the overlay package (Pi skills format) |
| Deferred tools and searchable skills | `tools.deferred` (tools or globs whose declarations are left out until `tool_search` finds them), `skills.visible` / `skills.hidden` (which skills are listed; the rest are found with `tool_search`) and `roles.<x>.searchable` (tools a child role may find through `tool_search`; a child still declares them, see [tools](tools.md#deferred-tools-and-searchable-skills)). User or overlay config sets them; a project or session may only add names. See [tools](tools.md#deferred-tools-and-searchable-skills). |
| Gate rules | None: an overlay has no policy files. The protected targets live in the user's `permissions.json` (see [permissions](permissions.md)); `permissions.profile` has no effect any more, `gate.readTools` may be set from an overlay (extension tools judged like read/grep, see [permissions](permissions.md#read-tools)). An overlay can read the key-file list the secret-path floor uses, `config/secret-paths.json` in the pi-foreman package (a JSON array of name globs). An overlay can only tighten the gate's other keys |
| Child extensions | `safety.requiredChildExtensions` |
| MCP servers | Pi `mcp.json` or `registerMcpServer` from the overlay extension |
| Events | `foreman:ready` on `pi.events` (see Handshake), `foreman:lesson` (see [Lessons](#lessons)) and `foreman:pr_head_changed` (see [Add-on API](#add-on-api)); no other `foreman:*` events are emitted |
| Retro reports | `retro.workspaceKey` sets the workspace key written on a report row (see [retro](retro.md)). User or overlay config only. |
| PR sources and wake rules | `tools.prSources` names scripts the PR tracker runs per open PR for checks and comments GitHub lacks, and `tools.prWake` picks which watch events wake the session (see [PR sources and wake rules](#pr-sources-and-wake-rules)). User or overlay config only. |
| Ceremony, fan-out, fallback | `ceremony.*`, `fanout.max`, `providers.<p>.fallback` |
| Host pressure limits | `resources.*` (see [resources](resources.md)); a project file may only tighten them |

### Add-on API

A second process-wide key, `globalThis[Symbol.for("pi-foreman.addon.v1")]`, holds `{api: 1, features: ["beforeLaunch", "prHeadChanged", "prLabel", "reviewState"], onBeforeLaunch, prLabel, reviewState}`. The core claim and the `foreman:ready` payload stay as they are. `api` stays 1 while the functions below keep their shape; check `features` for what is there. The object is set when the extension loads and removed at shutdown. An add-on knows its own Pi session id and passes it as `sessionId`; an unknown or closed session gives `{ok: false, reason: "no_session"}` or `null`.

- `onBeforeLaunch(fn)` returns an unsubscribe function. Before a `subagent` launch is recorded, `fn` gets a copy `{sessionId, agent, occasion?, risk?, items?, tasks: [{agent, task}], cwd}` read after the same field lift the launch uses (a misplaced `options.risk` is seen at the top level; all entries of a `tasks` or `chain` launch are listed). It returns nothing to let the launch go or `{block: "reason"}` to refuse it. Every `subagent` call goes through the hooks except an action known to start nothing (fail closed: an action not on that list, one a later pi-subagents adds included, is hooked). A `{workflow}` or `{workflowScript}` call (only with `safety.subagents.allowWorkflow`) gets `{workflow: true, tasks, cwd}` plus `agent` when its structured args name one (the script text is never read). `schedule.create`, `schedule.resume`, `schedule.run` and `schedule.run-due` get `schedule: <action>` with `action`. A `steer` is hooked too (it can start a replacement run) and gets `{action: "steer", runId, agent: <the stored role when resolvable>}`. A `resume` gets `{agent: <the stored role of the resumed run, absent when it cannot be resolved>, resume: true, runId, action: "resume", tasks, cwd}`. Actions known to start nothing (status, list, get, guide, validate, stop, interrupt, doctor, `schedule.list`/`show`/`history`/`pause`/`delete`, and the like) are never hooked. A hook that throws, rejects or does not answer within 10 seconds blocks the launch with `addon_error`; an answer with a `block` key blocks too, and an empty reason becomes `addon refused the launch`. A refusal leaves no builder count, launch record, pending launch, ladder entry, manifest or batch entry. Add-ons must not block launches in their own `tool_call` handler; this hook is the one place. For a `[pre-pr]` reviewer launch `risk` is the union of the risk tags of the builder launches in that checkout (kept per session in `builder-risk.json`, so it holds after a reload) and the launch's own `risk` field; the review record keeps it.
- `prLabel({sessionId, cwd, repo, number, label, on, host?})` sets or removes a PR label through the PR host op and returns `{ok, reason?}`.
- `reviewState({sessionId, cwd})` returns a copy of the newest code review of the checkout, `{verdict, head, checkout, at, risk}`, or `null`. It is read-only.
- Event `foreman:pr_head_changed` on `pi.events` with `{sessionId, repo, number, host, from, to}`: once per new head of a watched PR. The first sighting of a watch emits nothing; after a reload the stored head is the baseline, so a head that moved while the session was down emits once at the first check. A throwing listener is ignored.

### Lessons

`foreman:lesson` is the extension point for a memory add-on. It is emitted on `pi.events` with `{id, text, group, repo, pr}`
when a report entry is set to `done` with a lesson (`foreman_reports set` with `lesson`, see [retro](retro.md#lessons)).
The lesson text and the group's name (the report's subject, or the name the steward gave it) are the only text that leaves the store: no other report text, no finding, nothing from the trace. The text is masked and
paths are cut to file names like any report text, and it is capped at 300 characters. This repository holds no memory code and
names no memory add-on; an overlay listens and decides what to keep. An overlay should keep the handler short and must
not throw: a throwing listener is ignored, and the lesson counts as emitted.

Each lesson is emitted once per store. The order is: append an `emitted` row under the store lock, release the lock, emit.
`foreman reports set ... --lesson` runs outside Pi and cannot emit; a main session emits every lesson without an `emitted`
row at its start, after `foreman:ready`. A crash between the append and the emit loses that one emit (the lesson stays in
`.workflow/reports/lessons.md`); that limit is accepted.

### Models Pi does not list

`foreman setup` derives each model's compaction point from Pi's model registry. A model the registry lacks (a bridge
provider, for example) gets no point unless an overlay declares it. The key is the model id without the provider prefix:

```json
{
  "providers": {
    "<provider>": {
      "models": {
        "<model-id>": { "contextWindow": 200000, "tiers": [{ "inputTokensAbove": 128000 }] }
      }
    }
  }
}
```

`providers.<p>.models.<id>.contextWindow` is required; `providers.<p>.models.<id>.tiers` is optional, and setup keeps the point 20000 tokens below the lowest `inputTokensAbove`. Numbers come from the
provider's published limits: setup does not guess them. See [install](install.md#what-setup-writes-for-compaction).

A provider an extension registers at runtime (no registry file) can name another provider as its base with `providers.<p>.modelDataFrom` (user or overlay config only; `claude-bridge` uses `anthropic` built in, and both claude-bridge presets set it). Price tiers then come from the base's registry entry and the context window from Pi's live model list (`pi --list-models`); a declared `models` entry still wins.

### Gate rules

The gate no longer reads policy files. `gate.policy.userFile` and `safety.policy.files` are removed keys (`foreman setup` prints one line per key it finds and names a leftover `<agentDir>/pi-foreman/policy.md`; the doctor fails on them). The protected targets and `classifier.deny` sentences live in `permissions.json` (see [permissions](permissions.md)). An overlay can only tighten: the classifier model, the floors and every other `gate.*` key stay under the gate. `permissions.profile` has no effect: profiles are gone.

### Own host CLI

To use a PR host other than gh or glab, set `tools.prHost` to a templates object in the overlay config (see
[tools](tools.md#host-templates)). Point the templates at a wrapper script that prints the documented JSON, and keep
that script outside the workspace. Project configs cannot change `tools.prHost`.

The CI detail hook is not shipped. Use `tools.prHost` templates (`find`) to adapt another host. The PR display (the herdr-app mod) is fed by `gh` only, whatever `tools.prHost` says.

Conflict rules and rationale: `design/architecture.md`
[section 2](../design/architecture.md#2-layers-and-the-overlay-contract).

### PR sources and wake rules

An overlay can teach the PR tracker about an internal CI or a review bot without touching the harness: it ships a script in its own package and names it in `foreman.json`. The script prints one JSON object of checks and comments for the PR it is given; pi-foreman validates it as untrusted data.

```json
{ "tools": { "prSources": { "internal-ci": {
  "command": "python3 /path/to/overlay/scripts/ci_status.py --repo {repo} --pr {number} --sha {head}",
  "repos": ["acme/*"]
} } } }
```

The flow stays one-way: the script and its credentials live in the overlay, and the harness only runs it. Output format, trust model, head binding and limits are in [tools](tools.md#sources); the rules that decide which events wake the session are in [tools](tools.md#wake-rules).

### Usage sources

An overlay can add rows to the status strip of the herdr-app Agents view ([herdr](herdr.md#status-strip)) for limits that
Claude replies do not carry, such as a credit balance or a team subscription. pi-foreman ships no script and reads no login;
it only runs the program you name, in the user or overlay config (a project or session value is ignored):

```json
{ "sidebar": { "strip": { "quotas": { "sources": { "credits": { "command": "example-usage --json", "seconds": 300 } } } } } }
```

Each source is `sidebar.strip.quotas.sources.<name>.command` (one command line) with an optional
`sidebar.strip.quotas.sources.<name>.seconds` (seconds between runs, at least 60, default 300).

The program is found on `PATH` or by an absolute path, outside the workspace,
no shell, its own process group, 10 s timeout, stdout up to 16 KB. It prints a JSON array on stdout and exits 0:

```json
[{"id": "credits-month", "label": "Team credits", "used": 0.41, "resetsAt": "2026-12-01T00:00:00Z", "period": "month"}]
```

- `used` is a fraction (0.41, not 41). Values from 0 to 2 are taken (above 1 is an overrun: a full red bar with the real
  percent); anything else shows a dash.
- `resetsAt` is optional (ISO text or unix seconds). `period` is optional: `5h`, `day`, `7d`, `month` (the calendar month before
  `resetsAt`) or a number of seconds; `periodStart` (ISO) works instead. Without a reset and a period the row has no marker.
- `id` matches `[a-z0-9._-]{1,40}`, `label` is cut to 24 characters and stripped of control characters, at most 8 rows are
  kept per source. The row key is `<source>:<id>`. Output is display data only and never reaches the model.
- Bad output keeps the last good rows for one more run, then they show dashes. A source that never printed a valid row
  shows one dash row named after the source, so a broken script stays visible.
- Optional row fields (old scripts keep working without them):
  - `group` (same rule as `id`): rows of one source with the same `group` fold into one combined row with the key
    `<source>:<group>`, drawn where the first member is. The bar is the capacity-weighted mean of the members' `used` (each
    capped at 1, so one overrun account cannot hide another's room); the marker is the weighted mean of the members' own
    pace, so every member's reset day counts, and shows only when every member has a reset and a period. The row's time
    text is the earliest reset. It turns red at 100 % or when every member is red on its own; a member whose reset has
    passed counts as 0 % used and not red until the script reports again. Group like rows only (week with week, not 5h with
    week). A row without a `group` whose `id` equals a group id is dropped. Hide or order the combined key.
  - `groupLabel`: label of the combined row (24 characters; the first member that has one wins; default the group id).
  - `capacity`: weight of a member, above 0 and at most 100 (default 1, a bigger plan counts more).
  - `amount` and `unit`: a money amount (under 1e9 in size, rounded to 2 decimals) and its sign (control characters removed, at most 4 characters). The strip shows
    `41.20 €` in the right column instead of the reset text; a row with `amount` and no `used` has no bar and no percent.
    Amounts are never summed over a group. An amount shows only while its row is current: after two failed runs, or after
    the row's `resetsAt`, the row is a plain dash.
- The 8-row cap counts the rows a script prints, before the fold. With three or more accounts, split into two scripts
  (week rows, balance rows).

```json
[
  {"id": "acct-a", "label": "Account A", "used": 0.20, "resetsAt": "2026-12-15T00:00:00Z", "period": "7d", "group": "week", "groupLabel": "Team week"},
  {"id": "acct-b", "label": "Account B", "used": 0.30, "resetsAt": "2026-12-18T00:00:00Z", "period": "7d", "group": "week", "capacity": 2},
  {"id": "credits-a", "label": "Credits A", "amount": 41.2, "unit": "€"},
  {"id": "credits-b", "label": "Credits B", "amount": 12, "unit": "€"}
]
```

- A weekly row your own script supplies can replace the built-in Claude rows: set `sidebar.strip.quotas.claude` to `false`,
  or hide single rows with `sidebar.strip.quotas.hide`.

### Session model example

Sessions opened by `foreman session open` run on the `session-foreman` role's model. An overlay for a provider such as `github-copilot` keeps child sessions on the foreman's own model by mapping both roles to it:

```json
{ "providers": { "github-copilot": { "roles": {
  "foreman": { "model": "github-copilot/<foreman model id>", "thinking": "high" },
  "session-foreman": { "model": "github-copilot/<foreman model id>", "thinking": "high" }
} } } }
```

`paths.hubWorkflow` names the hub ROOT (the dir that contains `.workflow/`), never the `.workflow` dir itself: the renderer appends `.workflow`, `/foreman doctor` warns and `foreman setup` refuses a value ending in `.workflow`.

## Watch sources

A watch source is a small program that prints the failing CI jobs of a place or, with `kind: "issues"`, its issues; the herdr-app watch window ([herdr](herdr.md#watch-window)) lists them. Set in user or overlay config only (a project cannot add one):

```json
{ "sidebar": { "watch": { "sources": {
  "github-ci": { "command": "node /path/to/examples/watch-sources/github-failed-runs.mjs --repo example-org/widgets --branch main", "seconds": 300, "exclude": ["*flaky*"] },
  "zuul": { "command": "node /path/to/examples/watch-sources/zuul-failed-builds.mjs --url https://zuul.example.org --tenant example --pipeline periodic", "include": ["tox-*"], "repos": ["acme/*"] } } } } }
```

Each source is `sidebar.watch.sources.<name>.command` (one command line) with optional `sidebar.watch.sources.<name>.kind` (`jobs`, the default, or `issues`), `sidebar.watch.sources.<name>.seconds`, `sidebar.watch.sources.<name>.timeoutSeconds`, `sidebar.watch.sources.<name>.include`, `sidebar.watch.sources.<name>.exclude` and `sidebar.watch.sources.<name>.repos`.

`foreman watch poll [--json]` runs the sources that are due (at most 10, one after another, `seconds` ≥ 60, default 300; `timeoutSeconds` 5-120, default 30; no shell, own process group, stdout at most 64 KB; a run starts no further source after 120 s) and writes `state/watch.json`, which `foreman radar --json` carries as `watch`. `include`/`exclude` are globs over `name`, else `title`; `repos` globs over the lowercased `repo`.

A source prints one JSON array and exits 0: `[{"id": "example-org/widgets/nightly/test", "title": "nightly / test", "state": "fail", "url": "https://example.org/run/1", "time": "2026-12-01T10:14:00Z", "repo": "example-org/widgets", "name": "nightly / test"}]`. `id` and `title` are required (`id` stable for the same job), `state` is `fail`, `warn`, `run` or `info` (only `fail` counts toward the bell), `url` https only, `time` ISO text or unix seconds, at most 50 items. An item may also carry `note`, one line of at most 80 characters (the window shows it as the reason of a new or changed issue). A source with `kind: "issues"` lists issues: its items are never counted as failures and never red; the window shows them in an **Issues** section, and the bell counts those that are new after the source was first seen or updated since (the `time` of an item is its last update). Bad output, a non-zero exit, a timeout or a missing program keeps the last good items for one run and then shows `no answer · <reason>`.

The package ships three examples in `examples/watch-sources/` (Pi installs pi-foreman as a git clone, so the files are in the package root): `github-failed-runs.mjs` (needs `gh`; about 12-20 API calls per hour per repository at 300 s), `zuul-failed-builds.mjs` (one unauthenticated GET per run) and `github-issues.mjs` (`kind: "issues"`; needs `gh`; `--repo`, optional `--label`, `--author`, `--assignee`, `--state open|all` (default `open`), `--limit` (default 30, at most 50); one `gh api` call per page of 50 issues, comment counts in the note; set `"kind": "issues"` on the source). Host and repository are arguments, there are no defaults.

