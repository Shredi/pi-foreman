// Rank lists are shared by the child model picker, diagnostics and the permission judge.
import { get, type Json } from "./config.ts";
import type { Rank } from "./modellist.ts";

export { tierOf, type Rank } from "./modellist.ts";
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

/** Every provider's valid ranks entries, keyed by provider (key order kept). */
export function ranksOf(config: Json | undefined): Map<string, Rank[]> {
  const out = new Map<string, Rank[]>();
  const providers = get(config, "providers");
  if (!isObj(providers)) return out;
  for (const [p, entry] of Object.entries(providers)) {
    const list = isObj(entry) && Array.isArray(entry.ranks) ? entry.ranks : [];
    const ok = list.filter((r): r is Rank => isObj(r) && typeof r.match === "string" && r.match !== "" && Number.isInteger(r.tier) && (r.tier as number) >= 0);
    if (ok.length) out.set(p, ok);
  }
  return out;
}
