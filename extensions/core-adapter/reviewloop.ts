// Loop-stop computation (docs/ceremony.md "Loop guard"): reviews run until clean, with no count. A review round is recorded with a
// `state` (what was reviewed: the working tree of the review's checkout, or the plan version) and a `sig` (the
// deterministic finding set of its report). A FAIL round trips a stop when, against the round before of the same kind:
//   repeat:  the sig is non-empty and equal, or
//   stalled: the state is unchanged (no diff) and the sig brings nothing new (a subset).
//   chase:   (code rounds only) the round before it in the same checkout also failed and both name a `defect` finding with the same file and fault class
//            (`chaseKeysOf`, `chaseVerdict`): one case of a class fixed per round. Checked after repeat and stalled.
// A PASS restarts the comparison; a FAIL with an empty sig fires nothing (there is nothing to compare). The stop
// (`LoopStop`) no longer blocks any launch: it refuses foreman_triage lowering the tier (index.ts), until an owner prompt, an answered ask_user_question, a parent brief,
// or a `/ceremony` tier change clears it.
// A finding is keyed on its normalized text (`txt:`), not on file, line or class: repeat and stalled fire only when the same problem comes back; chase is the one rule keyed on file and class (`fc:`), never on text.
// Code reviews (`loopVerdictOf`): an item-only repeat (no `txt:` key) is not a repeat when both rounds carry a `work` count that grew and the known state changed.
// Plan reviews (`loopVerdictOf`): an equal set across two different plan versions is a repeat only when it holds a `txt:` key; an
// unknown state ("") equals only another unknown state.
// The review comparison (`compareReview`) is separate, non-gating, in-memory evidence for the foreman; the adapter owns scope verification, record order and resets.
import type { Verdict } from "./rounds.ts";
import { defectsOf, failedItemIds, type VerdictFinding, type VerdictItem } from "./verdict.ts";
import type { ReviewResult } from "./occasion.ts";
import { reviewComparisonEvidence } from "./ledgerblock.ts";

export type ReviewKind = "plan" | "code";
export type LoopRule = "repeat" | "stalled" | "chase";

/** One counting review round as the guard sees it (the loop part of a ReviewRecord). */
export interface LoopRound {
  verdict: Verdict;
  /** Hash of what was reviewed; "" = unknown (never equal to another state). */
  state: string;
  /** Sorted, de-duplicated finding keys of the report; empty for a PASS. */
  sig: readonly string[];
  /** Foreman work count (`s.work.builders + s.work.edits`) when the round was recorded; absent in a record from before it. */
  work?: number;
}

export interface LoopStop {
  rule: LoopRule;
  kind: ReviewKind;
  sig: string[];
  /** The plan path the stop belongs to (a plan-review round: that plan file; a code round: the session's plan record). Absent = no plan, or a state saved before the field: the stop applies to every launch. A launch about another plan is not refused by it. */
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

/** A finding's text normalized for the loop key: trimmed, lower-cased, whitespace collapsed, trailing `.;:` stripped. */
const normText = (t: string): string => t.trim().toLowerCase().replace(/\s+/g, " ").replace(/[.;:]+$/, "");

/** The finding set of a FAIL record: `item:<N>` per failed item, `txt:<normalized text>` per `defect` finding (file, line and class are not part of it; advice kinds give no key). */
export function sigOf(items: readonly VerdictItem[], findings: readonly VerdictFinding[]): string[] {
  const keys = defectsOf(findings).flatMap((f) => (normText(f.text) ? [`txt:${normText(f.text)}`] : []));
  return [...new Set([...failedItemIds(items).map((n) => `item:${n}`), ...keys])].sort();
}

/** The rule a FAIL round `cur` trips against the round before it of the same kind (`prev`, null = none), or null. */
export function loopVerdict(prev: LoopRound | null, cur: LoopRound): LoopRule | null {
  if (cur.verdict !== "fail" || !prev || prev.verdict !== "fail" || cur.sig.length === 0) return null;
  const before = new Set(prev.sig);
  if (cur.sig.length === before.size && cur.sig.every((x) => before.has(x))) return "repeat";
  if (cur.state !== "" && cur.state === prev.state && cur.sig.every((x) => before.has(x))) return "stalled";
  return null;
}

/** Path as the chase key compares it: `/` separators, repeated `/` collapsed, no leading `./`, no trailing `/`, a drive letter lower-cased. */
function normPath(p: string): string {
  let n = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (n.startsWith("./")) n = n.slice(2);
  n = n.replace(/\/+$/, "");
  return n.replace(/^[A-Za-z]:/, (d) => d.toLowerCase());
}

/** The chase keys of a report: `fc:<file>:<class>` per `defect` finding with both a file and a class (line and text are not part of it); sorted, de-duplicated. A file inside `cwd` (separator-aware) is made relative to it. */
export function chaseKeysOf(findings: readonly VerdictFinding[], cwd: string): string[] {
  const root = normPath(cwd);
  const keys = defectsOf(findings).flatMap((f) => {
    const cls = f.class?.trim();
    let file = f.file ? normPath(f.file.trim()) : "";
    if (root && file.startsWith(`${root}/`)) file = file.slice(root.length + 1);
    return file && cls ? [`fc:${file}:${cls}`] : [];
  });
  return [...new Set(keys)].sort();
}

/** One round as the chase check sees it. */
export interface ChaseRound {
  verdict: Verdict;
  /** Chase keys of a FAIL (`chaseKeysOf`). */
  chase?: readonly string[];
}

/** The keys a FAIL round `cur` shares with the FAIL round before it in the same checkout (`prev`, null = none), or null when it is no chase. */
export function chaseVerdict(prev: ChaseRound | null, cur: ChaseRound): string[] | null {
  if (!prev || prev.verdict !== "fail" || cur.verdict !== "fail" || !prev.chase?.length || !cur.chase?.length) return null;
  const before = new Set(prev.chase);
  const shared = [...new Set(cur.chase.filter((k) => before.has(k)))].sort();
  return shared.length > 0 ? shared : null;
}

/** A code or high-stakes round with its checkout and record order, for `chaseOf`. */
export interface ChaseEntry extends ChaseRound {
  /** The checkout (git toplevel realpath); absent when it could not be read. */
  cwd?: string;
  /** Record order in the session; absent in a round from before it (those sort first, in list order). */
  seq?: number;
}

/**
 * The chase keys `cur` (one of `rounds`, compared by identity) shares with the round before it, or null: `rounds` are put in record order (`seq`, a round without one first,
 * list order within ties); the previous round is the last one before `cur` in the same checkout or without a checkout. It must be a FAIL with the same checkout (a round
 * without one breaks the pairing) and share a key (`chaseVerdict`). A `cur` without a checkout never chases.
 */
export function chaseOf(rounds: readonly ChaseEntry[], cur: ChaseEntry): string[] | null {
  if (!cur.cwd) return null;
  const sorted = rounds.map((r, i) => ({ r, i })).sort((a, b) => (a.r.seq ?? 0) - (b.r.seq ?? 0) || a.i - b.i).map((x) => x.r);
  const at = sorted.indexOf(cur);
  if (at < 0) return null;
  const prev = sorted.slice(0, at).findLast((r) => !r.cwd || r.cwd === cur.cwd);
  return prev && prev.cwd === cur.cwd ? chaseVerdict(prev, cur) : null;
}

/** `loopVerdict` per review kind. A plan review that fails again on a revised plan (a new plan version) with only `item:<N>` keys in common is not a repeat: new findings under the same ledger item are progress. A finding key (`txt:`, or a leftover `at:` of an older record) in the set still stops it. A code review's item-only repeat is progress too when work (builder runs or project edits) happened between the two rounds and the reviewed state changed; a finding key, no work, or an unchanged or unknown state still stops it. Same-version plan rounds are `loopVerdict` unchanged. */
export function loopVerdictOf(kind: ReviewKind, prev: LoopRound | null, cur: LoopRound): LoopRule | null {
  const rule = loopVerdict(prev, cur);
  const hasText = cur.sig.some((k) => k.startsWith("txt:") || k.startsWith("at:"));
  if (kind === "code" && rule === "repeat" && prev && !hasText && prev.work !== undefined && cur.work !== undefined && cur.work > prev.work && cur.state !== "" && prev.state !== "" && cur.state !== prev.state) return null;
  if (kind === "plan" && rule === "repeat" && prev && cur.state !== prev.state && !hasText) return null;
  return rule;
}
