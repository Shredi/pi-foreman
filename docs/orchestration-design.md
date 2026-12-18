# Orchestration design

> Digest, in our own words, of Anthropic's article on folding subagents into a single agent loop.
> Read it before you design roles, delegation or fan-out in the harness.
> The digest stays advisory and rules nothing for pi-foreman; the section "Gate principle" is pi-foreman's own rule. The last section lists the open questions the article raises.

Source: https://claude.com/de/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop
Checked: 2026-11-01

The article reports on enterprise agents built by Anthropic's applied AI team. A recurring finding: a single agent that loads skills on demand often beat both the giant-prompt design and the subagent design on quality, and often cost less and ran faster. The article ships a migration kit (`github.com/anthropics/single-agent-loop-kit`) for working through this step by step.

## What the pattern looks like

Teams tend to grow the same stack: an intent classifier, a fixed reasoning pipeline, buckets per user segment, a branch per recommendation type, and an orchestrator over all of it. The article's observation is that much of this structure compensated for weaknesses the model no longer has. One clear system prompt, a handful of thin data tools and firm output guardrails covered most of the use case.

Large organisations add their own failure modes:

- **Lossy handoffs.** Whatever one agent passes to the next is a summary; detail drops out.
- **Sprawl.** Many overlapping subagents with no owner and no shared standard.
- **The patchwork prompt.** Every team adds a sentence; the rules conflict and the voice drifts.
- **Local evals.** Each team optimises its own slice; nobody owns the whole.
- **Latency.** One customer saw about half the runtime after moving to a single loop.
- **Org-chart architecture.** One subagent per team or problem type mirrors the company, not the task.

## When subagents still earn their place

Keep or add a subagent when at least one holds:

1. A single loop measurably degrades from context bloat.
2. Several pieces of work can run in parallel, each in a fresh context that is thrown away afterwards.
3. One agent cannot choose between its tools, or its prompt holds rules that conflict.

The article also names verification and permission separation as strengths of subagents.

## Divide by context, not by problem type

Should you go multi-agent, pick the plainest pattern that could do the job (generator plus verifier, orchestrator plus workers). Cut the work along context lines: a subagent should depend on little outside its own task and return a short result. Fits include separate research threads, components behind clean interfaces and black-box verification. Cutting by problem type instead makes every handoff carry the full situation, like a game of telephone where fidelity decays with each hop.

When a subagent stays, let the main agent call it as a tool so the main agent keeps the conversation. Hand the conversation over only when the subagent must speak to the user directly. Agree a response schema, check the subagent's conclusion against real data, and trim what goes into any final synthesis step.

## The single-loop design

- One model, one context window, an open tool loop. Limits (turn and cost budgets, write gates) live in the harness.
- On every turn the model produces several tool calls at once. The harness executes them concurrently and feeds the unprocessed results back to that same model, which picks the next step.
- Termination comes from the model giving an answer or from a budget running out; a goal or verifier check can optionally run afterwards.
- On turn one the model puts its plan into the context and amends it as results come in. Since the author of the plan also carries it out, it may alter course within a turn.
- Context handling shifts to the agent. A code step that rewrites plans from a catalogue of rules becomes unnecessary. Skills take over ordering and domain procedure. Tools take over hard limits (validation, approval gates) and whatever surfaces mid-conversation (memory lookup). Code may still preload cheap, nearly always relevant items such as entity resolution, and tools handle mechanical work like building payloads or parsing streams.

Why it works: shared context lets the agent connect earlier results, so output is richer than summaries handed back by a subagent. Skills and tool search disclose context progressively, so one agent can cover many tasks without one huge prompt; the article cites a system prompt cut by more than 80 percent for newer Claude models in Claude Code. And each model generation can take over more decisions that the harness used to make. A simple loop moves to the next model easily; rigid multi-agent structure often held a new model back.

The price is discipline: a managed system prompt, skill and tool descriptions that fire at the right moment, deliberate context, memory and note-taking.

## Eval-first folding

1. Build a small end-to-end eval before the first merge. Ten golden examples are a start. Grade the final message against a rubric.
2. While an orchestrator exists, track routing accuracy. After folding, check that the agent loaded the right skill or called the right tool.
3. Keep one shared end-to-end set owned centrally, plus a small set shipped with each skill.
4. Record timestamps on key events so runs can be replayed as targeted evals.
5. Fold one subagent at a time (prompt becomes a skill, API call becomes a tool), beginning with the busiest ones, and with specialists that feed each other, share data or tend to be invoked together. Compare runs with and without the subagent. Inspect which individual tasks changed outcome rather than only the aggregate; repeat each task. The article's example: folding cut latency yet broke a flow that used to pass, because the main agent replied from a single tool and never consulted the specialist.
6. Add an eval task for each agent chain that runs together in production, and for each rule the agent must never violate.

Principle: measure, change a single thing, retain what survives. A subagent stays only when the folded variant scores worse. Repeat as models improve.

## Skills, tools and knowledge bases

- **Tools** suit taking actions, reading live data and returning results of a fixed shape. Organise them around user intent, not one per API, because choosing among more than roughly 30 to 50 definitions gets worse. Combine tool search with deferred loading. Enforce hard preconditions inside the tool itself: when Y depends on X's output, the Y tool verifies this and replies with an instruction the model can follow. Per-user permission checks follow the same shape and end in a plain-language refusal.
- **Skills** suit the way a team works: the steps, rules and judgment calls that used to live in a specialist subagent's prompt. Whoever owns the work owns the skill and ships evals with it. Models can help author, test and prune skills.
- **Knowledge bases** suit reference material needed only occasionally. Put them behind a lookup tool or into reference files within a skill, and avoid code that fetches the material and pastes it into prompts.

In this model teams hold skills and tools instead of whole agents. A single small central team is responsible for the system prompt and overall quality, and it approves each new skill, tool and eval.

## When agents at all

Guidance from Anthropic's agents PDF, digested with the rest of the agent-design rules in [`skills/prompting-guides/references/claude-agent-design.md`](../skills/prompting-guides/references/claude-agent-design.md). It rules nothing: the tier ceremony is this harness's own choice.

- A multi-agent system uses roughly 10 to 15 times the tokens of a single agent, so count the cost at expected volume before adding agents.
- Before adding agents, try specialist skills on one agent; they may reach the accuracy needed at far lower cost and complexity.

## Gate principle

pi-foreman's own rule for every check that refuses a call, a launch, a finish or a turn end. The inventory of gates is [`gates.md`](gates.md).

A gate that refuses runs every time, whatever the model judged, so it is kept for what must hold without exception. A gate is *protective* and stays hard when it guards one of:

1. **An owner decision**: something the owner approves or set: plan approval at heavy, release of a blocked tier lowering in the owner's dialog, the permission, owner-script and session-open dialogs, a `/ceremony` tier, configured policy (budget, edit mode, rank policy, model allowlist, host pressure, one reviewer per revision), and numeric limits the owner configured or the foreman set for a child at launch (read allowance, active-time limit).
2. **The independent review**: its verdict counts and cannot be dodged. Where the configured checks ask for it, a PASS before a PR and before a complete finish (the finish after two refusals of the same state ends as "ceremony incomplete", `reviewGate: verdict` counts any verdict, `reviewBeforePr: false` turns the foreman's PR check off), a FAIL stays a FAIL until a later PASS, no self-exemption (no lowering the tier after a FAIL, while a review runs or while a review loop stands unless the owner releases it in a dialog; no `mark V` without a PASS; no unreviewed attachment on a PR).
3. **Safety and permissions**: the dangerous list, protected targets, a child's tool and MCP scope, the integrity of what the permission gate checked, guard integrity, the session's own parent and close rules, git config drift.

A call that cannot run as given (a malformed launch field, a record folder that cannot be made, a missing file it needs) is not a gate: it is refused with the fix, like a type error, and this principle does not apply to it. A well-formed call refused to protect one of the three kinds (for example a narrower `diffBase` on a `[pre-pr]` review, or an animated image the reviewer cannot inspect) is a gate of that kind, not an input error.

Every other check is *steering*: it exists because a model might circle, waste or act in a poor order. Steering is a **hint**: a line in a message for that one prompt (a tool result or a hidden message), never a refusal and never system text (prompt-cache rule, [`cache.md`](cache.md#stable-prefix)). The foreman decides. A hint that matters to the owner is also shown in the pane. Two named exceptions exist: the open-ledger hold and the high-stakes reminder hold may each hold the end of a turn once (one extra turn, `continue: true`) and must then let it end; neither holds twice for the same state. A new end-of-turn hold needs its own owner decision.

### Loosening a gate

A round that adds, loosens or removes a gate:

- (a) names the gate's kind from `gates.md`;
- (b) lists every other reader of the state the gate computes (a protective reader keeps its input);
- (c) keeps the computation and changes only the admission, unless the plan argues otherwise;
- (d) names, before any code, the tests of the protective properties that must not change, including reload, resume, fork and child-session paths, and every existing test that asserts the old refusal;
- (e) lists each loosening as an owner decision with a recommendation.

"No worse than main" applies to protective properties; a steering gate loosened as the approved plan says is not a regression.

## Questions for pi-foreman

Open questions only; none is decided here.

- Roles: which of the roles exist because of context or tool conflicts, and which because a classifier-like split felt natural? What would an eval for folding one into a skill look like?
- Fan-out: does each fan-out give a piece of work with a compact result, or does it split by problem type and force handoffs?
- Explorer versus own reads: when does a fresh-context explorer beat the main agent reading the files itself, and is that measured?
- Skills for procedure: which role prompts hold procedure that a skill could load on demand, so the prompt shrinks?
- Verifier subagents: where is an independent verifier worth its latency, and where could a check run as a tool or a rubric?
- Ownership: who owns end-to-end quality and the foreman system prompt, and which evals exist for it?
- Handoffs: where does the foreman pass summaries between children, and what detail gets lost?
