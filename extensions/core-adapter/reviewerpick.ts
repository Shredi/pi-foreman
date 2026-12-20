import { get, type Json } from "./config.ts";
import { clampLevel, splitLevel, type Thinking } from "./launchmodel.ts";
import type { Occasion } from "./occasion.ts";

/** A scalar reviewer map is a one-entry list. A malformed list does not resolve. */
export function reviewerModels(value: unknown): string[] {
  const models: unknown[] = Array.isArray(value) ? value : [value];
  return models.every((m): m is string => typeof m === "string" && m.trim() !== "") ? models.map((m) => m.trim()) : [];
}

/** Compare by model id, dropping the provider and a known thinking suffix. */
export function modelIdOf(model: string): string {
  const { base } = splitLevel(model.trim());
  return base.slice(base.indexOf("/") + 1);
}

export function pickReviewer(list: readonly string[], foremanModel: string | null, builderModel: string | null): { model: string; skipped: string[]; reason: "different" | "first_entry" } | null {
  const excluded = new Set([foremanModel, builderModel].filter((m): m is string => m !== null).map(modelIdOf));
  const skipped: string[] = [];
  for (const model of list) {
    const id = modelIdOf(model);
    if (!excluded.has(id)) return { model, skipped, reason: "different" };
    skipped.push(id);
  }
  return list[0] ? { model: list[0], skipped, reason: "first_entry" } : null;
}

/** Per-occasion thinking replaces the picked model's level, never the model itself. */
export function occasionThinking(config: Json, occasion: Occasion | undefined, maxThinking: unknown, childMaxThinking: unknown): Thinking | null {
  const value = occasion && get(config, `ceremony.reviewByOccasion.${occasion}.thinking`);
  return value === "low" || value === "medium" || value === "high" ? clampLevel(clampLevel(value, maxThinking), childMaxThinking) : null;
}
