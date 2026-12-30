// Calm view, pure part (no Pi import, so Node type stripping can load it). It decides what folds and what the one-line text says.
// Calm view changes drawing only: the model reads the same messages and tool results in both views (docs/sessions.md#calm-view).

/** The session entry that keeps the switch. The last valid one of the branch wins. */
export const CALM_ENTRY = "pi-foreman-calm-view";
/** The extension event bus channel for pi-intercom (fork hook): `{ on }`. */
export const CALM_EVENT = "intercom:calm-view";
/** The start option: `pi --calm`. */
export const CALM_FLAG = "calm";

/** Tool rows that fold. Intercom rows fold in the pi-intercom fork through CALM_EVENT, not here. */
export const FOLD_TOOLS: readonly string[] = ["write", "edit"];

/** Message types that may fold (an allowlist: any other type keeps its normal look). `foreman_wake` folds only by its kinds. */
export const FOLD_MESSAGES: readonly string[] = [
  "foreman_wait_note",
  "foreman_wake",
  "pi-foreman-panel",
  "pi-foreman-steward",
  "pi-foreman-review-reminder",
  "pi-foreman-remote-notice",
  "pi-foreman-remote-receipt",
  "pi-foreman-restart",
  "pi-foreman-ask-answered",
  "pi-foreman-readonly-state",
  "pi-foreman-start-note",
  "foreman_close",
];

/** Wake kinds that fold: waits on timers, files, pids and child sessions. `ci`, `pressure`, `session_open`, `script` never fold. */
export const FOLD_WAKE_KINDS: readonly string[] = ["timer", "file", "pid", "child"];

/** Tools that never fold (pinned by test). Only FOLD_TOOLS ever fold; this list documents the asks and refusals. */
export const NEVER_FOLD_TOOLS: readonly string[] = [
  "ask_user_question",
  "contact_supervisor",
  "foreman_checkpoint",
  "foreman_script",
  "plan_mode_question",
  "plan_mode_complete",
];

/** Message types that never fold (pinned by test): asks, dialogs, refusals, errors, failed checks, shared plans and the rest of pi-foreman's notices. */
export const NEVER_FOLD_MESSAGES: readonly string[] = [
  "pi-foreman-pr",
  "pi-foreman-test-runs-stopped",
  "pi-foreman-blocked",
  "pi-foreman-ask-open",
  "pi-foreman-child-blocked",
  "pi-foreman-open-dialog",
  "pi-foreman-stop-gate",
  "pi-foreman-ceremony-incomplete",
  "pi-foreman-ceremony-gate",
  "pi-foreman-ledger-tier",
  "pi-foreman-parts-not-done",
  "pi-foreman-content-stop",
  "pi-foreman-claim-check-note",
  "pi-foreman-review-loop",
  "pi-foreman-review-record-rejected",
  "pi-foreman-plan-review-lost",
  "pi-foreman-steward-text",
  "pi-foreman-share",
];

/** `details.kinds` of a wake message: folds only when it is a non-empty list whose every kind is in FOLD_WAKE_KINDS. A form without kinds (lost waits, unreadable timer file, runtime notices) never folds. */
export function wakeFolds(details: unknown): boolean {
  const kinds = (details as { kinds?: unknown } | null | undefined)?.kinds;
  return Array.isArray(kinds) && kinds.length > 0 && kinds.every((k) => typeof k === "string" && FOLD_WAKE_KINDS.includes(k));
}

/** True when a message of this type and details draws one line in calm view. */
export function foldsMessage(customType: unknown, details: unknown): boolean {
  if (customType === "foreman_wait_note") return true;
  if (customType === "foreman_wake") return wakeFolds(details);
  return typeof customType === "string" && FOLD_MESSAGES.includes(customType);
}

/** Text of a custom message: a string, or the text parts of a content array. */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: string; text: string } => !!c && typeof c === "object" && (c as { type?: unknown }).type === "text" && typeof (c as { text?: unknown }).text === "string")
    .map((c) => c.text)
    .join("\n");
}

/** The first non-empty line of a text, trimmed. */
export function firstLine(text: string): string {
  return text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
}

/** One line for a folded message: `▸ <label> · <first line>`; the width clip happens in the renderer. */
export function messageLine(customType: string, content: unknown): string {
  const label = customType === "foreman_wait_note" ? "wait" : customType === "foreman_wake" ? "wake" : customType.replace(/^pi-foreman-/, "").replace(/^foreman_/, "");
  return `▸ ${label} · ${firstLine(messageText(content))}`;
}

/** One line for a folded tool row: `· <tool> <path>` (the file name of a write or edit). */
export function toolLine(name: string, args: unknown): string {
  const path = (args as { path?: unknown } | null | undefined)?.path;
  return typeof path === "string" && path.length > 0 ? `· ${name} ${path}` : `· ${name}`;
}

/** The last valid calm entry of a session branch, or null when there is none. A malformed entry counts as absent. */
export function latestCalm(entries: readonly unknown[]): boolean | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i] as { type?: unknown; customType?: unknown; data?: { on?: unknown } | null } | null;
    if (!e || e.type !== "custom" || e.customType !== CALM_ENTRY) continue;
    if (typeof e.data?.on === "boolean") return e.data.on;
  }
  return null;
}
