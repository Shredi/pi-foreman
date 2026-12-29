// Ordered models of a resolved non-reviewer role. The resolvers and raw-settings readers keep their own shapes.
import { splitLevel, THINKING, type Thinking } from "./model-ref.mjs";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

interface ModelEntry {
  /** The resolved reference and its separate setting, unchanged for legacy launch and rank callers. */
  model: string;
  thinking: unknown;
  /** The entry's level before any launch-time cap. A suffix wins over the role default. */
  level: Thinking | null;
  levelIn: "model" | "thinking" | null;
}

function entryOf(v: unknown): ModelEntry | undefined {
  if (!isObj(v) || typeof v.model !== "string" || !v.model.trim()) return undefined;
  const { model, thinking } = v;
  const suffix = splitLevel(model).level;
  if (suffix !== null) return { model, thinking, level: suffix, levelIn: "model" };
  const level = THINKING.find((l) => l === (Object.hasOwn(v, "level") ? v.level : thinking)) ?? null;
  return { model, thinking, level, levelIn: level === null ? null : "thinking" };
}

/** Legacy presence check: some callers report a mapped strong rung even without a usable default. */
export function strongEntryOf(role: unknown): ModelEntry | undefined {
  if (!isObj(role)) return undefined;
  return Array.isArray(role.entries) ? strongOf(listOf(role)) : entryOf(role.strong);
}

export function listOf(role: unknown): ModelEntry[] {
  if (isObj(role) && Array.isArray(role.entries)) {
    const entries = role.entries.map(entryOf);
    return entries.every((e) => e !== undefined) ? entries : [];
  }
  const first = entryOf(role);
  if (!first) return [];
  const strong = strongEntryOf(role);
  return strong ? [first, strong] : [first];
}

export function strongOf(list: readonly ModelEntry[]): ModelEntry | undefined {
  return list.length > 1 ? list.at(-1) : undefined;
}

export interface Rank {
  match: string;
  tier: number;
}

function globRe(glob: string): RegExp {
  return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
}

/** The tier of `<provider>/<id>[:level]`, or null when unranked. */
export function tierOf(ranks: Map<string, Rank[]>, model: string): number | null {
  const base = splitLevel(model.trim()).base;
  const slash = base.indexOf("/");
  const provider = slash > 0 ? base.slice(0, slash) : "";
  const id = slash > 0 ? base.slice(slash + 1) : base;
  const order = [...(ranks.has(provider) ? [provider] : []), ...[...ranks.keys()].filter((p) => p !== provider)];
  for (const p of order) {
    for (const r of ranks.get(p) ?? []) if (globRe(r.match).test(r.match.includes("/") ? base : id)) return r.tier;
  }
  return null;
}

/** The last entry and every entry at least as strong in both rank and thinking, in list order. */
export function strongEntries(list: readonly ModelEntry[], ranks: Map<string, Rank[]>): ModelEntry[] {
  const last = list.at(-1);
  if (!last) return [];
  const tier = tierOf(ranks, last.model);
  const level = THINKING.findIndex((l) => l === last.level);
  if (tier === null || level < 0) return [last];
  return list.filter((entry, i) => {
    if (i === list.length - 1) return true;
    if (THINKING.findIndex((l) => l === entry.level) < level) return false;
    const otherTier = tierOf(ranks, entry.model);
    return otherTier !== null && otherTier <= tier;
  });
}
