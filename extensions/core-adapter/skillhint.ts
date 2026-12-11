// A launch whose task names a skill the child cannot load gets a hint before work starts (D274). Only a hint: it never refuses a launch.
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Skill names shorter than this are common words (`plan`, `test`): never matched in a task. */
export const MIN_SKILL_NAME = 6;

/**
 * The launch `skill` value that applies to one launch entry (D360). A call's top-level key wins, then its `options.skill`; a single launch is
 * its own call. A group's top-level key and `options.skill` reach every entry (pi-subagents applies them to each child); an entry's own key is
 * the fallback. `false` and an absent key are returned as they are: the callers read only a string or a list.
 */
export function launchSkillValue(entry: unknown, call: unknown): unknown {
  const fromCall = isObj(call) ? (call.skill !== undefined ? call.skill : isObj(call.options) ? call.options.skill : undefined) : undefined;
  if (fromCall !== undefined) return fromCall;
  return isObj(entry) ? entry.skill : undefined;
}

/** The skill names a launch entry passes in its `skill` key (a string, comma separated, or a list). */
export function launchSkillKeys(entry: unknown): string[] {
  const v = isObj(entry) ? entry.skill : undefined;
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  return list.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
}

/**
 * The skills of `available` that the task names on purpose and that the child cannot load: not in its role's catalog and not in the
 * launch `skill` key. An explicit form only: `skill <name>`, `<name> skill`, `skills/<name>`, or the word `skill` within two words of
 * the name (quotes and backticks allowed). The bare name in prose does not count, and neither does the word `skill` inside a name.
 */
export function unloadableSkillsNamed(task: string, available: readonly string[], catalog: readonly string[], launchKey: readonly string[]): string[] {
  const have = new Set([...catalog, ...launchKey].map((n) => n.toLowerCase()));
  const found = new Set<string>();
  for (const name of available) {
    if (name.length < MIN_SKILL_NAME || have.has(name.toLowerCase()) || found.has(name)) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const word = "[A-Za-z0-9_-]";
    const nameRe = `(?<!${word})${escaped}(?!${word})`;
    const skill = `(?<!${word})skills?(?!${word})`;
    const gap = `(?:[^A-Za-z0-9_-]+${word}+){0,2}`;
    const sep = "[^A-Za-z0-9_-]+";
    const explicit = [
      `${skill}${gap}${sep}${nameRe}`,
      `${nameRe}${gap}${sep}${skill}`,
      `(?<!${word})skills/${escaped}(?!${word})`,
    ].join("|");
    if (new RegExp(explicit, "i").test(task)) found.add(name);
  }
  return [...found];
}

export const skillHintLine = (role: string, names: string[]): string =>
  `pi-foreman: the task names skill ${names.join(", ")} but the ${role} child cannot load it (roles.${role}.skills does not list it and the launch has no skill key for it); pass skill: [${names.map((n) => JSON.stringify(n)).join(", ")}] in the launch to give it that skill. The launch goes on.`;

/**
 * The hint for a missing skill. The suggested `skill` key is the role's own skills, then the launch key's entries, then the missing
 * names: a launch key replaces roles.<role>.skills, so the role's skills must be in it to stay loaded.
 */
export const skillAdviceLine = (role: string, missing: string[], roleSkills: readonly string[], launchKey: readonly string[]): string =>
  `pi-foreman: the task names skill ${missing.join(", ")} but the ${role} child cannot load it (roles.${role}.skills does not list it and the launch has no skill key for it); pass skill: [${[...new Set([...roleSkills, ...launchKey, ...missing])].map((n) => JSON.stringify(n)).join(", ")}] in the launch to give it that skill; the key replaces roles.${role}.skills, so the role's own skills go in the list too. The launch goes on.`;

/**
 * The role skills a launch `skill` key leaves out. Only a key that is a name or a list replaces the role's list; `false` and no key do not.
 */
export function roleSkillsDropped(entry: unknown, roleSkills: readonly string[]): string[] {
  const v = isObj(entry) ? entry.skill : undefined;
  if (!(typeof v === "string" || Array.isArray(v))) return [];
  const keep = new Set(launchSkillKeys(entry).map((n) => n.toLowerCase()));
  return roleSkills.filter((n) => !keep.has(n.toLowerCase()));
}

export const skillDropLine = (role: string, names: string[]): string =>
  `pi-foreman: the launch skill key replaces roles.${role}.skills, so the child loses ${names.join(", ")}; add them to the key to keep them. The launch goes on.`;
