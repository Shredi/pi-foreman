# Prompting Google Gemini 4

Source: https://aistudio.google.com/docs/prompting-strategies
Checked: 2026-12-23

Own-words digest. Set thinking depth in the request, use the prompt to define the task and output, and test any advice carried over from Gemini 3.

## Contents

- Sources and scope
- Thinking and sampling
- Prompt layout and verbosity
- Agent, tool and output guidance

## Sources and scope

No separate Gemini 4 prompt-writing guide was found on the Google pages checked. This page combines the general [Prompt design strategies](https://aistudio.google.com/docs/prompting-strategies) page with the Gemini 4 runtime advice for Carbon, Neon and Hydrogen. The AI Studio page's Gemini 3 advice is marked below; it is not evidence of Gemini 4 defaults.

- Google Cloud: [Gemini 4 quickstart](https://docs.cloud.google.com/gemini/platform/models/start/get-started-with-gemini-4) and developer guides for [Carbon](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-4-carbon), [Neon](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-4-neon) and [Hydrogen](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-4-hydrogen).
- AI Studio: [latest models](https://aistudio.google.com/docs/latest-model) and [catalog](https://aistudio.google.com/docs/models). For [Live](https://aistudio.google.com/docs/live-api) and [media generation](https://aistudio.google.com/docs/latest-model#latest-by-modality), follow Google's separate pointers.

## Thinking and sampling

| Setting | Gemini 4 guidance |
| --- | --- |
| `temperature`, `top_p`, `top_k` | Omit them. AI Studio says in-range custom values are silently ignored, out-of-range values return HTTP 400, and the Interactions API rejects `top_k`. Adjust the prompt or thinking level instead. |
| `thinking_level` on Carbon | Supports `low`, `medium` (default), `high`. |
| `thinking_level` on Neon and Hydrogen | Supports `low`, `medium`, `high` (default), `xhigh`. Try `xhigh` only for hard work with a measured gain. |
| `thinking_budget` and `minimal` | Remove them when moving to these three models: they can return HTTP 400. Use lowercase level values on Interactions and uppercase on GenerateContent. |

Output tokens include thinking, function calls and the final reply. Leave room for all three and for the shared input/output context cap. If the answer is truncated, try a lower thinking level where quality allows, or give the response more headroom rather than tightening the output cap. Compare token use, latency and answer quality together.

Google's [reasoning note for Gemini 3 **and** 4](https://aistudio.google.com/docs/prompting-strategies#enhancing-reasoning-and-planning) says that these models think internally. Ask for the answer and useful supporting evidence, not a transcript of the model's reasoning. Google suggests testing a brief request for more deliberation on hard tasks; expect more thinking tokens and set the runtime level first.

## Prompt layout and verbosity

- **Gemini 3 core principles:** Put role, critical limits and response format in the system instruction or at the very start of the user prompt. Present long material before the specific task or question, with a short transition pointing back to the material. Distinguish input, examples and instructions with one consistent structure, such as headings or tags.
- **Gemini 3 core principles:** Google describes the default answer as direct and concise. Ask for the depth or conversational tone you want; test it on Gemini 4 rather than assuming the same default.
- **General advice:** State the goal, define unfamiliar terms, and show a small number of consistent examples if format or scope is unclear. Too many can teach incidental details of an example instead of the task.
- **Gemini 3 Flash grounding example:** For a strict supplied-sources task, Google shows limiting the answer to stated evidence and reporting when the material lacks the answer. Treat this as a pattern to test for that requirement, not a rule for every Gemini 4 prompt.

## Agent, tool and output guidance

- **General agent design:** For a complex workflow, specify prerequisites and what justifies a change of plan. Separate low-risk reading from writes that need authorization. Tell the agent when to act on an assumption, when to ask, and when to stop retrying. Decide how much progress to show and which facts or figures the final report must cover exactly. More exhaustive research and more retries cost time and tokens; Google's template is optional, not part of a default prompt.
- **Tools on Gemini 4:** Declare native function tools instead of using prose to ask for a tool call as raw JSON. Keep the tool results and thought signatures in the API-prescribed order, including across turns; see the model guides for the differences between Interactions and GenerateContent.
- **Output on Gemini 4:** For data a program consumes, use `response_format` on Interactions, or JSON MIME type plus `response_schema` on GenerateContent. Use prose to specify what the fields mean and how to represent missing evidence; validate the result in the application.
