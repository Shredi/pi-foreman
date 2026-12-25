// The owner-pane dialog of the gate (r79 plan 7) and the texts of the child / headless denials. No model is involved in any of it.
//
// askOwner(): three options (allow once, deny with comment, deny and stop), the full command in the title (Pi's selector title
// is a wrapping text without scrolling, so a command above SHOW_ALL_LINES lines shows its first HEAD_LINES and last TAIL_LINES, a line over
// LINE_MAX_CHARS shows its start and end, and a trace file `<state>/gate-ask-<n>.txt` holds all of it), every dialog opened whatever the presence state with a signal of its own that follows only
// the call's abort signal and the session shutdown (a dialog closed that way is `aborted`, never an answer), a dismissed dialog denies. Nothing is
// remembered: there are no rule lists to remember into.
import * as fs from "node:fs";
import * as path from "node:path";
import type { PresenceLike, WaitTimers } from "./presencewait.ts";
import { customSelect, dialogStyle } from "./ownerdialog.ts";
import type { DialogParts } from "./ownerdialog.ts";
import type { GateAnswer, GateKind, GateLayer } from "./gatelog.ts";
import type { JudgeLimitRule } from "./judgelimit.ts";
import type { GateRoots } from "./pathrules.ts";

/** What the dialog step needs of one gated call (index.ts tool_call). */
export interface DialogCall {
  kind: GateKind;
  role: string;
  tool: string;
  input: unknown;
  payload: string;
  /** The owner dialog's cause line: `danger-<name>: <reason>`, `<floor rule>: <reason>`, `self-modification <rule>: <reason>`, a protected-target line. */
  cause: string;
  /** A child `test_run` call's check deadline (epoch ms): the child's wait for the parent (the chain and the ask) ends with it. */
  deadlineAt?: number;
  classifierReason?: string;
  /** The `danger-*` name, when the dialog opened for a judge-first call. */
  dangerName?: string;
  limitRule?: JudgeLimitRule;
  segments?: import("./shellast.ts").ShellSegment[];
  roots?: GateRoots;
  allowed: (rule: string, layer: GateLayer, label: string, folder?: boolean, reason?: string, answer?: GateAnswer) => undefined;
  denied: (rule: string, layer: GateLayer, reason: string, answer?: GateAnswer) => { block: true; reason: string };
}

export const DIALOG_OPTIONS = ["allow once", "deny with comment", "deny and stop"] as const;
export type DialogOption = (typeof DIALOG_OPTIONS)[number];
export const DEFAULT_ASK_TIMEOUT_MS = 15 * 60 * 1000;
export const SHOW_ALL_LINES = 12;
export const HEAD_LINES = 8;
export const TAIL_LINES = 3;
export const LINE_MAX_CHARS = 300;
export const LINE_HEAD_CHARS = 200;
export const LINE_TAIL_CHARS = 80;

/** Leading texts of every gate deny (floors, rules, whitelist, dialog answers, judge and protected-target refusals, self-modification, handler failure); the ledger trace reads them. */
export const GATE_DENY_PREFIXES = [
  "pi-foreman: denied",
  "pi-foreman: refused:",
  "pi-foreman: policy ",
  "pi-foreman: the permission review is unreachable",
  "pi-foreman: the permission gate failed",
  "pi-foreman: self-modification rule",
] as const;

export const userDeny = (typed: string): string => (typed.trim() ? `pi-foreman: denied by the user: ${typed.trim()}` : "pi-foreman: denied by the user.");
export const STOP_TEXT = "pi-foreman: denied by the user, who asked you to stop. Do not retry or work around this; stop and ask the user what to do next.";

/** The sessions whose owner answered "deny and stop", until the next user prompt, and how often each did. */
export class OwnerStops {
  private readonly stopped = new Set<string>();
  private readonly counts = new Map<string, number>();
  stop(session: string): void {
    this.stopped.add(session);
    this.counts.set(session, (this.counts.get(session) ?? 0) + 1);
  }
  /** A new user prompt: later calls are decided as usual again; a call that waited while the stop came stays refused (its `watch`). */
  prompt(session: string): void {
    this.stopped.delete(session);
  }
  /** Taken when a call starts: tells whether that call must stop, because a stop was set at its start or came since, also when a new prompt followed it. */
  watch(session: string | undefined): () => boolean {
    if (session === undefined) return () => false;
    if (this.stopped.has(session)) return () => true;
    const before = this.counts.get(session);
    return () => this.stopped.has(session) || this.counts.get(session) !== before;
  }
}

/** Trace label for a core-guard ask, from the translated block reason (undefined = approved). */
export function askOutcome(isChild: boolean, reason: string | undefined): string {
  if (reason === undefined) return "approved";
  if (isChild) return "child";
  if (reason.startsWith("Denied by the user.")) return "denied";
  return "no-ui";
}

// ------------------------------------------------------------------ the owner dialog

export interface OwnerAsk {
  tool: string;
  /** The full command (heredoc bodies included) or the path / JSON payload. */
  payload: string;
  cwd: string;
  /** `danger-<name>: <reason>`, `self-modification <rule>`, `<floor rule>: <reason>`. */
  cause: string;
  /** The judge's reason when it did not clear the call. */
  classifierReason?: string;
  /** A child's ask shown in its parent's pane. */
  child?: { role: string; run: string };
}

/** The slice of Pi's `ctx.ui` the dialog uses. */
export interface OwnerUI {
  select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  /** Present in Pi's own ui; with `theme` and mode `tui` the dialog is drawn through it, fitted to the pane. */
  custom?: unknown;
  theme?: unknown;
}

export interface OwnerDeps {
  ui: OwnerUI;
  /** Pi's run mode (`ctx.mode`): only `tui` draws the dialog through `ui.custom`; else (rpc, none) the plain `select`. */
  mode?: string;
  presence?: PresenceLike;
  /** `presence.enabled`; false skips the probe and the watchdog. */
  presenceEnabled?: boolean;
  presenceTimers?: WaitTimers;
  presenceIntervalMs?: number;
  /** The call's abort signal and the session shutdown: the dialog closes without an answer (`aborted`). Presence never closes a dialog. */
  signal?: AbortSignal;
  /** `<agentDir>/pi-foreman/state`: where the full text of a long command is kept. */
  stateDir?: string;
}

export type OwnerAnswer =
  | { allow: true; how: "once"; notes: string[] }
  | { allow: false; how: "comment" | "stop" | "dismissed" | "cancelled" | "away" | "aborted"; reason: string };

/** Control characters other than newline and tab are shown as `?` (nothing a command carries may drive the terminal). */
const printable = (s: string): string => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "?");

/** The next free `gate-ask-<n>.txt` number of the state dir. */
function nextTraceN(dir: string): number {
  let n = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = /^gate-ask-(\d+)\.txt$/.exec(f);
      if (m) n = Math.max(n, Number(m[1]));
    }
  } catch {
    // no dir yet
  }
  return n + 1;
}

/** The next free trace file path of the state dir. */
const nextTraceFile = (dir: string): string => path.join(dir, `gate-ask-${nextTraceN(dir)}.txt`);

/** Write the full text to `file` (created exclusively; a name taken meanwhile moves to the next number); its path, or undefined when the write failed. */
function writeTrace(payload: string, stateDir: string, file: string): string | undefined {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    let target = file;
    for (let tries = 0; ; tries++) {
      try {
        fs.writeFileSync(target, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
        return target;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST" || tries >= 1000) throw e;
        target = nextTraceFile(stateDir);
      }
    }
  } catch {
    return undefined;
  }
}

/** A line over LINE_MAX_CHARS shown as its first LINE_HEAD_CHARS and last LINE_TAIL_CHARS characters around the count of what is hidden. */
function clipLine(line: string): { text: string; cut: boolean } {
  const chars = Array.from(line);
  if (chars.length <= LINE_MAX_CHARS) return { text: line, cut: false };
  const omitted = chars.length - LINE_HEAD_CHARS - LINE_TAIL_CHARS;
  return { text: `${chars.slice(0, LINE_HEAD_CHARS).join("")}… [${omitted} characters omitted] …${chars.slice(-LINE_TAIL_CHARS).join("")}`, cut: true };
}

/** The command as the title shows it: all of it up to SHOW_ALL_LINES lines, else head, an omission line and tail; a line over LINE_MAX_CHARS is clipped. When anything is cut and a stateDir is set, the full text goes to a trace file the display names; a failed write leaves the cap without the file. */
export function commandDisplay(payload: string, stateDir?: string): { text: string; file?: string; note?: string } {
  // trailing newlines / whitespace-only lines are not command: they must not push the last real line into the omitted middle (a whitespace-only payload stays as it is)
  // (linear: a regex over a long run of blank lines is quadratic)
  const rawLines = payload.split("\n");
  const blankLine = (l: string): boolean => { for (let i = 0; i < l.length; i++) if (l[i] !== " " && l[i] !== "\t" && l[i] !== "\r") return false; return true; };
  let end = rawLines.length;
  while (end > 1 && blankLine(rawLines[end - 1])) end--;
  const trimmedLines = rawLines.slice(0, end);
  const all = trimmedLines.join("\n").trim() === "" ? rawLines : trimmedLines;
  const linesCut = all.length > SHOW_ALL_LINES;
  const kept = linesCut ? [...all.slice(0, HEAD_LINES), ...all.slice(-TAIL_LINES)] : all;
  const clipped = kept.map(clipLine);
  const charsCut = clipped.some((l) => l.cut);
  if (!linesCut && !charsCut) return { text: printable(payload) };
  const file = stateDir ? writeTrace(payload, stateDir, nextTraceFile(stateDir)) : undefined;
  const lines = clipped.map((l) => l.text);
  let note: string | undefined;
  if (linesCut) {
    const omitted = all.length - HEAD_LINES - TAIL_LINES;
    lines.splice(HEAD_LINES, 0, file ? `... [${omitted} lines omitted; the full text is in ${file}]` : `... [${omitted} lines omitted]`);
  } else if (file) {
    note = `... [the full text is in ${file}]`;
    lines.push(note);
  }
  return { text: printable(lines.join("\n")), file, ...(note ? { note: printable(note) } : {}) };
}

/** The lines above the command: the question line first. */
function ownerHeader(a: OwnerAsk): string[] {
  return [
    `pi-foreman: ${a.tool} asks`,
    ...(a.child ? [`from the ${a.child.role} (run ${a.child.run})`] : []),
    `cause: ${printable(a.cause)}`,
    ...(a.classifierReason ? [`classifier: ${printable(a.classifierReason)}`] : []),
    `cwd: ${printable(a.cwd)}`,
  ];
}

export function ownerTitle(a: OwnerAsk, command: string): string {
  return [...ownerHeader(a), "", command].join("\n");
}

export const DIALOG_ABORTED_TEXT = "pi-foreman: the permission dialog was closed without an answer (the call was aborted or the session ended).";

/** Ask the owner. Never throws for a dismissed dialog. The dialog opens whatever the presence state and stays open until the owner answers, the call is aborted or the session shuts down. */
export async function askOwner(a: OwnerAsk, d: OwnerDeps): Promise<OwnerAnswer> {
  const aborted: OwnerAnswer = { allow: false, how: "aborted", reason: DIALOG_ABORTED_TEXT };
  if (d.signal?.aborted) return aborted;
  const shown = commandDisplay(a.payload, d.stateDir);
  const title = ownerTitle(a, shown.text);
  const own = new AbortController();
  const follow = (): void => own.abort();
  d.signal?.addEventListener("abort", follow, { once: true });
  try {
    const value = await dialog(d, title, own.signal, a, shown);
    return own.signal.aborted ? aborted : value;
  } finally {
    d.signal?.removeEventListener("abort", follow);
  }
}

/** The title as the selector's blocks: the lines above the command are the detail (cut first, from their end); the command is the tail (cut last, from its head, so its end stays). A cut command is in a trace file: the one of commandDisplay, else one written when the fit hides a line. */
function askParts(a: OwnerAsk, shown: { text: string; file?: string; note?: string }, payload: string, stateDir?: string): DialogParts {
  let tailFile: DialogParts["tailFile"];
  if (shown.file) tailFile = { path: shown.file, write: () => true };
  else if (stateDir) {
    // the path is named when the file is written (a number taken by a concurrent ask is skipped)
    const tf: { path: string; write(): boolean } = {
      path: nextTraceFile(stateDir),
      write: () => {
        if (done === undefined) {
          const w = writeTrace(payload, stateDir, tf.path);
          if (w) tf.path = w;
          done = w !== undefined;
        }
        return done;
      },
    };
    let done: boolean | undefined;
    tailFile = tf;
  }
  // the note naming the trace file of a clipped line is the first tail line: the fit cuts the tail from its head, so the real end of the command stays and the marker names the file when the note goes
  const shownLines = shown.text.split("\n");
  const noteAt = shownLines.length - 1;
  const note = shown.note !== undefined && shownLines[noteAt] === shown.note ? shown.note : undefined;
  const cmdLines = note ? [note, ...shownLines.slice(0, noteAt)] : shownLines;
  return { summary: [], facts: [], links: [], detail: ownerHeader(a).slice(1), tail: ["", ...cmdLines], answers: [], ...(tailFile ? { tailFile } : {}), what: "full command" };
}

async function dialog(d: OwnerDeps, title: string, signal: AbortSignal, a: OwnerAsk, shown: { text: string; file?: string; note?: string }): Promise<OwnerAnswer> {
  const { ui } = d;
  // the TUI draws the same title through the fitting selector (the options, their order and the preselection are the same); rpc and no `custom` keep `select`
  const choice = dialogStyle(ui as never, d.mode)
    ? await customSelect(ui as never, ownerHeader(a)[0], askParts(a, shown, a.payload, d.stateDir), [...DIALOG_OPTIONS], "question", signal)
    : await ui.select(title, [...DIALOG_OPTIONS], { signal });
  if (choice === "allow once") return { allow: true, how: "once", notes: [] };
  if (choice === "deny with comment") {
    const typed = (await ui.input("pi-foreman: reason for the deny (shown to the agent)", "", { signal })) ?? "";
    return { allow: false, how: "comment", reason: userDeny(typed) };
  }
  if (choice === "deny and stop") return { allow: false, how: "stop", reason: STOP_TEXT };
  return { allow: false, how: "dismissed", reason: userDeny("the dialog was dismissed") };
}
