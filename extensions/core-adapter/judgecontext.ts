// The task text the judge reads as context (docs/permissions.md, "What it sees"): pure helpers. The text is copied into the judge request as quoted data; nothing here
// reads meaning from it (no match on its words), only its length and the harness-written structure around it (an entry kind, the report-back footer of a brief).
import * as fs from "node:fs";
import * as path from "node:path";
import { ledgerLines, ledgerOpenBlocks } from "./ladder.ts";

/** The custom session entry that keeps a helper agent's launch task across a reload or a resume: `{ piSessionId, task }`. Custom entries are not sent to the model. */
export const LAUNCH_TASK_ENTRY = "pi-foreman-launch-task";

/** The launch task is cut to its first `LAUNCH_HEAD` and last `LAUNCH_TAIL` characters: the harness prepends blocks, so the real task may sit late. */
export const LAUNCH_HEAD = 2500;
export const LAUNCH_TAIL = 1500;

/** `text` as the judge gets it: whole up to `LAUNCH_HEAD + LAUNCH_TAIL` characters, else its start and its end with a marker between. */
export function cutTask(text: string): string {
  if (text.length <= LAUNCH_HEAD + LAUNCH_TAIL) return text;
  return `${text.slice(0, LAUNCH_HEAD)}\n[… ${text.length - LAUNCH_HEAD - LAUNCH_TAIL} chars cut …]\n${text.slice(text.length - LAUNCH_TAIL)}`;
}

/** The bound ledger as the judge and the protected check read it: its title, then its open item lines (empty when there is none). */
export function ledgerTaskText(ledgerText: string | null): string {
  if (!ledgerText) return "";
  const title = /^#\s+(.+)$/m.exec(ledgerText)?.[1];
  return [title ?? "", ...ledgerLines(ledgerText, "")].filter(Boolean).join("\n");
}

/** The bound ledger as the judge reads it: its title, then every open item line with the note lines under it (a STOP note on an open item reaches the judge); empty when there is none. `ledgerTaskText` (the protected check) is unchanged. */
export function ledgerJudgeText(ledgerText: string | null): string {
  if (!ledgerText) return "";
  const title = /^#\s+(.+)$/m.exec(ledgerText)?.[1];
  return [title ?? "", ...ledgerOpenBlocks(ledgerText)].filter(Boolean).join("\n");
}

/** The launch task a branch holds for this session: the first `pi-foreman-launch-task` entry with this session's id (an entry a fork copied in carries another id), else null. */
export function restoreLaunchTask(branch: unknown[], piSessionId: string): string | null {
  for (const raw of branch) {
    const e = raw as { type?: unknown; customType?: unknown; data?: unknown } | null;
    if (!e || e.type !== "custom" || e.customType !== LAUNCH_TASK_ENTRY) continue;
    const d = e.data as { piSessionId?: unknown; task?: unknown } | null | undefined;
    if (d && typeof d === "object" && d.piSessionId === piSessionId && typeof d.task === "string" && d.task !== "") return d.task;
  }
  return null;
}

/** The report-back footer `foreman_session.py` appends to an opened brief, local and remote form: the fixed rule and heading line. */
const FOOTER = /\n---\n\n## Report back \(pi-foreman (?:remote )?session `[^`\n]*`\)/g;

/** `brief.md` text without the harness-written footer (the last footer heading on, so the brief's own text stays). */
export function stripBriefFooter(text: string): string {
  let at = -1;
  for (const m of text.matchAll(FOOTER)) at = m.index;
  return (at >= 0 ? text.slice(0, at) : text).trim();
}

/** All briefs of a child session together are at most this many characters (= `LAUNCH_HEAD + LAUNCH_TAIL`, so neither the judge request nor the protected check cuts them again). */
export const BRIEF_BUDGET = LAUNCH_HEAD + LAUNCH_TAIL;
/** The opening brief keeps at least this many of its first characters, and at least `OPEN_TAIL_KEEP` of its last ones, when later briefs compete for the budget. */
const OPEN_KEEP = 1000;
const OPEN_TAIL_KEEP = 400;
/** Longest cut marker `cutHead` and `cutHeadTail` add (a cut count of up to 7 digits; the tail form has one more newline). */
export const OPEN_MARK_MAX = "\n[… 9999999 chars cut …]\n".length;
/** Longest omit line (with its separator): up to 999 later briefs are named `brief-<n>.md`. */
const OMIT_MARK_MAX = "\n\n[… 999 earlier later briefs not shown …]".length;

/** `text` whole when it fits `max`, else its start and its end with a cut marker between; the result is never longer than `max`. */
export function cutTo(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `\n[… ${text.length} chars cut …]\n`.length;
  const rest = max - marker;
  if (rest <= 0) return text.slice(0, Math.max(0, max));
  const head = Math.floor(rest * 0.6);
  const tail = rest - head;
  return `${text.slice(0, head)}\n[… ${text.length - head - tail} chars cut …]\n${text.slice(text.length - tail)}`;
}

/** `text` whole when it fits `max`, else its start with a cut marker after it; the result is never longer than `max`. */
export function cutHead(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `\n[… ${text.length} chars cut …]`.length;
  const keep = Math.max(0, max - marker);
  return `${text.slice(0, keep)}\n[… ${text.length - keep} chars cut …]`.slice(0, Math.max(0, max));
}

/** `text` whole when it fits `max`, else its start, a cut marker and its last `tail` characters; the result is never longer than `max` (with too little room the tail gives way first). */
export function cutHeadTail(text: string, max: number, tail: number): string {
  if (text.length <= max) return text;
  const marker = `\n[… ${text.length} chars cut …]\n`.length;
  const rest = Math.max(0, max - marker);
  const t = Math.min(tail, rest);
  const head = rest - t;
  return `${text.slice(0, head)}\n[… ${text.length - head - t} chars cut …]\n${t ? text.slice(text.length - t) : ""}`.slice(0, Math.max(0, max));
}

/** The opening brief and the later briefs of a handoff dir, footers dropped: `brief.md` (empty when unreadable) and every `brief-<n>.md` (n 1..999, a regular file, no link) in number order, a file without text left out. */
function readBriefFiles(dir: string): { opening: string; later: { name: string; text: string }[] } {
  let opening = "";
  try {
    opening = stripBriefFooter(fs.readFileSync(path.join(dir, "brief.md"), "utf8"));
  } catch {
    /* no opening brief */
  }
  const later: { name: string; text: string }[] = [];
  try {
    const names = fs.readdirSync(dir).filter((n) => /^brief-[1-9][0-9]{0,2}\.md$/.test(n));
    names.sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]));
    for (const name of names) {
      try {
        if (!fs.lstatSync(path.join(dir, name)).isFile()) continue;
        const text = stripBriefFooter(fs.readFileSync(path.join(dir, name), "utf8"));
        if (text) later.push({ name, text });
      } catch {
        /* unreadable: skipped */
      }
    }
  } catch {
    /* no listing */
  }
  return { opening, later };
}

/** The most the whole brief text (`readBriefFull`) holds; a longer one ends with a cut marker. */
export const BRIEF_FULL_CAP = 256 * 1024;

/** The whole brief text of a handoff dir: the opening and every later brief whole, labelled like `readBrief` (`[later brief brief-<n>.md]`), footers dropped, at most `BRIEF_FULL_CAP` characters; null when none is readable. What the judge reads by the name `pi-foreman:brief`. */
export function readBriefFull(handoffDir: string | undefined): string | null {
  const dir = handoffDir?.trim();
  if (!dir || !path.isAbsolute(dir)) return null;
  const { opening, later } = readBriefFiles(dir);
  const text = [...(opening ? [opening] : []), ...later.map((b) => `[later brief ${b.name}]\n${b.text}`)].join("\n\n");
  return text ? cutHead(text, BRIEF_FULL_CAP) : null;
}

/** The brief text of a handoff dir as the judge reads it: the opening `brief.md`, then every later `brief-<n>.md` (n 1..999, a regular file, no link) in number order, newest last,
 * each labelled with its file name, footers dropped; null when none is readable. Only `dir` itself is listed. The whole text is at most `BRIEF_BUDGET` characters: the newest
 * later brief gets the space first (cut when it alone is too long), the opening keeps at least its first 1000 and its last 400 characters (cut in the middle), older later briefs follow newest first while they fit
 * whole (the first misfit and all older ones are left out, a line counts them). With no later brief the result is the opening text unchanged. The text stays data for the judge. */
export function readBrief(handoffDir: string | undefined): string | null {
  const dir = handoffDir?.trim();
  if (!dir || !path.isAbsolute(dir)) return null;
  const { opening, later } = readBriefFiles(dir);
  if (later.length === 0) return opening || null;
  const piece = (b: { name: string; text: string }, text: string) => `[later brief ${b.name}]\n${text}`;
  const reserve = Math.min(OPEN_KEEP + OPEN_TAIL_KEEP, opening.length) + (opening.length > OPEN_KEEP + OPEN_TAIL_KEEP ? OPEN_MARK_MAX : 0);
  const newest = later[later.length - 1];
  const newestHead = piece(newest, "").length + 2;
  const newestPiece = piece(newest, cutTo(newest.text, BRIEF_BUDGET - reserve - OMIT_MARK_MAX - newestHead));
  const kept: string[] = [newestPiece];
  let used = reserve + OMIT_MARK_MAX + newestPiece.length + 2;
  let at = later.length - 2;
  for (; at >= 0; at--) {
    const p = piece(later[at], later[at].text);
    if (used + p.length + 2 > BRIEF_BUDGET) break;
    kept.unshift(p);
    used += p.length + 2;
  }
  const omitted = at + 1;
  const omitLine = omitted > 0 ? `[… ${omitted} earlier later briefs not shown …]` : "";
  const tailParts = omitLine ? [omitLine, ...kept] : kept;
  const tailText = tailParts.join("\n\n");
  const room = BRIEF_BUDGET - tailText.length - (opening ? 2 : 0);
  return opening ? `${cutHeadTail(opening, room, OPEN_TAIL_KEEP)}\n\n${tailText}` : tailText;
}
