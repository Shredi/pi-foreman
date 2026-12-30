import { sha256 } from "./checkpoint.ts";
import type { Json } from "./config.ts";
import type { ModelPick } from "./modellist.ts";
import { subagentAgents } from "./payload.ts";
import { shortHash } from "./scriptapproval.ts";
import type { EntryPlan } from "./sizing.ts";
import { cleanLine } from "./strof.ts";

/** Join launch traces without writing provider tool call ids that the trace would mask. */
export const traceCallId = (id: string): string => shortHash(sha256(Buffer.from(id, "utf8")));

export function launchDeny(input: Json): { role: string; command: string } {
  const roles = subagentAgents(input).join("+");
  return { role: roles, command: `subagent ${roles}`.trim() };
}

export const modelPlacement = (role: string, model: string): string => `${cleanLine(role, 64)} on ${cleanLine(model, 160)}`;

export function modelReceipt(plan: EntryPlan, pick: ModelPick | undefined, model: string): string {
  const placement = modelPlacement(plan.role, model);
  if (!pick) return placement;
  const cause = pick.floor === "risk" ? `risk ${plan.probe.join(", ")}` : pick.floor;
  const strength = pick.strong ? "strong" : "default";
  return `${placement} (${strength}${cause ? `: ${cause}` : ""}; picked by ${pick.picked})`;
}
