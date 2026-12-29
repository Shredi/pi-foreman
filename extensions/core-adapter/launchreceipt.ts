import { sha256 } from "./checkpoint.ts";
import type { Json } from "./config.ts";
import type { ModelPick } from "./modellist.ts";
import { subagentAgents } from "./payload.ts";
import { shortHash } from "./scriptapproval.ts";
import type { EntryPlan } from "./sizing.ts";

/** Join launch traces without writing provider tool call ids that the trace would mask. */
export const traceCallId = (id: string): string => shortHash(sha256(Buffer.from(id, "utf8")));

export function launchDeny(input: Json): { role: string; command: string } {
  const roles = subagentAgents(input).join("+");
  return { role: roles, command: `subagent ${roles}`.trim() };
}

export function modelReceipt(plan: EntryPlan, pick: ModelPick | undefined, model: string): string {
  if (!pick) return `${plan.role} on ${model}`;
  const cause = pick.floor === "risk" ? `risk ${plan.probe.join(", ")}` : pick.floor;
  const strength = pick.strong ? "strong" : "default";
  return `${plan.role} on ${model} (${strength}${cause ? `: ${cause}` : ""}; picked by ${pick.picked})`;
}
