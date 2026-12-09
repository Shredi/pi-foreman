// The one cleaning of text that comes from outside a share (plan sharing): used by the share server for what people type, by the delivery
// message for what the model reads, and by the client for what another machine sends. Before, three sets of characters drifted apart.

// the parts are joined at run time: the linter flags a class that holds combining characters (U+034F, variation selectors), and listing them is the point
/** Controls (C0 without TAB and LF, DEL, C1), line and paragraph separators, every Unicode format character (zero-width, bidi, soft hyphen, BOM, ALM, U+2060-206F, tag characters), variation selectors, the combining grapheme joiner and the Hangul fillers: invisible or reordering characters that can hide text from a reader. */
const HIDDEN_PARTS = ["\u0000-\u0008", "\u000b-\u001f", "\u007f-\u009f", "\u034f", "\u2060-\u206f", "\ufff0-\ufff8", "\u{e0000}-\u{e0fff}", "\u115f", "\u1160", "\u180b-\u180d", "\u180f", "\u2028", "\u2029", "\u3164", "\ufe00-\ufe0f", "\uffa0", "\ud800-\udfff"];
const HIDDEN = new RegExp(`[${HIDDEN_PARTS.join("")}]|\\p{Cf}`, "gu");

export interface CleanOptions {
  /** What happens to carriage return, newline and tab: `remove` (names), `space` (a run becomes one space; the default), `keep` (CRLF and CR become LF; LF and TAB stay). */
  newlines?: "remove" | "space" | "keep";
}

/** Outside text made safe: hidden characters removed, line breaks as `newlines` says, trimmed, cut at `max` code points. Anything that is not a string gives "". */
export function cleanOutsideText(value: unknown, max: number, opts: CleanOptions = {}): string {
  if (typeof value !== "string") return "";
  const mode = opts.newlines ?? "space";
  const src = mode === "keep" ? value.replace(/\r\n?/g, "\n") : value;
  let out = "";
  for (const part of src.split(/([\r\n\t]+)/)) {
    if (/^[\r\n\t]+$/.test(part)) out += mode === "keep" ? part : mode === "space" ? " " : "";
    else out += part.replace(HIDDEN, "");
  }
  return Array.from(out.trim()).slice(0, max).join("").trim();
}
