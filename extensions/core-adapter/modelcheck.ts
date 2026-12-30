// Model map checks (plan D2, D6). Warnings only; nothing here blocks.
//
// D6: every model the map names for a provider (each role's model and strong model, the
// provider's own and its fallback provider's) must be in Pi's model registry, and each provider
// those models use must have auth. Session start checks the active provider, /foreman doctor
// every provider in the map.
// D2: the reviewer should not share the
// builder's model family (default or strong) when the provider offers a model of another family.
import { modelRef } from "./model-ref.mjs";
import { listOf, tierOf, writtenModel, type Rank } from "./modellist.ts";
import { reviewerModels } from "./reviewerpick.ts";
import { cleanLine } from "./strof.ts";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

export interface RegistryLike {
  find(provider: string, modelId: string): unknown;
  getProviderAuthStatus?(provider: string): { configured: boolean };
  getAvailable?(): { provider: string; id: string }[];
}

const FAMILIES: [RegExp, string][] = [
  [/claude|anthropic/, "claude"],
  [/(^|[^a-z])(gpt|chatgpt|codex|o[1-9])([^a-z]|$)|openai/, "gpt"],
  [/gemini|gemma/, "gemini"],
  [/llama/, "llama"],
  [/mistral|mixtral|codestral|magistral|devstral|ministral/, "mistral"],
  [/qwen|qwq/, "qwen"],
  [/deepseek/, "deepseek"],
  [/grok/, "grok"],
];

function familyOfId(modelId: string): string {
  const id = modelId.toLowerCase();
  for (const [re, fam] of FAMILIES) if (re.test(id)) return fam;
  const last = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return last.split(/[-_.:\s]+/).find(Boolean) ?? last;
}

/** Model family of a model ref (`provider/` and a `:level` suffix are ignored). */
export function modelFamily(spec: string): string {
  return familyOfId(modelRef(spec, "").id);
}

/** `provider/id[:level]` -> {provider, id}; a bare id belongs to `dflt`. */
export function splitSpec(spec: string, dflt: string): { provider: string; id: string } {
  const { provider, id } = modelRef(spec, dflt);
  return { provider, id };
}

export interface Mapped {
  role: string;
  strength: "default" | "strong" | "idle";
  /** Provider whose map entry names it (the provider itself or its fallback). */
  mapProvider: string;
  provider: string;
  id: string;
}

/** Every model the map names for `provider`: its own role entries and its fallback provider's. */
export function mappedModels(config: Json, provider: string): Mapped[] {
  const providers = isObj(config.providers) ? config.providers : {};
  const own = isObj(providers[provider]) ? (providers[provider] as Json) : {};
  const fb = isObj(own.fallback) && typeof own.fallback.provider === "string" ? own.fallback.provider : null;
  const out: Mapped[] = [];
  for (const p of fb && fb !== provider ? [provider, fb] : [provider]) {
    const roles = isObj(providers[p]) && isObj((providers[p] as Json).roles) ? ((providers[p] as Json).roles as Json) : {};
    for (const [role, e] of Object.entries(roles)) {
      if (!isObj(e)) continue;
      const models = Array.isArray(e.model) ? e.model : [e.model];
      for (const [i, model] of models.entries()) if (typeof model === "string" && model.trim()) {
        const strength = role !== "reviewer" && i > 0 && i === models.length - 1 ? "strong" : "default";
        out.push({ role, strength, mapProvider: p, ...splitSpec(model.trim(), p) });
      }
      if (role === "foreman" && isObj(e.idle) && typeof e.idle.model === "string" && e.idle.model) out.push({ role, strength: "idle", mapProvider: p, ...splitSpec(e.idle.model, p) });
    }
  }
  return out;
}

/** One line per gap for `provider`: a mapped model the registry lacks, a provider without auth. */
export function modelGaps(config: Json, provider: string, registry: RegistryLike): string[] {
  const gaps: string[] = [];
  const models = mappedModels(config, provider);
  const seen = new Set<string>();
  for (const m of models) {
    const key = `${m.provider}/${m.id}`;
    let found = false;
    try {
      found = !!registry.find(m.provider, m.id);
    } catch {
      found = false;
    }
    if (!found) gaps.push(`model ${key} (providers.${m.mapProvider}.roles.${m.role}${m.strength === "default" ? "" : `.${m.strength}`}) is not in the model registry`);
    seen.add(m.provider);
  }
  for (const p of seen) {
    let configured = false;
    try {
      configured = registry.getProviderAuthStatus ? registry.getProviderAuthStatus(p).configured : true;
    } catch {
      configured = false;
    }
    if (!configured) gaps.push(`no auth for provider ${p}, which the map for ${provider} uses`);
  }
  return gaps;
}

/**
 * Reviewer candidates vs the builder (default and strong), from the roles resolved for
 * `provider`: a warning when they share a family and the registry lists an available model of
 * another family for that provider.
 */
export function familyWarnings(roles: Record<string, Json>, provider: string, registry: RegistryLike): string[] {
  const builder = listOf(roles.builder).map((entry) => modelFamily(entry.model));
  if (builder.length === 0) return [];
  let available: { provider: string; id: string }[] = [];
  try {
    available = registry.getAvailable ? registry.getAvailable().filter((m) => m && m.provider === provider) : [];
  } catch {
    available = [];
  }
  const out: string[] = [];
  for (const m of reviewerModels(roles.reviewer?.model)) {
    const fam = modelFamily(m);
    if (!builder.includes(fam)) continue;
    const other = available.find((a) => !builder.includes(familyOfId(a.id)));
    if (!other) continue;
    out.push(`pi-foreman: the reviewer (${m}) and the builder share the model family ${fam} on ${provider}, so the review tends to share the builder's blind spots. ${provider} also offers ${familyOfId(other.id)} (for example ${provider}/${other.id}): consider mapping providers.${provider}.roles.reviewer.model to it.`);
  }
  return out;
}

/** The role map is ordered by the owner; an inverted rank is diagnostic only. */
export function listOrderWarnings(roles: Record<string, Json>, ranks: Map<string, Rank[]>): string[] {
  const warnings: string[] = [];
  for (const [role, resolved] of Object.entries(roles)) {
    if (["foreman", "session-foreman", "reviewer"].includes(role)) continue;
    const list = listOf(resolved);
    const last = list.at(-1);
    if (!last || list.length < 2) continue;
    const tier = tierOf(ranks, last.model);
    if (tier === null) continue;
    for (const entry of list.slice(0, -1)) {
      const earlier = tierOf(ranks, entry.model);
      if (earlier !== null && earlier < tier) warnings.push(`${cleanLine(role, 64)}'s last entry ${cleanLine(writtenModel(last), 160)} ranks below ${cleanLine(writtenModel(entry), 160)}; put the strongest entry last.`);
    }
  }
  return warnings;
}
