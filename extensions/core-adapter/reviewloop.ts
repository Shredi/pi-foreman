// Non-gating, in-memory evidence for the foreman. The adapter owns scope verification, record order and resets.
import type { ReviewResult } from "./occasion.ts";
import { reviewComparisonEvidence } from "./ledgerblock.ts";

export type ReviewKind = "plan" | "code";
export type LoopRule = "repeat" | "stalled" | "chase";

/** The retired loop guard's stop. Kept as the input type of `buildCeremonyState`, which accepts and ignores it; never persisted. */
export interface LoopStop {
  rule: LoopRule;
  kind: ReviewKind;
  sig: string[];
  plan?: string;
}

export type ReviewSamples = Map<string, { run: string; evidence: string }>;

/** Retain only the latest usable FAIL for each scope, at most 32 across plans and code. */
export function compareReview(samples: ReviewSamples, other: ReviewSamples, run: string, scope: string | null, result?: Pick<ReviewResult, "verdict" | "findings" | "items">): { prior: NonNullable<ReturnType<ReviewSamples["get"]>>; evidence: string } | null {
  if (!scope || !result?.verdict) {
    samples.clear();
    return null;
  }
  const prior = samples.get(scope);
  samples.delete(scope);
  if (result.verdict === "pass") return null;
  const evidence = reviewComparisonEvidence(result.findings, result.items);
  if (!evidence) return null;
  samples.set(scope, { run, evidence });
  if (samples.size + other.size > 32) {
    // Evict the oldest of this kind when possible; a kind entering an entirely full map may take one slot.
    const evict = samples.size > 1 ? samples : other;
    const oldest = evict.keys().next();
    if (!oldest.done) evict.delete(oldest.value);
  }
  return prior && prior.run !== run ? { prior, evidence } : null;
}

/** The located finding's key: the `finding_id` triple of scripts/foreman_findings.py (file, line // 5, class); the note is not part of it. A line gives `-`, an absent class `""`. */
export const findingKey = (f: { file: string; line: number | null; class: string }): string => `at:${f.file}:${f.line === null ? "-" : Math.floor(f.line / 5)}:${f.class}`;
