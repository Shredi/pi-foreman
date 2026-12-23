import { get, type Json } from "./config.ts";
import { clampLevel, type Thinking } from "./launchmodel.ts";
import { modelRef } from "./model-ref.mjs";
import type { Occasion } from "./occasion.ts";
import type { EntryState } from "./reviewerskip.ts";

/** A scalar reviewer map is a one-entry list. A malformed list does not resolve. */
export function reviewerModels(value: unknown): string[] {
  const models: unknown[] = Array.isArray(value) ? value : [value];
  return models.every((m): m is string => typeof m === "string" && m.trim() !== "") ? models.map((m) => m.trim()) : [];
}

/** Compare by model id, dropping the provider and a known thinking suffix. */
export function modelIdOf(model: string): string {
  return modelRef(model, "").id;
}

/** Ignore version tokens, not model names or sizes (for example 4o, 20b, Sol). */
export function modelLineOf(model: string): string {
  const id = modelIdOf(model);
  const tail = id.slice(id.lastIndexOf("/") + 1);
  return tail.toLowerCase().split(/[-_.:@]/).map((token) => token.replace(/\d+$/, "")).filter(Boolean).join("-") || id;
}

export const sameModelLine = (model: string, other: string | null): boolean => other !== null && modelLineOf(model) === modelLineOf(other);

export interface ReviewerPick {
  model: string;
  skipped: string[];
  reason: "different" | "first_entry" | "loose_entry" | "retry_failed" | "named";
  notes: string[];
}

const failure = { limit: "provider usage limit", login: "provider login failure", safety: "model safety refusal in this checkout" };

export function pickReviewer(list: readonly string[], foremanModel: string | null, builderModel: string | null, state?: (entry: string) => EntryState): ReviewerPick | null {
  const entries = list.map((model) => ({ model, same: sameModelLine(model, foremanModel) || sameModelLine(model, builderModel), ...state?.(model) }));
  const exact = entries.findIndex((e) => !e.same && !e.skipped && (!state || e.exact));
  const loose = exact < 0 ? entries.findIndex((e) => !e.same && !e.skipped) : -1;
  const retry = exact < 0 && loose < 0 ? entries.findIndex((e) => !e.same) : -1;
  const index = Math.max(0, exact, loose, retry);
  const picked = entries[index];
  if (!picked) return null;
  const { model } = picked;
  const reason = exact >= 0 ? "different" : loose >= 0 ? "loose_entry" : retry >= 0 ? "retry_failed" : "first_entry";
  const passed = reason === "first_entry" ? entries : entries.filter((e, i) => i !== index && (i < index || (state && (e.skipped || (reason === "retry_failed" && e.same)))));
  const notes: string[] = [];
  if (reason === "first_entry") notes.push(`pi-foreman: no reviewer list entry differs from the foreman and last completed builder; using the first entry ${model}.`);
  if (reason === "loose_entry") notes.push(`pi-foreman: using loose reviewer entry ${model}; write its exact provider/id in the list.`);
  if (reason === "retry_failed" && picked.skipped) notes.push(`pi-foreman: retrying reviewer entry ${model} after a ${failure[picked.skipped]}; all different entries just failed. Change the reviewer list or name another model with a reason.`);
  const others = passed.filter((e) => e !== picked);
  if (state && others.length) notes.push(`pi-foreman: passed over ${others.map((e) => `${e.model} (${e.same ? "same model line" : e.skipped ? failure[e.skipped] : "loose name"})`).join(", ")}.`);
  return { model, skipped: passed.map((e) => modelIdOf(e.model)), reason, notes };
}

/** Per-occasion thinking replaces the picked model's level, never the model itself. */
export function occasionThinking(config: Json, occasion: Occasion | undefined, maxThinking: unknown, childMaxThinking: unknown): Thinking | null {
  const value = occasion && get(config, `ceremony.reviewByOccasion.${occasion}.thinking`);
  return value === "low" || value === "medium" || value === "high" ? clampLevel(clampLevel(value, maxThinking), childMaxThinking) : null;
}
