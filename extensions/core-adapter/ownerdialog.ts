// The shared look of the owner dialogs (plan checkpoint, session open, owner script, protect): one plain question line, the
// few facts that matter, detail in grey, locations as OSC 8 links with a plain path line below, and one line that says what each
// answer does. In the TUI the dialog is Pi's own ExtensionSelectorComponent through `ui.custom`: the question is its title,
// the body its description, and the blocked status carries the plain question (a styled title in `select` leaks escape codes
// into it). Elsewhere (rpc, no theme, no `custom`) the same text is drawn without styling. The answers, their order and the
// preselection are the caller's: this module only draws and returns what the owner picked.
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import { ExtensionSelectorComponent } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";

type Ui = ExtensionContext["ui"];

/** The parts of Pi's theme the dialog uses. */
export interface DialogTheme {
  fg(token: string, text: string): string;
  underline?(text: string): string;
}

/** `links` kind: `page` is a page the harness wrote; `text` is a brief, linked only when its real path ends in .md or .txt. */
export interface DialogLink {
  label: string;
  path: string;
  text: string;
  kind: "page" | "text";
  /** A served URL (page server) the link opens instead of the file URL; the dim path line stays the file path. */
  url?: string;
}

export interface DialogSpec {
  /** The question: one plain line, also the blocked label. */
  ask: string;
  summary?: string;
  facts?: [label: string, value: string][];
  links?: DialogLink[];
  detail?: string[];
  /** One line that says what each answer does, in the order of the answers. */
  answers?: string;
}

/** null = no styling (plain text); else the theme and whether the terminal draws OSC 8 links. */
export interface DialogStyle {
  theme: DialogTheme;
  links: boolean;
}

const isFormatChar = (c: number): boolean => c === 0x061c || (c >= 0x200b && c <= 0x200f) || c === 0x2028 || c === 0x2029 || c === 0xfeff || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);

/** Characters that draw blank though they are not whitespace: Braille blank and the Hangul fillers (the fillers are Default_Ignorable, so they turn into a space before the invisible strip). */
const FILLERS = /[\u{2800}\u{3164}\u{115f}\u{1160}\u{ffa0}]/gu;
/** Characters that draw nothing: Default_Ignorable (soft hyphen, joiners, invisible operators, variation selectors, tags, interlinear anchors, ...), format, private-use and unassigned code points. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}\p{Cn}]/gu;
/** The marker sign of the real answers line (black right-pointing small triangle); cleaned text never holds one. */
const ANSWERS_SIGN = String.fromCodePoint(0x25b8);
/** Whole sign blocks that could pass for the marker: Arrows, some Math Operators (triangles), Misc Technical, Box Drawing / Block Elements / Geometric Shapes, Dingbat arrows, Supplemental Arrows-A and -B, Misc Symbols and Arrows, Geometric Shapes Extended and Supplemental Arrows-C, plus bullet and angle quotation look-alikes. */
const SIGN_LIKE = /[\u{2190}-\u{21ff}\u{22b2}-\u{22b5}\u{2300}-\u{23ff}\u{2500}-\u{25ff}\u{2794}-\u{27bf}\u{27f0}-\u{27ff}\u{2900}-\u{297f}\u{2b00}-\u{2bff}\u{1f780}-\u{1f8ff}\u{2023}\u{1405}\u{ff1e}\u{203a}\u{bb}]/gu;
/** Whitespace plus the characters that draw blank. */
const BLANK_RUN = /[\s\p{Zs}\p{Zl}\p{Zp}\u{2800}\u{3164}\u{115f}\u{1160}\u{ffa0}]+/gu;

/** Every caller- or model-provided string: escape sequences, control characters and bidi/format characters out, one line. */
export function cleanDialogText(s: string): string {
  return String(s)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/[^ -~]/g, (ch) => (isFormatChar(ch.charCodeAt(0)) ? " " : ch))
    .replace(FILLERS, " ")
    .replace(INVISIBLE, "")
    .replace(SIGN_LIKE, "")
    // blank-looking characters and long runs of spaces become one space; a run of up to three plain spaces is the dialogs' own separator
    .replace(BLANK_RUN, (run) => (run.length > 3 || /[^ ]/.test(run) ? " " : run))
    .trim();
}

/** The file URL of a path; `windows` is a parameter so a test covers Windows paths on any runner. */
export function fileUrl(p: string, windows: boolean = process.platform === "win32"): string {
  return pathToFileURL(p, { windows }).href;
}

/** The link rule: a served `url` when set; else a `page` always; a `text` file only when its real path ends in .md or .txt. Scripts are never passed as links. */
function linkUrl(l: DialogLink, windows: boolean): string | null {
  return l.url ?? fileLinkUrl(l, windows);
}

function fileLinkUrl(l: DialogLink, windows: boolean): string | null {
  if (l.kind === "page") return fileUrl(l.path, windows);
  let real = l.path;
  try {
    real = fs.realpathSync(l.path);
  } catch {
    return null;
  }
  return /\.(md|txt)$/i.test(real) ? fileUrl(real, windows) : null;
}

/** The body of a dialog in its blocks (each block holds its own blank separator lines); `link` is the first link's served URL or path, for the cut marker. */
export interface DialogParts {
  summary: string[];
  facts: string[];
  links: string[];
  detail: string[];
  /** Lines kept to the last: they are cut after everything else, from their head (the end of a command is what the owner must read). Drawn after the detail, before the answers. */
  tail?: string[];
  /** Where the full text of `tail` is: `write` is called when the fit hides a tail line and says whether the file exists. */
  tailFile?: { path: string; write(): boolean };
  answers: string[];
  link?: string;
  /** What the cut marker calls the whole text: "full plan" (default) or e.g. "full text". */
  what?: string;
}

/** The question and the body in blocks (styled when `style` is given). The answers block is last. */
export function ownerDialogParts(spec: DialogSpec, style: DialogStyle | null, windows: boolean = process.platform === "win32"): { ask: string; parts: DialogParts } {
  const t = style?.theme;
  const fg = (tok: string, s: string): string => (t ? t.fg(tok, s) : s);
  const parts: DialogParts = { summary: [], facts: [], links: [], detail: [], answers: [] };
  if (spec.summary) parts.summary.push(fg("text", cleanDialogText(spec.summary)));
  if (spec.facts?.length) {
    parts.facts.push("");
    const w = Math.max(...spec.facts.map(([l]) => cleanDialogText(l).length));
    for (const [l, v] of spec.facts) parts.facts.push(`  ${fg("muted", `${cleanDialogText(l)}:`.padEnd(w + 1))}  ${fg("text", cleanDialogText(v))}`);
  }
  const out = parts.links;
  for (const l of spec.links ?? []) {
    const url = linkUrl(l, windows);
    if (parts.link === undefined) parts.link = cleanDialogText(l.url ?? l.path);
    // under a drawn (clickable) served link the dim line stays the file link of today; with no clickable link the served URL is the text to copy
    const shown = cleanDialogText(l.url && url && style?.links ? (fileLinkUrl(l, windows) ?? l.path) : (url ?? l.path));
    const label = cleanDialogText(l.label);
    out.push("");
    if (url && style?.links) {
      const link = hyperlink(cleanDialogText(l.text), url);
      out.push(`  ${fg("muted", `${label}:`)}  ${fg("mdLink", t?.underline ? t.underline(link) : link)}`);
      out.push(`  ${fg("dim", shown)}`);
    } else {
      out.push(`  ${fg("muted", `${label}:`)}`);
      out.push(`  ${t ? fg("dim", shown) : shown}`);
    }
  }
  if (spec.detail?.length) {
    parts.detail.push("");
    for (const x of spec.detail) parts.detail.push(`  ${fg("dim", cleanDialogText(x))}`);
  }
  if (spec.answers) {
    parts.answers.push("");
    parts.answers.push(fg("warning", `${ANSWERS_SIGN} ${cleanDialogText(spec.answers)}`));
  }
  return { ask: cleanDialogText(spec.ask), parts };
}

/** The body lines of the parts, in order. */
const partsLines = (p: DialogParts): string[] => [...p.summary, ...p.facts, ...p.links, ...p.detail, ...(p.tail ?? []), ...p.answers];

/** The question and the body (styled when `style` is given). The answers line is last. */
export function ownerDialog(spec: DialogSpec, style: DialogStyle | null, windows: boolean = process.platform === "win32"): { ask: string; body: string } {
  const { ask, parts } = ownerDialogParts(spec, style, windows);
  return { ask, body: partsLines(parts).join("\n") };
}

/** Pi's description Text pads one column each side (less in a very narrow pane); the wrap width of a body line. */
const contentWidthOf = (width: number): number => Math.max(1, width - 2 * Math.min(1, Math.max(0, Math.floor((width - 1) / 2))));
/** The rows a body line takes at `width` (an empty line is one row). */
const rowsOfLine = (line: string, width: number): number => Math.max(1, wrapTextWithAnsi(line.replace(/\t/g, "   "), contentWidthOf(width)).length);
const rowsOf = (lines: string[], width: number): number => lines.reduce((n, l) => n + rowsOfLine(l, width), 0);

const isNonBlank = (l: string): boolean => l.trim() !== "";
/** A block's title: a short line of its own, with no colon and no sentence end (ownerSummary's "Summary"). */
const isHeadingLine = (l: string): boolean => {
  const t = l.trim();
  return t.length > 0 && t.length <= 40 && !/[:.!?;,]/.test(t);
};

/** The lines that fit `avail` rows: a cut block whose visible part would end with only its heading line drops that line, when real text can take its place. */
function takeRows(lines: string[], avail: number, width: number): { lines: string[]; rows: number; full: number } {
  const plain = takeRowsPlain(lines, avail, width);
  if (plain.full >= lines.length) return plain;
  const shown = plain.lines.filter(isNonBlank);
  const h = lines.findIndex(isNonBlank);
  if (shown.length !== 1 || h < 0 || shown[0] !== lines[h] || !isHeadingLine(lines[h])) return plain;
  const next = lines.findIndex((l, i) => i > h && isNonBlank(l));
  if (next < 0) return plain;
  const rest = takeRowsPlain(lines.slice(next), avail, width);
  if (!rest.lines.some(isNonBlank)) return plain;
  return { lines: rest.lines, rows: rest.rows, full: next + rest.full };
}

/** The lines that fit `avail` rows, in order: whole lines, then the first wrapped rows of the line that does not fit; trailing blank lines dropped. */
function takeRowsPlain(lines: string[], avail: number, width: number): { lines: string[]; rows: number; full: number } {
  const kept: string[] = [];
  let used = 0;
  let full = 0;
  for (const line of lines) {
    const r = rowsOfLine(line, width);
    if (used + r <= avail) {
      kept.push(line);
      used += r;
      full += 1;
      continue;
    }
    const room = avail - used;
    if (room > 0) {
      const wrapped = wrapTextWithAnsi(line.replace(/\t/g, "   "), contentWidthOf(width)).slice(0, room);
      kept.push(...wrapped);
      used += wrapped.length;
    }
    break;
  }
  while (kept.length && kept[kept.length - 1].trim() === "") {
    kept.pop();
    used -= 1;
    full = Math.min(full, kept.length);
  }
  return { lines: kept, rows: used, full };
}

/** The last lines that fit `avail` rows (the last wrapped rows of the line that does not fit); leading blank lines dropped. `cut` is true when a non-blank line is hidden or only partly shown. */
function takeTailRows(lines: string[], avail: number, width: number): { lines: string[]; rows: number; full: number; cut: boolean } {
  const kept: string[] = [];
  let used = 0;
  let full = 0;
  let partial = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const r = rowsOfLine(lines[i], width);
    if (used + r <= avail) {
      kept.unshift(lines[i]);
      used += r;
      full += 1;
      continue;
    }
    const room = avail - used;
    // only a line that is the whole tail shows part of its wrapped rows: a cut never starts on an orphan row of a hidden line
    if (room > 0 && used === 0) {
      const wrapped = wrapTextWithAnsi(lines[i].replace(/\t/g, "   "), contentWidthOf(width)).slice(-room);
      kept.unshift(...wrapped);
      used += wrapped.length;
      partial = true;
    }
    break;
  }
  while (kept.length && kept[0].trim() === "") {
    kept.shift();
    used -= 1;
  }
  const hiddenLines = lines.slice(0, lines.length - full);
  return { lines: kept, rows: used, full, cut: partial || hiddenLines.some((l) => l.trim() !== "") };
}

/**
 * The body lines cut to the pane: `rows` is the pane height, `otherRows` everything else the dialog draws (selector chrome, option rows, hint,
 * the reserve for Pi's footer), `width` the render width. A body that fits comes back as it is. Else the cut order is: detail lines from the end,
 * then the summary, then the facts; the answers line stays. A cut without a tail drops the link block (the marker carries the first link's address);
 * a block whose visible part would be only its heading line gives that row to the text. One dim marker line
 * `… N more lines, full plan: <link>` (no link: `… N more lines`) says what was cut. In a pane too small even for those the body is the marker only
 * plus, for a body with a tail (a gate command), the last row of the tail: that floor is kept even when it costs the footer reserve.
 */
export function fitDialogBody(parts: DialogParts, opts: { rows: number; width: number; otherRows: number; dim?: (s: string) => string }): string[] {
  const { width } = opts;
  const all = partsLines(parts);
  const budget = Math.floor(opts.rows) - Math.floor(opts.otherRows);
  const total = rowsOf(all, width);
  if (total <= budget) return all;
  const dim = opts.dim ?? ((s: string): string => s);
  // trailing blank lines of the tail (a command ending in newlines) are neither shown nor counted as hidden; an all-blank tail stays as it is
  const rawTail = parts.tail ?? [];
  let tailEnd = rawTail.length;
  while (tailEnd > 0 && rawTail[tailEnd - 1].trim() === "") tailEnd--;
  const tailSrc = tailEnd > 0 ? rawTail.slice(0, tailEnd) : rawTail;
  const trimmed = rawTail.length - tailSrc.length;
  const what = parts.what ?? "full plan";
  // the marker names the file of the full text only when it exists; a tail cut with no file says so
  const marker = (hidden: number, tailCut: boolean): string => {
    if (tailCut) {
      const ok = parts.tailFile ? parts.tailFile.write() : false;
      const file = ok ? parts.tailFile!.path : parts.link;
      return dim(`… ${hidden} earlier lines${file ? `, ${what}: ${file}` : " (the text is cut, no file holds it)"}`);
    }
    return dim(`… ${hidden} more lines${parts.link ? `, ${what}: ${parts.link}` : ""}`);
  };
  // the widest the marker gets: the tail variant names the trace path
  const sizing = dim(`… ${all.length} earlier lines, ${what}: ${parts.tailFile?.path ?? parts.link ?? ""}`);
  const markerRows = rowsOfLine(sizing, width);
  // a cut without a tail names the first link's address in the marker, so the link block goes and its rows go to the text
  const dropLinks = parts.link !== undefined && !tailSrc.some((l) => l.trim());
  const fixed = rowsOf([...(dropLinks ? [] : parts.links), ...parts.answers], width) + markerRows;
  if (budget < markerRows || fixed > budget) {
    // the floor: the marker is always shown, and a body with a tail keeps the last row of its last line (the end of a command) even when that costs the footer reserve
    if (!tailSrc.some((l) => l.trim())) return [marker(all.length, false)];
    const last = takeTailRows(tailSrc, Math.max(1, budget - markerRows), width);
    return [marker(Math.max(1, all.length - trimmed - last.full), true), ...last.lines];
  }
  let avail = budget - fixed;
  // the tail first (the command), then the rest in the old order
  const tail = takeTailRows(tailSrc, avail, width);
  avail -= tail.rows;
  const facts = takeRows(parts.facts, avail, width);
  avail -= facts.rows;
  const summary = takeRows(parts.summary, avail, width);
  avail -= summary.rows;
  const detail = takeRows(parts.detail, avail, width);
  const hiddenLines =
    parts.summary.length - summary.full + (parts.facts.length - facts.full) + (parts.detail.length - detail.full) + (tail.cut ? tailSrc.length - tail.full : 0);
  const hidden = Math.max(1, hiddenLines);
  return [...summary.lines, ...facts.lines, ...(dropLinks ? [] : parts.links), ...detail.lines, marker(hidden, tail.cut), ...tail.lines, ...parts.answers];
}

/** Rows kept free under the dialog for Pi's own footer (path line, stats line, an extension status line) and the status / widget rows around the editor slot. */
export const FOOTER_RESERVE = 5;

/** The style of this session's dialogs, or null: only the TUI with a theme and a `custom` function is styled; links follow Pi's own terminal detection. */
export function dialogStyle(ui: Ui, mode: string | undefined, hyperlinks: () => boolean = () => getCapabilities().hyperlinks): DialogStyle | null {
  const theme = (ui as { theme?: DialogTheme }).theme;
  if (mode !== "tui" || !theme || typeof theme.fg !== "function" || typeof (ui as { custom?: unknown }).custom !== "function") return null;
  let links = false;
  try {
    links = hyperlinks() === true;
  } catch {
    links = false;
  }
  return { theme, links };
}

/** The selector Pi draws with its description fitted to the pane at every render (a resize refits): the full description is shown whenever it fits. */
class FittedSelector extends ExtensionSelectorComponent {
  private readonly desc: Text | undefined;
  private readonly full: string;
  private readonly tui: { terminal?: { rows?: number } };
  private readonly parts: DialogParts;
  private readonly fg: (tok: string, s: string) => string;
  constructor(ask: string, options: string[], onSelect: (o: string) => void, onCancel: () => void, tui: { terminal?: { rows?: number } }, parts: DialogParts, body: string, fg: (tok: string, s: string) => string, toggleTools?: () => void) {
    super(ask, options, onSelect, onCancel, { tui: tui as never, description: body, ...(toggleTools ? { onToggleToolsExpanded: toggleTools } : {}) });
    this.tui = tui;
    this.parts = parts;
    this.fg = fg;
    // the description is the Text that holds the body (Pi wraps it in its theme colour; found by content, not by position)
    const found = body ? (this as unknown as { children: unknown[] }).children.find((x): x is Text => x instanceof Text && ((x as unknown as { text?: string }).text ?? "").includes(body)) : undefined;
    this.desc = found;
    this.full = (found as unknown as { text?: string } | undefined)?.text ?? "";
  }
  override render(width: number): readonly string[] {
    const rows = this.tui.terminal?.rows;
    if (!this.desc || typeof rows !== "number" || !Number.isFinite(rows) || rows <= 0) return super.render(width);
    this.desc.setText("");
    const other = super.render(width).length + FOOTER_RESERVE;
    const fitted = fitDialogBody(this.parts, { rows, width, otherRows: other, dim: (s) => this.fg("dim", s) });
    const lines = partsLines(this.parts);
    const same = fitted.length === lines.length && fitted.every((l, i) => l === lines[i]);
    this.desc.setText(same ? this.full : fitted.length ? this.fg("text", fitted.join("\n")) : "");
    return super.render(width);
  }
}

/** The selector Pi draws, through `custom`: the options array as given (index 0 preselected), the abort signal and Escape answer undefined. The body is cut to the pane (fitDialogBody). */
export function customSelect(ui: Ui, ask: string, parts: DialogParts, options: string[], kind: "question" | "permission", signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  const body = partsLines(parts).join("\n");
  // Ctrl+O toggles the tool output while the dialog is open, as in Pi's own select
  const toggleTools = typeof ui.setToolsExpanded === "function" && typeof ui.getToolsExpanded === "function" ? (): void => ui.setToolsExpanded(!ui.getToolsExpanded()) : undefined;
  return ui.custom<string | undefined>(
    (tui, theme, _kb, done) => {
      let finished = false;
      const onAbort = (): void => end(undefined);
      const end = (v: string | undefined): void => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        done(v);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      return new FittedSelector(ask, options, (o: string) => end(o), () => end(undefined), tui as never, parts, body, (tok, s) => (theme as unknown as DialogTheme).fg(tok, s), toggleTools);
    },
    { blocked: { kind, message: ask } },
  );
}

/** A select in the owner-dialog shape. The answer is whatever the owner picked (undefined: dismissed or withdrawn). */
export async function shapedSelect(ui: Ui, mode: string | undefined, spec: DialogSpec, options: string[], opts: { signal?: AbortSignal; style?: DialogStyle | null } = {}): Promise<string | undefined> {
  const style = opts.style === undefined ? dialogStyle(ui, mode) : opts.style;
  if (style) {
    const { ask, parts } = ownerDialogParts(spec, style);
    return customSelect(ui, ask, parts, options, "question", opts.signal);
  }
  const { ask, body } = ownerDialog(spec, style);
  const title = body ? `${ask}\n\n${body}` : ask;
  return opts.signal ? ui.select(title, options, { signal: opts.signal }) : ui.select(title, options);
}

/** A Yes/No confirm in the owner-dialog shape: true only for Yes. */
export async function shapedConfirm(ui: Ui, mode: string | undefined, spec: DialogSpec, opts: { signal?: AbortSignal; style?: DialogStyle | null } = {}): Promise<boolean> {
  const style = opts.style === undefined ? dialogStyle(ui, mode) : opts.style;
  if (style) {
    const { ask, parts } = ownerDialogParts(spec, style);
    return (await customSelect(ui, ask, parts, ["Yes", "No"], "permission", opts.signal)) === "Yes";
  }
  const { ask, body } = ownerDialog(spec, style);
  return (opts.signal ? await ui.confirm(ask, body, { signal: opts.signal }) : await ui.confirm(ask, body)) === true;
}
