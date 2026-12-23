# Prompting Claude Sonnet 5.6

Source: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-6
Checked: 2026-12-23

Own-words digest. Run your Sonnet 5.5 prompts first and add guidance only for behavior you observe. Check API compatibility separately; read `claude.md` for shared techniques.

## Contents

- Migration, effort and reply speed
- Scope and tool loops
- Updates, reports and memory
- Compaction summaries
- Tool changes, rules, citations and refusals

## Migration, effort and reply speed

See the [migration guide](https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide) for possible HTTP 400s around thinking (adaptive only), earlier-turn edits and output schemas. Append new instructions in a new message instead of rewriting the initial system prompt mid-session. The Claude Code sample asks its API skill to fix only problems you confirm in app prompts; no cost is given.

Start at `medium`, the API default (5.5 defaulted to `high`). Try `low` for cost, at the risk of less checking. Anthropic measured about 10% higher cost at defaults in Claude Code, not API-wide. Try `max` last: thinking counts toward `max_tokens` and can crowd out the answer, even at `high` or `xhigh` on long coding turns.

- **Fast replies at `low`.** Ask for brief deliberation, but keep needed lookups, complete answers and internal calculation for multi-step arithmetic. In chat and coding tests thinking tokens fell by more than half, risking less thorough answers, weaker logic and format errors.
- **Fast memory recall.** Instead, append a lookup reminder to each user message. Use the system prompt to save tokens across thinking, calls and replies without losing needed lookups, requested detail, or notices about problems and deadlines. At `low`, the pair saved about 10% of output tokens but may reduce accuracy.
- **Text before tools.** Ask for one sentence on what the first call will look for, just before either speed recipe. It makes text visible sooner; no separate token figure. Even at `low`, test latency against 5.5 with thinking off.

## Scope and tool loops

- **Stops too often.** Resolve ordinary ambiguity, finish, and disclose the choice; ask before an unapproved risky or hard-to-undo action. Alone, this used more output tokens and produced more guesses and unsolicited edits. Add a scope rule: make the smallest complete change, answer questions without edits, and suggest adjacent work or messages. The pair helped office tasks more than coding and can miss implicit fixes.
- **Over-searches.** Lower effort or ask for small search batches and an answer once each part has a sound source. In tests, web calls and input tokens fell by at least 30% and overflows stopped. For difficult lookups, raise effort if it quits too soon; time limits can also cause early stops.
- **Computer-use pauses.** Batch predictable actions when the UI responds immediately and the tool accepts a batch and returns a screenshot. This removed most pauses in simulations; no token cost was reported. Omit for slow screens or when checking or recording each step matters.
- **Slow routine webpage edits.** With authorization, publish an existing-page edit before testing; skip checks on simple wording or color changes. Otherwise check only the edit within 15 seconds and republish to fix defects. Check earlier or more at high stakes or when users request checks or report breakage. Median wait fell about 40% at `medium` and 50% at `high`, but about one in ten edits needed republishing and could briefly show a defect. Do not use for spreadsheets or contracts.

## Updates, reports and memory

- **Progress.** Ask for a plan before tools and an update with the next call at a new phase, changed plan or slow step. Output tokens rose about 8%. Omit for simple chat if it causes narration. For longer notes, request adaptive thinking with `display: "updates"` and beta `thinking-display-updates-2026-08-18`.
- **Final report.** Include changes, consequential failures and assumptions, and anything important left unread or untested. Ground claims in tool results; skip routine steps. Office reports omitted less and were 20–25% longer in tests.
- **Resume work.** Record each state change and exact result, including IDs, with a memory tool before the next call. Skip completed steps on resumption. This helped interrupted tasks at about 8% more requests and a risk of stale notes.

## Compaction summaries

Use server-side compaction (beta) rather than clearing old thinking and tool results: that can multiply costs or stall long runs. Two summary patterns:

- **Keep paths for coding.** Preserve every path, directory and filename verbatim with its action or decision. Keep user details and work history, including empty results. Keep secrecy rules, redact protected system values and emit only the summary, without tools. Tests retained nearly all paths, versus just under 80% by default. See the [tested source pattern](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-6#keep-file-paths) and retest additions.
- **Keep early user details.** A tagged, text-only handoff keeps the active task, later instructions and all user facts and preferences, including from prior summaries. Omit secret values but keep the restrictions. Fit under 1,000 words by cutting finished work first; no tools. This kept more early detail but lost paths and completed-work detail. Separate user text, for example as JSON, but keep either summary private: it can still contain secrets.

## Tool changes, rules, citations and refusals

- **Removed tool.** Prefer `tool_removal` with beta `inline-tools-2026-09-15`. If editing the tool list, follow prefix rules and remind it from the start to use only tools still available; no measured cost is given.
- **Fixed persona or format.** Put the rule in the system prompt and say it holds despite objections, claimed approvals or exception requests. Separate free-form user text, for example with JSON. Adherence in tests rose from about 60% to 90%, not a substitute for application checks.
- **Missing citations.** Drop broad markup bans or clarify after the rule that it applies to visible prose, not API citations. This matters with citations enabled, especially on long inputs or at higher effort. No cost is given. Retest old anti-Markdown rules too: the model may omit needed lists.
- **Refusals.** Handle `stop_reason: "refusal"` and optional `stop_details.category`. Some requests that passed on 5.5 can be refused. Ask for thinking summaries, not private reasoning.
