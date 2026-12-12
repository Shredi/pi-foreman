// Loop guard (docs/ceremony.md "Loop guard"): reviews run until clean, with no count. A review round is recorded with a
// `state` (what was reviewed: the working tree of the review's checkout, or the plan version) and a `sig` (the
// deterministic finding set of its report). A FAIL round stops the loop when, against the round before of the same kind:
//   repeat:  the sig is non-empty and equal, or
//   stalled: the state is unchanged (no diff) and the sig brings nothing new (a subset).
//   chase:   (code rounds only) the round before it in the same checkout also failed and both name a `defect` finding with the same file and fault class
//            (`chaseKeysOf`, `chaseVerdict`): one case of a class fixed per round. Checked after repeat and stalled.
// A PASS restarts the comparison; a FAIL with an empty sig fires nothing (there is nothing to compare). The stop
// (`LoopStop`) refuses builder and reviewer launches (index.ts) until an owner prompt, an answered ask_user_question, a parent brief,
// or a `/ceremony` tier change clears it. A stop belongs to one plan (`LoopStop.plan`): a launch about another plan (a new plan file in the same worktree) is not refused by it.
// A finding is keyed on its normalized text (`txt:`), not on file, line or class: repeat and stalled fire only when the same problem comes back; chase is the one rule keyed on file and class (`fc:`), never on text.
// Code reviews (`loopVerdictOf`): an item-only repeat (no `txt:` key) is not a repeat when both rounds carry a `work` count that grew and the known state changed.
// Plan reviews (`loopVerdictOf`): an equal set across two different plan versions is a repeat only when it holds a `txt:` key; an
// unknown state ("") equals only another unknown state. A session with a parent gets `loopRefusalParented` instead of `loopRefusal`.
import type { Verdict } from "./rounds.ts";
import { defectsOf, failedItemIds, type VerdictFinding, type VerdictItem } from "./verdict.ts";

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

/** Whether a stop applies to a launch about `launchPlan` (null = no plan known): a stop or launch without a plan path always applies; two plan paths must be equal. */
export const stopApplies = (stop: LoopStop, launchPlan: string | null): boolean => !stop.plan || launchPlan === null || stop.plan === launchPlan;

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

/** A sig key as the refusal text shows it: a `txt:` or `fc:` key cut to 60 characters with `…` (the stored key keeps the full text). */
const shownKey = (k: string): string => ((k.startsWith("txt:") || k.startsWith("fc:")) && k.length > 60 ? `${k.slice(0, 59)}…` : k);

/** Why a stop refuses: the reason clause of the refusal text. */
function whyOf(stop: LoopStop): string {
  if (stop.rule === "chase") return "the last two code reviews of this checkout failed on the same file and fault class";
  const what = stop.kind === "plan" ? "plan" : "work";
  return stop.rule === "repeat" ? `the last two ${stop.kind} review rounds failed with the same findings` : `the last ${stop.kind} review failed again with no new finding and no change to the ${what} since the round before`;
}

/** The ways on after a chase stop (empty for another rule); `asked` names who is asked. */
function waysOf(stop: LoopStop, asked: string): string {
  if (stop.rule !== "chase") return "";
  return ` One case of a fault class is fixed per round: do not fix the next case alone. Ways on: (1) reshape or drop the rule that keeps breaking, (2) probe the whole input class at once and say what was probed, (3) ask ${asked}.`;
}

/** The `[review_loop]` refusal text of a launch while a stop is set. */
export function loopRefusal(stop: LoopStop): string {
  return `pi-foreman: launch refused [review_loop]: ${whyOf(stop)} (${stop.sig.map(shownKey).join(", ")}).${waysOf(stop, "the user with ask_user_question")} Stop and report the open findings, then ask the user with ask_user_question (an answer lifts this stop) or wait for a new prompt. A parent brief, or a /ceremony tier change, also lifts this; a review with occasion second-opinion is still allowed.`;
}

/** `loopVerdict` per review kind. A plan review that fails again on a revised plan (a new plan version) with only `item:<N>` keys in common is not a repeat: new findings under the same ledger item are progress. A finding key (`txt:`, or a leftover `at:` of an older record) in the set still stops it. A code review's item-only repeat is progress too when work (builder runs or project edits) happened between the two rounds and the reviewed state changed; a finding key, no work, or an unchanged or unknown state still stops it. Same-version plan rounds are `loopVerdict` unchanged. */
export function loopVerdictOf(kind: ReviewKind, prev: LoopRound | null, cur: LoopRound): LoopRule | null {
  const rule = loopVerdict(prev, cur);
  const hasText = cur.sig.some((k) => k.startsWith("txt:") || k.startsWith("at:"));
  if (kind === "code" && rule === "repeat" && prev && !hasText && prev.work !== undefined && cur.work !== undefined && cur.work > prev.work && cur.state !== "" && prev.state !== "" && cur.state !== prev.state) return null;
  if (kind === "plan" && rule === "repeat" && prev && cur.state !== prev.state && !hasText) return null;
  return rule;
}

/**
 * The `[review_loop]` refusal text in a session a parent opened: the open findings go to the parent in a message, and a brief lifts the stop; the owner is asked
 * only for a decision of theirs. `byFile`: intercom cannot reach the parent (a remote parent, `PI_FOREMAN_REMOTE_PARENT=1`): the findings go in `ask.md` and the parent's brief answers.
 */
export function loopRefusalParented(stop: LoopStop, byFile = false): string {
  const why = whyOf(stop);
  if (byFile) return `pi-foreman: launch refused [review_loop]: ${why} (${stop.sig.map(shownKey).join(", ")}).${waysOf(stop, "the parent by file")} Stop and report the open findings to the parent by file (ask.md in the handoff dir), say so at your pane and end your turn: the parent's brief answers it and lifts this stop; a ruling-<n>.md does not. Ask the user with ask_user_question only when a finding needs the user's decision (an answer lifts this stop too). A new prompt from the user or a /ceremony tier change also lifts this; a review with occasion second-opinion is still allowed.`;
  return `pi-foreman: launch refused [review_loop]: ${why} (${stop.sig.map(shownKey).join(", ")}).${waysOf(stop, "the parent in an intercom message")} Stop, report the open findings to the parent in an intercom message whose first line starts with Question, and end your turn: the parent lifts this stop with a brief; a message does not, and neither does a ruling-<n>.md. If intercom cannot reach the parent (it is not a Pi session, or the send says Session not found), report by file (ask.md in the handoff dir), say so at your pane and end your turn: the parent's brief answers it and lifts the stop. Ask the user with ask_user_question only when a finding needs the user's decision (an answer lifts this stop too). A new prompt from the user or a /ceremony tier change also lifts this; a review with occasion second-opinion is still allowed.`;
}
