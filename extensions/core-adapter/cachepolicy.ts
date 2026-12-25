// Prompt-cache policy of one provider (idle-cache). Pure: no Pi imports.
// Mirrors cache_policy / BUILTIN_CACHE in scripts/foreman_config.py.

/** Built-in cache values per provider; a config key wins per key. */
export const BUILTIN_CACHE: Record<string, { ttlSeconds: number | null }> = {
  "claude-bridge": { ttlSeconds: 300 },
  // The TTL comes from BUILTIN_BY_MODEL.
  "github-copilot": { ttlSeconds: null },
};

/** Built-in per-model TTLs of a provider (seconds); the first matching row wins, after a config row and ttlSeconds. */
export const BUILTIN_BY_MODEL: Record<string, { match: string; ttlSeconds: number }[]> = {
  "github-copilot": [
    { match: "claude-*", ttlSeconds: 300 },
    { match: "gpt-*", ttlSeconds: 1800 },
    { match: "o1*", ttlSeconds: 1800 },
    { match: "o3*", ttlSeconds: 1800 },
    { match: "o4*", ttlSeconds: 1800 },
  ],
};

export type CacheSkip = "no_entry" | "ttl_unknown" | "ttl_long" | "disabled";

export interface CachePolicy {
  active: boolean;
  skip?: CacheSkip;
  ttlSeconds: number | null;
  warmCompact: boolean;
  // Warm policy (resolveWarmPolicy); an absent field keeps the old behaviour.
  /** Per-idle warm spend cap as a share of a cold re-cache (the half tier; the quarter tier is half of it). Absent = 0.5. */
  budgetShare?: number;
  /** pi-foreman sends every idle warm of this cache itself (selfwarm.ts): keepalive on, TTL above 10 s. Pi's own warmer is told `stop`. */
  keepaliveOwned?: boolean;
  /** Warms are off because this is a child session on claude-bridge and `keepalive.children` is not true (set by warmwire.ts). */
  bridgeChildOff?: boolean;
  /** Warms are off because this is a child session on another provider and `keepalive.children` is false (set by warmwire.ts). */
  childOff?: boolean;
  /** Smallest context (tokens) a warm compaction runs at; 0 = no minimum. Absent = 0. */
  compactMinTokens?: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Glob (`*`, `?`) or substring match of a byModel row on the model id. */
export function matchModel(pattern: string, model: string): boolean {
  if (!/[*?]/.test(pattern)) return model.includes(pattern);
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`).test(model);
}

/**
 * `model` is the bare model id or `<provider>/<id>`. TTL order: a matching byModel row, an explicit ttlSeconds,
 * on claude-bridge `bridgeTtlS` (derivedBridgeTtlS), the built-in per-model row, the provider built-in.
 */
export function resolveCachePolicy(config: unknown, provider: string | undefined | null, model?: string | null, bridgeTtlS?: number | null): CachePolicy {
  return resolve(config, provider, model, bridgeTtlS).policy;
}

function resolve(config: unknown, provider: string | undefined | null, model?: string | null, bridgeTtlS?: number | null): { policy: CachePolicy; enabled: boolean } {
  const provs = isObj(config) ? config.providers : undefined;
  const entry = isObj(provs) && provider ? provs[provider] : undefined;
  const raw = isObj(entry) ? entry.cache : undefined;
  const cfg = isObj(raw) ? raw : {};
  const built = provider && Object.prototype.hasOwnProperty.call(BUILTIN_CACHE, provider) ? BUILTIN_CACHE[provider] : undefined;
  const ka = isObj(cfg.keepalive) ? cfg.keepalive : {};

  const id = model ? (model.startsWith(`${provider}/`) ? model.slice(String(provider).length + 1) : model) : "";
  const row = id && Array.isArray(cfg.byModel)
    ? cfg.byModel.find((r) => isObj(r) && typeof r.match === "string" && r.match !== "" && matchModel(r.match, id))
    : undefined;
  const hit = isObj(row) ? row : {};
  const rows = provider && Object.prototype.hasOwnProperty.call(BUILTIN_BY_MODEL, provider) ? BUILTIN_BY_MODEL[provider] : [];
  const derived = !isInt(hit.ttlSeconds) && !("ttlSeconds" in cfg) && provider === "claude-bridge" && isInt(bridgeTtlS);
  const ttlRaw = isInt(hit.ttlSeconds)
    ? hit.ttlSeconds
    : "ttlSeconds" in cfg
      ? cfg.ttlSeconds
      : derived
        ? bridgeTtlS
        : (id ? rows.find((r) => matchModel(r.match, id))?.ttlSeconds : undefined) ?? built?.ttlSeconds;
  const ttlSeconds = isInt(ttlRaw) && ttlRaw >= 1 ? ttlRaw : null;
  const base = {
    ttlSeconds,
    warmCompact: typeof cfg.warmCompact === "boolean" ? cfg.warmCompact : true,
  };
  if (!built && Object.keys(cfg).length === 0) return { policy: { ...base, active: false, skip: "no_entry" }, enabled: false };

  // On by default only for a built-in provider (a derived bridge TTL also at 3600 s: the warms are then self-warms);
  // any other provider needs keepalive.enabled: true.
  const enabled =
    typeof ka.enabled === "boolean" ? ka.enabled : !!built && ttlSeconds !== null && (ttlSeconds < 3600 || derived);
  let skip: CacheSkip | undefined;
  if (ttlSeconds === null) skip = "ttl_unknown";
  else if (ttlSeconds >= 3600) skip = "ttl_long";
  else if (!enabled) skip = "disabled";
  return { policy: skip ? { ...base, active: false, skip } : { ...base, active: true }, enabled };
}

/**
 * resolveCachePolicy plus the warm-policy fields (budget, keep-alive, warm compaction) with their defaults.
 * A separate function: resolveCachePolicy itself keeps its pinned shape.
 */
export function resolveWarmPolicy(config: unknown, provider: string | undefined | null, model?: string | null, bridgeTtlS?: number | null): CachePolicy {
  const { policy: base, enabled } = resolve(config, provider, model, bridgeTtlS);
  if (base.skip === "no_entry") return base;
  const provs = isObj(config) ? config.providers : undefined;
  const entry = isObj(provs) && provider ? provs[provider] : undefined;
  const cfg = isObj(entry) && isObj(entry.cache) ? entry.cache : {};
  const ka = isObj(cfg.keepalive) ? cfg.keepalive : {};
  const clamp = (v: unknown, lo: number, hi: number, d: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
  const ttl = base.ttlSeconds;
  const keepaliveOwned = enabled && ttl !== null && ttl > 10;
  return {
    ...base,
    budgetShare: clamp(ka.budgetShare, 0, 1, 0.5),
    keepaliveOwned,
    compactMinTokens: Math.trunc(clamp(ka.compactMinTokens, 0, Number.MAX_SAFE_INTEGER, 100000)),
  };
}
