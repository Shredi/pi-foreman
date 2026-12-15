// Harness bookkeeping for the `ask_user_question` tool, keyed on the tool name and independent of the package that
// registers it (@juicesharp/rpiv-ask-user-question, bundled). An answer to a dialog is never filed as `ruling-<n>.md`.

export const ASK_USER_TOOL = "ask_user_question";

/** Whether a result is an owner answer: not an error, not cancelled (Esc, no UI, invalid questions). */
export function askAnswered(details: unknown, isError: boolean): boolean {
  if (isError) return false;
  const d = (details ?? {}) as { cancelled?: unknown; error?: unknown };
  return d.cancelled === false && (d.error === undefined || d.error === null);
}

/** Whether a result is an owner answer with at least one answered question (an empty `answers` is not). */
export function askAnsweredSome(details: unknown, isError: boolean): boolean {
  if (!askAnswered(details, isError)) return false;
  const answers = ((details ?? {}) as { answers?: unknown }).answers;
  return Array.isArray(answers) && answers.length > 0;
}

/** One answered question with its parts kept apart: the agent wrote `question`; `answer` (chosen labels, typed answer) and `note` are the owner's. */
export type AskAnswerEntry = { question: string; answer: string; note?: string; picked?: string[] };

/**
 * The answers of an answered dialog with question, answer and note as separate fields (the judge labels each by who wrote it). Nothing for a dismissed,
 * cancelled, timed-out or failed dialog. An answered dialog carries `details.decision === "answered"` or the package's `cancelled === false`.
 */
export function askAnswerEntries(details: unknown, isError: boolean): AskAnswerEntry[] {
  const d = (details ?? {}) as { decision?: unknown; answers?: unknown; cancelled?: unknown; error?: unknown };
  if (d.cancelled === true || d.error !== undefined || isError || !(d.decision === "answered" || askAnswered(details, isError)) || !Array.isArray(d.answers)) return [];
  const out: AskAnswerEntry[] = [];
  for (const a of d.answers) {
    if (!a || typeof a !== "object") continue;
    const r = a as { question?: unknown; answer?: unknown; selected?: unknown; notes?: unknown; kind?: unknown };
    // A single-select answer (`kind: "option"`) is an option label the agent wrote, so it counts as picked; typed text stays the owner's.
    const picked = Array.isArray(r.selected) ? r.selected.filter((x): x is string => typeof x === "string") : r.kind === "option" && typeof r.answer === "string" && r.answer ? [r.answer] : [];
    const answer = [...picked, ...(typeof r.answer === "string" && !picked.includes(r.answer) ? [r.answer] : [])].join("; ");
    const note = typeof r.notes === "string" ? r.notes : "";
    if (typeof r.question === "string" && (answer || note)) out.push({ question: r.question, answer, ...(picked.length ? { picked } : {}), ...(note ? { note } : {}) });
  }
  return out;
}
