// Role allowlist (design §9): the foreman launches only configured pi-foreman child roles.
// pi-subagents ships builtin agents (worker, scout, ...) that carry none of the role
// definitions; a launch naming one is refused (fail closed). The allowed ids are the keys of
// the merged config `roles` minus `foreman`, so overlay-added roles are allowed too.
import { isManagementCall } from "./actions.ts";
import { listOf } from "./modellist.ts";
import { subagentAgents } from "./payload.ts";
import { cleanLine } from "./strof.ts";

type Json = Record<string, unknown>;

/** The role whose mapped model is the model of sessions opened by `foreman session open`; never launched as a child. */
export const SESSION_FOREMAN = "session-foreman";

/** Child role ids from the merged config `roles` object (everything but `foreman` and `session-foreman`). */
export function childRoleIds(roles: unknown): string[] {
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) return [];
  return Object.keys(roles).filter((id) => id !== "foreman" && id !== SESSION_FOREMAN);
}

/**
 * Block reason for a `subagent` call that names an agent outside `allowed`, or undefined.
 * Allowlisted non-launching actions pass (actions.ts; every other action is checked there). Checks the top-level `agent` and every agent in
 * `tasks[]`, `chain[]` and `chain[].parallel[]`.
 */
export function roleLaunchBlock(input: Json, allowed: readonly string[]): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  if (isManagementCall(input)) return undefined;
  const refused = subagentAgents(input).find((a) => !allowed.includes(a));
  if (refused === undefined) return undefined;
  if (refused === SESSION_FOREMAN) return "pi-foreman: session-foreman is the model of sessions opened by `foreman session open`, not a launchable role";
  const list = allowed.length ? allowed.join(", ") : "(none configured)";
  return `pi-foreman: agent '${refused}' is not a pi-foreman role; launch one of: ${list}`;
}

/** What the model check needs from the merged config (see config.ts MergedConfig). */
export interface RoleResolution {
  /** Provider the `roles` map was resolved for; undefined when no provider is active. */
  provider: string | undefined;
  roles: Record<string, Json>;
  source: "cli" | "defaults";
}

/**
 * Block reason for a `subagent` call that names a role without a resolved model for the active
 * provider, or undefined (design §3: never a silent default). Allowlisted non-launching actions pass. A role
 * passes when the resolved role has a usable list (or reviewer preference). The resolver also
 * handles provider fallback. Fails closed when the config CLI did not run.
 */
export function roleModelBlock(input: Json, res: RoleResolution): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  if (isManagementCall(input)) return undefined;
  const agents = subagentAgents(input);
  if (agents.length === 0) return undefined;
  if (res.source !== "cli") {
    return "pi-foreman: the config could not be loaded, so no child role has a resolved model; the launch is blocked. Fix Python and foreman.json (see /foreman doctor) and restart the session.";
  }
  if (!res.provider) return unmappedRole(agents[0], undefined);
  const missing = agents.find((a) => {
    if (a !== "reviewer") return listOf(res.roles[a]).length === 0;
    const model = res.roles[a]?.model;
    const entries = Array.isArray(model) ? model : [model];
    return entries.length === 0 || !entries.every((entry) => typeof entry === "string" && entry.trim());
  });
  return missing === undefined ? undefined : unmappedRole(missing, res.provider);
}

export function unmappedRole(id: string, activeProvider: string | undefined): string {
  const role = cleanLine(id, 64);
  if (!activeProvider) return `pi-foreman: no provider is active, so role '${role}' has no resolved model; the launch is blocked. Select a model and retry.`;
  const provider = cleanLine(activeProvider, 64);
  return `pi-foreman: role '${role}' has no model for provider '${provider}' and no fallback; add providers.${provider}.roles.${role}.model to foreman.json (or a providers.${provider}.fallback) and ${id === "reviewer" ? "launch again" : "restart the session"}.`;
}
