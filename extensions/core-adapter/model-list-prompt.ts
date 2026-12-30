// The session's first model lists are fixed system text. Later lists go in launch receipts.
import type { Json, MergedConfig } from "./config.ts";
import { get } from "./config.ts";
import { tableRate, type PriceTable } from "./cost.ts";
import { listOf, strongEntries, tierOf, writtenModel, type Rank } from "./modellist.ts";
import { reviewerModels } from "./reviewerpick.ts";
import { splitLevel } from "./model-ref.mjs";
import { childRoleIds } from "./roles.ts";
import { ranksOf } from "./ranks.ts";

const MODEL_LISTS_ENTRY = "foreman_model_lists";
const MAX_LINE = 512;
const clean = (text: string): string => text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
const shorten = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max - 1)}…`;

function modelListLine(role: string, resolved: Json | undefined, ranks: Map<string, Rank[]>, prices: PriceTable | null): string {
  const list = role === "reviewer" ? [] : listOf(resolved);
  const strong = new Set(strongEntries(list, ranks));
  const refs = role === "reviewer" ? reviewerModels(resolved?.model) : list.map(writtenModel);
  let line = `${shorten(clean(role), 64)}:`;
  if (!refs.length) return `${line} (not mapped)`;
  for (const [i, ref] of refs.entries()) {
    const tier = tierOf(ranks, ref);
    const rate = tableRate(prices, splitLevel(ref).base, 0);
    const marks = [strong.has(list[i]) ? "strong" : "", tier === null ? "" : `tier ${tier}`, rate ? `$${rate.input}/$${rate.output}` : ""].filter(Boolean);
    const entry = `${i === 0 ? " " : ", "}${shorten(clean(ref), 160)}${marks.length ? ` (${marks.join(", ")})` : ""}`;
    if (line.length + entry.length > MAX_LINE - 3) return `${line}, …`;
    line += entry;
  }
  return line;
}

function restoreModelLists(branch: readonly unknown[], sessionId: string): Map<string, string> | undefined {
  for (const entry of branch) {
    const e = entry as { type?: string; customType?: string; data?: { sessionId?: string; lines?: unknown } };
    if (e?.type !== "custom" || e.customType !== MODEL_LISTS_ENTRY || e.data?.sessionId !== sessionId || !Array.isArray(e.data.lines)) continue;
    const lines = new Map<string, string>();
    for (const pair of e.data.lines as unknown[]) {
      if (!Array.isArray(pair)) continue;
      const [role, line] = pair as unknown[];
      if (typeof role === "string" && typeof line === "string" && line.length <= MAX_LINE && line === clean(line)) lines.set(role, line);
    }
    return lines;
  }
  return undefined;
}

export class ModelListPrompt {
  readonly block: string;
  private readonly shown: Map<string, string>;
  private readonly pending = new Map<string, (readonly [string, string])[]>();

  constructor(sessionId: string, branch: readonly unknown[], append: (type: string, data: unknown) => void, config: MergedConfig, prices: PriceTable | null) {
    const saved = restoreModelLists(branch, sessionId);
    const ranks = ranksOf(config.config);
    this.shown = saved ?? new Map(childRoleIds(get(config.config, "roles")).map((role) => [role, modelListLine(role, config.roles[role], ranks, prices)]));
    this.block = this.shown.size ? ["### Child model lists", ...this.shown.values()].join("\n") : "";
    if (!saved) {
      try {
        append(MODEL_LISTS_ENTRY, { sessionId, lines: [...this.shown] });
      } catch { /* an unwritable session keeps the original lines in memory */ }
    }
  }

  /** Capture the list used at launch; remember what we showed only when there is a receipt. */
  prepare(callId: string, agents: readonly string[], roles: Record<string, Json>, ranks: Map<string, Rank[]>, prices: PriceTable | null): void {
    this.pending.set(callId, [...new Set(agents)].map((role) => [role, modelListLine(role, roles[role], ranks, prices)]));
  }

  settle(callId: string, runId: string | null): string | undefined {
    const lines = this.pending.get(callId);
    this.pending.delete(callId);
    if (!lines || !runId) return undefined;
    const changed = lines.filter(([role, line]) => this.shown.get(role) !== line);
    if (!changed.length) return undefined;
    for (const [role, line] of changed) this.shown.set(role, line);
    return `pi-foreman: model lists changed:\n${changed.map(([, line]) => line).join("\n")}`;
  }

  abortPending(): void {
    this.pending.clear();
  }
}
