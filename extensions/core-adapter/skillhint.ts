// A launch whose task names a skill the child cannot load gets a hint before work starts (D274). Only a hint: it never refuses a launch.
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Skill names shorter than this are common words (`plan`, `test`): never matched in a task. */
export const MIN_SKILL_NAME = 6;

/** The skill names a launch entry passes in its `skill` key (a string, comma separated, or a list). */
export function launchSkillKeys(entry: unknown): string[] {
  const v = isObj(entry) ? entry.skill : undefined;
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  return list.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
}

/**
 * The skills of `available` that the task names as a whole token (a name inside another word does not count) and that the child cannot load:
 * not in its role's catalog and not in the launch `skill` key.
 */
export function unloadableSkillsNamed(task: string, available: readonly string[], catalog: readonly string[], launchKey: readonly string[]): string[] {
  const have = new Set([...catalog, ...launchKey].map((n) => n.toLowerCase()));
  const found = new Set<string>();
  for (const name of available) {
    if (name.length < MIN_SKILL_NAME || have.has(name.toLowerCase()) || found.has(name)) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "i").test(task)) found.add(name);
  }
  return [...found];
}

/** The hint for skills the task names: the suggested `skill` list is the role's catalog names, the skills already in the launch's `skill` key and the named ones (deduplicated case-insensitively, order kept), since a `skill` key replaces the role's skills for that launch. */
export const skillHintLine = (role: string, names: string[], catalog: string[], launchKey: string[]): string => {
  const seen = new Set<string>();
  const list = [...catalog, ...launchKey, ...names].filter((n) => !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
  return `pi-foreman: the task names skill ${names.join(", ")} but the ${role} child cannot load it (roles.${role}.skills does not list it and the launch has no skill key for it); pass skill: [${list.map((n) => JSON.stringify(n)).join(", ")}] as a top-level key of the subagent call, beside agent and task, never inside options. skill replaces the role's skills for that launch${catalog.length > 0 ? ", so the list keeps the role's own skills" : ""}. The launch goes on.`;
};
