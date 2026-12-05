// The claim check a `[plan-review]` launch needs (claimcheck.ts), for the rigs that launch a plan review by hand: an explorer launched with
// `occasion: "claim-check"` on every plan the task names, started and ended completed through the adapter's own hooks.
type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

/** The plan files a task names (the harness extracts them the same way, findings.ts planReviewFiles). */
export const plansNamed = (task: string): string[] => [...new Set([...task.matchAll(/[^\s`'"()<>[\]]*plan-[\w.-]+\.(?:md|html)/g)].map((m) => m[0]))];

/** Runs the claim check for `task`'s plans (`extra`: more launch fields, e.g. `cwd`); the block reason when the harness refuses the launch, else undefined once the run ended completed. */
export async function runClaimCheck(handlers: Map<string, Handler>, channels: Map<string, (d: unknown) => unknown>, ctx: unknown, id: string, task: string, extra: Record<string, unknown> = {}): Promise<string | undefined> {
  const input: Record<string, unknown> = { agent: "explorer", occasion: "claim-check", task: `Check the code claims of ${plansNamed(task).join(" ")}.`, ...extra };
  await handlers.get("message_end")!({ message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } }, ctx);
  const blocked = (await handlers.get("tool_call")!({ toolName: "subagent", toolCallId: id, input }, ctx)) as { reason?: string } | undefined;
  if (blocked) return blocked.reason ?? "blocked";
  await handlers.get("tool_result")!({ toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false }, ctx);
  await channels.get("subagent:async-complete")!({ runId: `run-${id}`, agent: "explorer", success: true, status: "completed", results: [{ agent: "explorer", status: "completed", success: true, output: "no wrong claims" }] });
  return undefined;
}
