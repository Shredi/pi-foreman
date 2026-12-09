// The closed risk list of `foreman_triage` and of a builder launch's `risk` field, and the tier floor each tag keeps (plan: the tier
// follows how hard the task is). The table is code, not config: the foreman names the tags (the harness cannot check them, except the
// schema-file check at finish, trivial.ts); the harness only refuses a tier below the floor of a tag it was told.
//
//   guard, permission, security, parser, concurrency   standard
//   format (schema, API, wire format), migration, delete  heavy
//   design                                              no floor (a rung tag only: sizing.ts)
import type { Tier } from "./ceremony.ts";

/** The rung tags (guard .. design, sizing.ts) and the format, migration and delete tags, which set a floor and no rung. */
export const RISKS = ["guard", "permission", "parser", "concurrency", "security", "design", "format", "migration", "delete"] as const;
export type Risk = (typeof RISKS)[number];

const RANK: Record<Tier, number> = { trivial: 0, standard: 1, heavy: 2 };

/** The lowest tier a task naming the tag may have; absent: no floor. */
export const FLOORS: Readonly<Partial<Record<Risk, Tier>>> = {
  guard: "standard",
  permission: "standard",
  security: "standard",
  parser: "standard",
  concurrency: "standard",
  format: "heavy",
  migration: "heavy",
  delete: "heavy",
};

export const isRisk = (v: unknown): v is Risk => typeof v === "string" && (RISKS as readonly string[]).includes(v);

/** The tags of `tags` in `RISKS` order, each once. */
export function riskSet(...lists: readonly (readonly string[])[]): Risk[] {
  const all = new Set(lists.flat());
  return RISKS.filter((r) => all.has(r));
}

/** The highest floor among the tags and the first tag that sets it, or null when none has a floor. */
export function floorOf(tags: readonly string[]): { tier: Tier; tag: Risk } | null {
  let best: { tier: Tier; tag: Risk } | null = null;
  for (const t of riskSet(tags)) {
    const f = FLOORS[t];
    if (f && (!best || RANK[f] > RANK[best.tier])) best = { tier: f, tag: t };
  }
  return best;
}
