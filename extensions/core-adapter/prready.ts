// The readiness rule of a pull request (docs/review.md), one pure function over recorded facts, none set by hand:
//   review facts (reviewFactsForHead): a standing `[pre-pr]` PASS on the host's head with no FAIL after it, and the head was not sent back
//     (a later item or second-opinion PASS does not end readiness); a FAIL after that PASS or a send-back is work in progress; no such PASS is not reviewed;
//   checks: every gating check finished green (the watch's settle rule), or no checks confirmed;
//   the host says mergeable and the merge state is not behind, dirty, unknown (blocked and draft only keep it from being ready).
// The result drives the report line (prwatch.ts) and the draft target (a PR leaves draft once a `[pre-pr]` PASS stands on its head, even while checks run; it goes back on wip or unreviewed).
// With ceremony.reviewBeforePr off the caller never asks: no rule, no draft handling.
import type { ReviewRecord } from "./reviews.ts";

export type ReviewFacts = "ok" | "wip" | "unreviewed";
export type Readiness = "wip" | "running" | "red" | "unreviewed" | "ready";

/**
 * The review facts for the host's `head`. `revised`: work started after the last verdict (the review gate entries of `reviewgates.ts`, read combined); `sentBack`: the parent sent the
 * work back (phase B sets it; false until then). Plan reviews never count. "ok" when the last `[pre-pr]` PASS on `head` stands: no FAIL (any occasion) is recorded after it;
 * a later item or second-opinion PASS does not end it. A newest code review that is a FAIL, a revision or a send-back is "wip"; no such PASS on `head` is "unreviewed".
 */
export function reviewFactsOf(records: readonly ReviewRecord[], head: string, revised: boolean, sentBack: boolean): ReviewFacts {
  const code = records.filter((r) => r.kind !== "plan");
  if (revised || sentBack || code.at(-1)?.verdict === "fail") return "wip";
  if (head === "") return "unreviewed";
  const at = code.findLastIndex((r) => r.verdict === "pass" && r.occasion === "pre-pr" && r.head === head);
  if (at < 0) return "unreviewed";
  return code.slice(at + 1).some((r) => r.verdict === "fail") ? "wip" : "ok";
}

/**
 * The review facts of one PR's own head (the wiring of the PR watch, index.ts): only the records of that head count, the session-wide revision flag does not,
 * and a head in `sentBackHeads` (planstate.ts sentBackMark) is work in progress until a `[pre-pr]` PASS on that head clears it.
 */
export function reviewFactsForHead(records: readonly ReviewRecord[], head: string, sentBackHeads: readonly string[]): ReviewFacts {
  return reviewFactsOf(records.filter((r) => r.head === head), head, false, head !== "" && sentBackHeads.includes(head));
}

export interface RuleInput {
  facts: ReviewFacts;
  /** `green`: every gating check finished green, or no checks confirmed; `red`: a settled failure; else `running`. */
  checks: "green" | "red" | "running";
  /** The host says mergeable. */
  mergeable: boolean;
  /** The forge's merge state, lowercase; "" when not reported. */
  mergeState: string;
  draft: boolean;
}

/** Merge states that keep a PR from leaving draft; `behind`, `blocked` and `draft` do not (a draft is blocked by definition; a PR behind its base can still be reviewed). */
const HOLDS_DRAFT = new Set(["dirty", "unknown"]);

export interface LabelInput {
  facts: ReviewFacts;
  checks: "green" | "red" | "running";
  /** The host's mergeable value as reported. */
  mergeable: "mergeable" | "conflicting" | "unknown";
  /** The forge's merge state, lowercase; "" when not reported. */
  mergeState: string;
  draft: boolean;
  /** The host's review decision (`approved`, `changes_requested`, `review_required`); absent: the host gave none, no effect. */
  reviewDecision?: string;
  /** Open review threads on the PR; absent or false: none (or unknown). An open thread keeps the label off. */
  threadsOpen?: boolean;
}

/**
 * The ready label's target: true (on), false (off), null (no change). Off: head not reviewed or sent back, draft, failing checks, conflict, changes requested.
 * No change: checks running, mergeable or merge state unknown, behind (they pass by themselves or have their own line). Else on; `blocked` counts as on
 * (a PR that waits for a required review is the one to look at). Always needs the review facts, whatever ceremony.reviewBeforePr says.
 */
export function labelTarget(i: LabelInput): boolean | null {
  if (i.facts !== "ok" || i.draft || i.mergeState === "draft" || i.checks === "red") return false;
  if (i.mergeable === "conflicting" || i.mergeState === "dirty" || i.reviewDecision === "changes_requested") return false;
  if (i.checks === "running" || i.mergeable !== "mergeable" || i.mergeState === "unknown" || i.mergeState === "behind") return null;
  return i.threadsOpen !== true;
}

/**
 * The result and the draft target. `draft` is the target: true (go back to draft), false (leave draft), null (no change). A PR goes back to draft only on
 * `wip` or `unreviewed`, never because checks run or fail; with the review facts ok it leaves draft while checks still run (a `[pre-pr]` PASS stands on the head),
 * behind its base too, but not while it conflicts (not mergeable, dirty) or its merge state is unknown, and not on red checks (no change).
 */
export function readiness(i: RuleInput): { result: Readiness; draft: boolean | null } {
  if (i.facts === "wip") return { result: "wip", draft: true };
  if (i.facts === "unreviewed") return { result: "unreviewed", draft: true };
  if (i.checks === "red") return { result: "red", draft: null };
  if (!i.mergeable || HOLDS_DRAFT.has(i.mergeState)) return { result: "running", draft: null };
  if (i.checks === "running" || i.draft || i.mergeState === "behind" || i.mergeState === "blocked" || i.mergeState === "draft") return { result: "running", draft: false };
  return { result: "ready", draft: false };
}
