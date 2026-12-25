# AGENTS.md

Instructions for coding agents working on this repository.

## What this is

`pi-foreman` is a generic orchestration harness for the pi coding agent: Pi extensions,
agent roles, skills, a Python core (requirements ledger, guards) and an installer.

Three layers:
1. This generic harness (public).
2. A user's private overlay: model map, extra agents, repository list.
3. An organisation-owned overlay: provider gateways, internal tools and skills.

Overlays live outside this repo and only consume released versions of it. Flow is one-way:
overlays never patch the harness, and nothing from an overlay is ever copied back here.

## Constraints

- Must run on Linux, macOS and Windows.
- Python (standard library only, 3.13+) runs the existing scripts; new harness code is TypeScript, and the goal is Bun only, inside the official Pi program (see [Bun](docs/development.md#bun)). Until Node is removed, new code runs on both; a brief for a builder that writes TypeScript names this rule and that section. Existing Python may be changed. A new `.py` file is allowed only as a test (`tests/**/test_*.py`), bench task data or one of the five legacy ledger scripts `core/scripts/ledger*.py` (changed only for important fixes; they move to TypeScript later); `python-files.test.ts` enforces this. `scripts/parity_hook.py` is a temporary exception: the parity recorder of the TypeScript move ([docs/recording.md](docs/recording.md)); it is deleted when the harness Python is removed.
- Pi's file formats are the single source: `AGENTS.md`, skills under `.agents/skills/`,
  role definitions in the package's `agents/` folder. `.claude/agents/` exists only for the
  Claude Code sessions that build this repo. Checked 2026-10-03 (Claude Code 2.1.288): Claude
  Code does not load skills from `.agents/skills/` (headless probe, skill not listed).
- Role ids are neutral: `explorer`, `builder`, `reviewer`,
  `foreman`. Display names are a config preset, never hard-coded.
- Prompt cache: per-request hooks (`context`, `before_agent_start`, system sections, tool hints) only append; a message already sent stays byte-identical until compaction; a hint for one prompt goes in a message, never the system text. See [docs/cache.md](docs/cache.md#stable-prefix).
- Generic only. pi-foreman is a harness anyone can use. Nothing specific to the owner's own
  setup goes in here: no particular hosts, machines, operating-system quirks of one
  installation, remote-spawn paths to a named server, homelab tooling, private task suites or
  model-map details. Retro findings or feature ideas that only serve one person's environment
  belong in that person's overlay repo (a separate repo that pins a pi-foreman release and adds
  its own extensions, config and docs), never in this repo. When a change needs a hook for such
  an overlay, add the generic hook here and keep the specific use in the overlay. Before
  proposing or implementing anything, ask: would a stranger's installation need this? If not,
  it is overlay material.
- Settings are frozen: add no new config key or switch; change the existing behaviour instead. When behaviour changes, the old behaviour goes (pre-1.0: no compatibility switch, no migration path). A new key needs the owner's explicit approval, named in the same PR, and an entry in the pin `extensions/core-adapter/test/fixtures/config-keys.pin.json` (checked by `config-key-pin.test.ts`); without it the test and the reviewer fail the change.
- Permissions are judged by default: code refuses only a short fixed list of dangerous commands, and a call the code cannot classify goes to the permission judge. When the judge cannot vouch for a call (unsure, too slow, no model) the agent gets a refusal with the reason and rewrites the call; the owner is asked only for the fixed ask floors, self-modification, install-root and protected-target asks, a judge verdict that names one of the six danger classes, or a judge refusal that reaches the limit. Code that parses command text blocked harmless calls one case at a time, so add no tokenizer, no regex over a command line, no list of program names and no pinned shape for one more combination. One exception, because it can never block: the short skip-only list of plain read and report programs (and `foreman test-run --stop-own`, the one named non-read form; `fastallow.ts`, the classifier's read set in `effects.ts`) lets a call skip the judge, each program with the options it allows; an option or form outside that table is not fast-allowed and gets the normal handling (by default an unclassified form goes to the judge). Extend that list only in this skip-only direction. To react to an event, use a Pi hook or a structured field (tool name, a tool input field, a launch field, an exit code, a tool result). Fix a false block by narrowing or removing the rule that misfired; a new entry on the dangerous list needs the owner's decision. The clean-up towards this is in progress; until it lands, the existing checks stay as they are.
  The same holds for text one model writes for another (a report, a message, a plan): a gate reads no meaning from it. When the harness needs a fact from a model, the model gets a tool or a launch field with fields, and models read the prose. A heading or file format the harness defines is a format, not meaning.
  Gates follow the gate principle (`docs/orchestration-design.md#gate-principle`): hard only for owner decisions, the independent review, and safety and permissions; steering is a hint. A round that adds, loosens or removes a gate follows the rule "Loosening a gate" there, and every new gate gets a row in `docs/gates.md`.

## Public-repo rule

This repo is public. Never write anything private into files, commit messages or issues:
no employer or customer names, no internal hostnames or IP addresses, no paths under a
personal home directory, no names of private repositories, no personal contact details
beyond the commit author. Before committing, grep the tree case-insensitively for such
strings and fix any hit.

## Git and safety

- Stage explicit paths; never `git commit -a`.
- PRs never edit CHANGELOG.md; user-facing changes go in the PR body's `## Changelog` section.
- No secrets in the tree or history.
- Prefer recoverable deletes (trash) over `rm`.
- Probe destructive commands with `echo`, never with test inputs.

## Verifying changes

- For hermetic targeted Node tests, call `test_run` with `tests` and `nodeArgs: ["--import", "./extensions/core-adapter/test/_hermetic-env.mjs"]` (use `./tests/installer/_hermetic-env.mjs` for `tests/installer`). Shell equivalent: `foreman test-run --targeted --import <preload> <file>`. Collect a detached run with `action: "wait"` and its `id`. See [development.md](docs/development.md#tests).
- When a change cannot be checked directly (UI, terminal output, sidebar, dialogs), the foreman verifies it live in a fresh Pi window it drives remotely (a Herdr pane or an herdr-app terminal). If the harness lacks support for that, build the support; do not work around it.
- A bug found in the PR tracker or another harness tool gets its own fix session at once (`foreman session open`), not a workaround inside the current task.

## Working notes

Notes and ledgers live in `.workflow/` (gitignored).

## Docs by area

Repo layout and test commands: `docs/development.md`. Read the page for the area you touch, on demand:

- `docs/features.md`: generated feature inventory (fresh-install state, keys, enable snippets, commands), overlay quick start, invariants; regenerate with `python scripts/foreman_docs.py features`.
- `docs/install.md`: package install, `foreman setup`, what setup writes, developing and the double-load rule, update/remove, config layers, updating Pi, Claude bridge login.
- `docs/roles.md`: roles, display-name presets, model ladder, rank policy, presets.
- `docs/presets.md`: `foreman config apply-preset`, the rank-tier `inexpensive` preset, `--dry-run`, overlay on top.
- `docs/ladder.md`: ladder rungs, live rung, context and failure climbs, `rung_top`, reviewer climb, traces.
- `docs/review.md`: review occasions, different-model rule, plan review, per-occasion overrides, review panel, findings store, `foreman findings`, `retro models`.
- `docs/ceremony.md`: tiers, finish gates, plan and checkpoint, budgets, key table.
- `docs/gates.md`: every refusal of the adapter, one row each with kind (owner decision, independent review, safety and permissions, steering), what it refuses and who else reads its state.
- `docs/safety.md`: shell-write and repository guards, PR gate, the tool gate, known limits, what an install runs on your machine (rules and classifier in `docs/permissions.md`).
- `docs/permissions.md`: effect classes of child bash asks, chain composition, deterministic allow labels, traces.
- `docs/close.md`: session manifest, CLOSE report, cleanup preconditions, take/drop, `foreman worktree sweep`.
- `docs/sessions.md`: `/sync`, `/retro`, `/foreman close`, footer, `bin/foreman`, intercom, Herdr.
- `docs/cache.md`: idle prompt-cache policy per provider, keep-alive, warm compaction, cost and privacy, trace events.
- `docs/retro.md`: reporting at the source (`foreman_report`, the report store, states, expiry, `foreman reports`, the start note, migrating the old backlog), what retro reads and prints.
- `docs/recording.md`: the parity recorder and shadow worker (temporary): switch, what a record holds, masking, caps, the cover run, the shadow run, gate rows and export.
- `docs/herdr.md`: the herdr-app doc: Agents view, symbols, status strip, watch window, open PRs, page buttons.
- `docs/share.md`: plan sharing with colleagues: start and end, link, PIN, certificate install per OS, limits, threat statement, `foreman_share`, joining as a colleague's agent (`/foreman share join`, `foreman_share_remote`, certificate pinning, the public API), `pages.share.*` keys.
- `docs/pages.md`: the per-machine page server (served plan, note and brief pages), URL shape and secrets, `pages.server.*` keys, network address and its threat statement, WSL, remote sessions, fallback, `foreman pages`.
- `docs/bench.md`: `foreman bench`, columns, price tiers.
- `docs/tools.md`: optional git tool pack (`tools.git`), PR tools (`tools.pr`, `tools.prHost`), read tools, caps, guards, child inheritance, trace.
- `docs/resources.md`: host pressure gate, `resources.*` keys, levels, launch behaviour at high and critical, surfaces, trace events, probes.
- `docs/overlays.md`: private and organisation overlays, one-way flow, extension points.
- `docs/development.md`: layout, tests, replay rig, CI, Windows notes, keeping docs current.
- `docs/orchestration-design.md`: when subagents earn their place and when to fold them into one loop; read it before orchestration, role or delegation design.
- `skills/skill-authoring` and `skills/prompting-guides` (for sessions that do not load the skill catalog): read the first `SKILL.md` before writing, restructuring or debugging any skill; read the second before writing or reviewing a system prompt, role file (`agents/*.md`), instruction, skill body or launch brief for a given model; read `skills/prompting-guides/references/claude-agent-design.md` before changing AGENTS.md, `instructions/*`, role files, hooks or gates, or deciding whether a task needs agents at all.
