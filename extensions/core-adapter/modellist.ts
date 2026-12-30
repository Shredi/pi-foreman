// Ordered models of a resolved non-reviewer role. The resolvers and raw-settings readers keep their own shapes.
import { splitLevel, THINKING, type Thinking } from "./model-ref.mjs";
import type { OutageCause } from "./reviewerskip.ts";
import { cleanLine } from "./strof.ts";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

interface ModelEntry {
  /** The resolved reference and its effective thinking setting. */
  model: string;
  thinking: unknown;
  /** The entry's level before any launch-time cap. A suffix wins over the role default. */
  level: Thinking | null;
}

function entryOf(v: unknown): ModelEntry | undefined {
  if (!isObj(v) || typeof v.model !== "string" || !v.model.trim()) return undefined;
  const { model, thinking } = v;
  const suffix = splitLevel(model).level;
  const level = suffix ?? THINKING.find((l) => l === (Object.hasOwn(v, "level") ? v.level : thinking)) ?? null;
  return { model, thinking, level };
}

export function listOf(role: unknown): ModelEntry[] {
  if (isObj(role) && Array.isArray(role.entries)) {
    const entries = role.entries.map(entryOf);
    return entries.every((e) => e !== undefined) ? entries : [];
  }
  const first = entryOf(role);
  return first ? [first] : [];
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
  return list.filter((entry, i) => i === list.length - 1 || meetsRankAndLevel(entry, tier, level, ranks));
}

const meetsRankAndLevel = (entry: ModelEntry, tier: number, level: number, ranks: RankTable): boolean => {
  const otherTier = tierOf(ranks, entry.model);
  return otherTier !== null && otherTier <= tier && THINKING.findIndex((l) => l === entry.level) >= level;
};

type RankTable = Map<string, Rank[]>;
export type ModelFloor = "risk" | "heavy" | "handoff" | "review_fail" | "research";
export type ModelRefusal = "model_below_floor" | "model_off_list" | "model_list_outdated";

export function writtenModel(entry: ModelEntry): string {
  const base = splitLevel(entry.model).base;
  return entry.level === null ? base : `${base}:${entry.level}`;
}

/** A recorded pick compares by its written identity; an off-list entry must qualify by rank and level. */
export function isStrongModel(list: readonly ModelEntry[], written: string, ranks: RankTable): boolean {
  const last = list.at(-1);
  if (!last) return false;
  if (written === writtenModel(last)) return true;
  const tier = tierOf(ranks, last.model);
  const level = THINKING.findIndex((l) => l === last.level);
  const entry = entryOf({ model: written });
  return tier !== null && level >= 0 && entry !== undefined && meetsRankAndLevel(entry, tier, level, ranks);
}

export function belowForeman(model: string, foreman: string | null, ranks: RankTable): boolean {
  const tier = tierOf(ranks, model);
  const parent = foreman === null ? null : tierOf(ranks, foreman);
  return tier !== null && parent !== null && tier > parent;
}

export function currentModelList(role: string, list: readonly ModelEntry[]): string {
  const refs = list.map((entry) => cleanLine(writtenModel(entry), 160));
  return cleanLine(`Current list for ${cleanLine(role, 64)}: ${refs.join(", ") || "(none)"}.`);
}

/** The trusted config needs an explicit list before *any* floor can be used. */
export function outdatedModelList(role: string, resolved: Json, list: readonly ModelEntry[], provider: string, action: "launch" | "resume"): string {
  const p = typeof resolved.modelListOutdatedProvider === "string" ? resolved.modelListOutdatedProvider : provider;
  const first = JSON.stringify(cleanLine(writtenModel(list[0]), 160));
  return cleanLine(`pi-foreman: ${action} refused [model_list_outdated]: providers.${cleanLine(p, 64)}.roles.${cleanLine(role, 64)}: write "model": [${first}, "<strongest>:<level>"]; <strongest>:<level> is the model the old strong key named. ${currentModelList(role, list)}`, 1024);
}

export interface ModelPick {
  written: string;
  strong: boolean;
  offList: boolean;
  picked: "harness" | "foreman";
  floor?: ModelFloor;
  outages?: readonly { entry: string; cause: OutageCause }[];
}

export type OutageOf = (entry: string) => OutageCause | null;

function propose(list: readonly ModelEntry[], floor: ModelFloor | undefined, ranks: RankTable, outageOf?: OutageOf): Pick<ModelPick, "written" | "outages"> {
  const first = writtenModel(floor === undefined ? list[0] : list[list.length - 1]);
  if (!outageOf) return { written: first };
  const candidates = floor === undefined ? list : strongEntries(list, ranks).reverse();
  const outages: NonNullable<ModelPick["outages"]>[number][] = [];
  for (const candidate of candidates) {
    const entry = writtenModel(candidate);
    const cause = outageOf(entry);
    if (!cause) return { written: entry, ...(outages.length ? { outages } : {}) };
    outages.push({ entry, cause });
  }
  return { written: first, outages };
}

/** One admission rule for all managed child launch shapes. Check the written entry before capping thinking. */
export function checkPick(list: readonly ModelEntry[], pick: unknown, floor: ModelFloor | undefined, reason: unknown, ranks: RankTable, foreman: string | null, outageOf?: OutageOf): ModelPick | { code: ModelRefusal; why: string } | undefined {
  if (!list.length) return undefined;
  const named = typeof pick === "string" ? pick.trim() : "";
  const hasReason = typeof reason === "string" && reason.trim() !== "";
  if (!named) {
    const proposed = propose(list, floor, ranks, outageOf);
    return { ...proposed, strong: isStrongModel(list, proposed.written, ranks), picked: "harness", offList: false, floor };
  }
  const { base, level } = splitLevel(named);
  const unlisted = (why: string) => ({ code: "model_off_list" as const, why: `${JSON.stringify(cleanLine(named, 160))} ${why}` });
  if (["default", "strong", "top"].includes(base)) return unlisted("is a removed model keyword; name an entry or omit model.");
  const qualified = base.includes("/");
  const matches = list.filter((entry) => {
    const id = splitLevel(entry.model).base;
    return (base === (qualified ? id : id.slice(id.indexOf("/") + 1))) && (level === null || entry.level === level);
  });
  const match = (floor !== undefined ? matches.find((entry) => isStrongModel(list, writtenModel(entry), ranks)) : undefined) ?? matches[0];
  if (!match && (!qualified || !hasReason || !belowForeman(named, foreman, ranks))) {
    return unlisted("is not listed; a trial needs a provider/id, a reason, and a rank strictly below the foreman.");
  }
  const written = match ? writtenModel(match) : named;
  const strong = isStrongModel(list, written, ranks);
  if (!strong && floor !== undefined && (floor === "risk" || !match || !hasReason)) {
    return { code: "model_below_floor", why: `${JSON.stringify(cleanLine(written, 160))} is below the ${floor} floor. ${floor === "risk" || !match ? "Choose a strong entry or omit model." : "Choose a strong entry, omit model, or give a reason for the weaker listed entry."}` };
  }
  const cause = outageOf?.(written);
  return { written, strong, picked: "foreman", offList: !match, floor, ...(cause ? { outages: [{ entry: written, cause }] } : {}) };
}
