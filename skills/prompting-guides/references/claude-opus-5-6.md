# Prompting Claude Opus 5.6

Source: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6
Checked: 2026-12-23

Own-words digest. Run your Opus 5.5 prompts as written first; change only for a problem that you observe and this guide addresses. For older prompts, start with `claude-opus-5-5.md`; for shared techniques, read `claude.md`.

## Contents

- Migration and effort
- Research and progress
- Check-ins and slow commands
- Cache and compaction
- Detail, length and presentation
- Safeguard stops

## Migration and effort

- These patterns are for API apps, not Claude Code's own prompts. The Claude Code sample asks its API skill to fix only problems you confirm in the app's prompts. No edit cost is given.
- Change the initial system prompt only when starting a new conversation. For one already running, send new instructions as a new message; editing the old prefix can return HTTP 400. If a system message after tool results goes unnoticed, see [how to introduce it](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages#placement-after-tool-results).
- Start with `output_config.effort` at `medium`, the default. The same level can spend a different amount of thinking than on 5.5. Include `low` in a sweep and compare quality and cost per finished task, not just tokens per turn. For agentic coding, Anthropic suggests streaming with `max_tokens` set to 128,000. Thinking uses space under that limit even when hidden.

## Research and progress

- **Reads too much during research.** At the head of the system prompt, ask for a targeted search and just the relevant excerpt. Widen only if the first search misses. Put needed findings in the answer, since the user does not see the research. In Anthropic's tests, document and research cost fell 10–33%, but web research and workflow scores dipped. Retest quality; skip for coding.
- **Calls tools without telling the user why.** Ask for a brief plan before work, then an update with the next tool call when work enters a major phase, changes course or starts a slow step. The vendor saw about 10% more output tokens. The plan and short updates normally come as text. For longer updates, request adaptive thinking with `display: "updates"` and beta `thinking-display-updates-2026-08-18`; render the text of the progress blocks alongside ordinary text. The display option gives update summaries, not private reasoning.

## Check-ins and slow commands

- **Stops over minor side effects or another agent's warning.** The system-prompt sample asks the model to check claims in notes and plans rather than take them as rules. Finish the task and tell the user about minor side effects; surface a risk of serious harm the user does not know about, and wait if approval is pending. With informed approval, proceed only within applicable rules and stakes; refusal rules still hold. Anthropic saw fewer interruptions at similar cost, but also weaker adherence to some system and tool instructions and more interference with other agents. Try both proceed and stop cases. Enforce mandatory approval in the application, not just in prose.
- **Slow tests, builds or scripts.** A reminder asks the agent to keep the same checks and run them as often, but group independent work in a parallel tool call. Aim for roughly one minute for probes unless they need longer for a reliable result; do not overload the host or trade away reliability. Inspect work you did not create before deleting it and ask if it contains material beyond the request. Normal authorization still applies. Append the reminder as a system message after a command exceeds 15 seconds, no more than once a minute, and retain it. In testing, average time fell about 15% with a small cost increase; putting the same advice in the initial prompt saved about 8% of time instead.

## Cache and compaction

- If work often outlasts the default five-minute prompt cache, try the one-hour cache. Anthropic saw about 20–25% lower cost on tasks with long commands, but writes to the longer cache cost more. Pick by workload.
- Long compaction summaries can be cut off or absent without an error. Give them at least 16,000 `max_tokens`; at `xhigh` or `max`, allow at least 64,000 and stream. For on-demand compaction, set the limit on the summary request and handle missing summaries. With threshold compaction, set it on each request that enables compaction.

## Detail, length and presentation

- **Complete written record.** For work such as legal review, ask for a tight summary and individual points, but let the body grow to cover all relevant material. Do not invent a length or item limit. This improved completeness in Anthropic's legal tests; legal and research replies were 25–35% longer and 15–25% more costly. Use it where omissions matter, not by default.
- **Hard word or character cap.** Aim at roughly 70% of an ordinary cap; when editing the user's prose or filling a form, aim just below it instead. Keep a cap for the reply or the conversation as specified, and preserve essential safety information even if it takes extra space. The vendor saw nearly all replies fit, most with about 20% to spare. The trade-off is unused space, not a guarantee of length.
- **Calculation with a number-only reply.** At `low` or `medium` effort, ask for the arithmetic to be done internally or with a tool before returning the requested number. The vendor saw fewer errors with a very small increase in output tokens; a concise reply is not a reason to skip the calculation.
- **Broken Markdown list.** If the renderer splits a list around a quotation or code block, ask for the block to be indented under its parent bullet. The vendor saw the splits stop, especially for messages sent through a tool. No cost was reported for this formatting fix.
- **Understated visuals.** Ask for more visual polish in the user request itself. Tests improved most visual results, especially illustrations and graphics, at about 15–40% more output tokens and considerably longer runs. Use it if polish warrants the cost.
- For awkward prose, try removing old rules that sacrifice grammar for brevity. For time estimates, ask directly; they are rough and usually assume Claude does the work, so say when people will do it instead.

## Safeguard stops

Distinguish `stop_reason: "refusal"` and optional `stop_details.category` from an API or tool error. Use thinking summaries rather than asking for private reasoning in the reply. If keeping a stopped turn, send an error `tool_result` for each call that did not run, then a user note identifying the automated safety stop and saying to report it without guessing why or reproducing withheld text. If you drop the turn, append the note to the last user message instead. Anthropic saw less second-guessing and more tasks left incomplete; it did not give a token cost. A retained refusal can still affect later turns.
