// The anchor script of the share frame (plan-sharing D15). `anchorScript` is added to the plan page at serve time (shareserver.ts `realShareDeps`, before the
// last `</body`, next to the zoom script; the stored bytes stay as they are). It lists every `li` in document order, makes each one focusable and clickable
// (keyboard too), and talks to the shell page by `postMessage`:
//   frame -> shell  {type: "pf-share-anchors", anchors: [{quote, occurrence}]}   after load: every li, document order
//                   {type: "pf-share-select", anchor: {quote, occurrence} | null}  a li was activated (null: selection cleared)
//   shell -> frame  {type: "pf-share-highlight", anchors: [{quote, occurrence}]}   the anchors that carry comments (marked, nothing else changes)
// Anchor = `{quote, occurrence}`: `quote` = the element's own text without nested lists, whitespace collapsed, first 300 characters; `occurrence` = index among
// the elements with the same quote, in document order. The server stores the quote the same way (cut at 300). The script makes no request, uses no storage and
// no eval and runs under the frame's CSP (inline script and style only). The pure functions below are the code of the script too (`Function.prototype.toString`),
// so the unit tests exercise what runs in the browser; they must stay self-contained (no outer names but each other).

export const ANCHOR_MARKER = "<!-- pi-foreman:anchors -->";
export const QUOTE_MAX = 300;
export const ANCHORS_MAX = 5000;
export const MSG_ANCHORS = "pf-share-anchors";
export const MSG_SELECT = "pf-share-select";
export const MSG_HIGHLIGHT = "pf-share-highlight";

/** The element's own text (as `textContent` reads it, a space around block children): its text nodes and its children's, never the text of a nested `ul` or `ol`. */
export function ownText(el: any): string {
  let t = "";
  const kids = el.childNodes || [];
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i];
    if (k.nodeType === 3) t += k.data;
    else if (k.nodeType === 1) {
      const n = String(k.tagName).toUpperCase();
      if (n === "UL" || n === "OL") continue;
      const sep = /^(P|DIV|BR|H[1-6]|PRE|BLOCKQUOTE|TABLE|TR|TD|TH|DL|DT|DD|HR|SECTION|FIGURE|FIGCAPTION)$/.test(n) ? " " : "";
      t += sep + ownText(k) + sep;
    }
  }
  return t;
}

/** Whitespace collapsed, trimmed, first 300 characters (UTF-16 units, as the server cuts), no trailing space. */
export function anchorQuote(el: any): string {
  return ownText(el).replace(/\s+/g, " ").trim().slice(0, 300).replace(/\s+$/, "");
}

/** `{quote, occurrence}` for each element, in the order given. */
export function anchorsOf(els: any[]): { quote: string; occurrence: number }[] {
  const seen: Record<string, number> = Object.create(null);
  const out: { quote: string; occurrence: number }[] = [];
  for (let i = 0; i < els.length; i++) {
    const q = anchorQuote(els[i]);
    const o = seen[q] || 0;
    seen[q] = o + 1;
    out.push({ quote: q, occurrence: o });
  }
  return out;
}

/** Whether `a` has the shape of an anchor: a string quote of at most 300 characters and a small non-negative integer occurrence. */
export function isAnchor(a: any): boolean {
  return !!a && typeof a === "object" && typeof a.quote === "string" && a.quote.length <= 300 && typeof a.occurrence === "number" && Math.floor(a.occurrence) === a.occurrence && a.occurrence >= 0 && a.occurrence <= 100000;
}

/** The anchors of a highlight message, or null when `d` is not one (wrong type, not a list, too long, a bad entry). */
export function parseHighlight(d: any): { quote: string; occurrence: number }[] | null {
  if (!d || typeof d !== "object" || d.type !== "pf-share-highlight" || !Array.isArray(d.anchors) || d.anchors.length > 5000) return null;
  const out: { quote: string; occurrence: number }[] = [];
  for (let i = 0; i < d.anchors.length; i++) {
    const a = d.anchors[i];
    if (!isAnchor(a)) return null;
    out.push({ quote: a.quote, occurrence: a.occurrence });
  }
  return out;
}

/** The indexes in `list` (as anchorsOf gave it) that match one of `wanted`. */
export function markedIndexes(list: { quote: string; occurrence: number }[], wanted: { quote: string; occurrence: number }[]): number[] {
  const keys: Record<string, boolean> = Object.create(null);
  for (let i = 0; i < wanted.length; i++) keys[wanted[i].occurrence + ":" + wanted[i].quote] = true;
  const out: number[] = [];
  for (let i = 0; i < list.length; i++) if (keys[list[i].occurrence + ":" + list[i].quote]) out.push(i);
  return out;
}

// Browser globals the script reads (the project compiles without the DOM library).
declare const document: any;
declare const window: any;
declare const parent: any;

/** The browser part: needs `document`, `window` and `parent`. */
function run(): void {
  const doc = document;
  let lis: any[] = [];
  let list: { quote: string; occurrence: number }[] = [];
  let sel: any = null;
  function post(m: unknown): void {
    try {
      parent.postMessage(m, "*");
    } catch {
      // no parent to tell
    }
  }
  function select(i: number): void {
    if (sel) sel.classList.remove("pfs-sel");
    sel = i >= 0 ? lis[i] : null;
    if (sel) sel.classList.add("pfs-sel");
    post({ type: "pf-share-select", anchor: i >= 0 ? list[i] : null });
  }
  function scan(): void {
    lis = [].slice.call(doc.querySelectorAll("li"));
    list = anchorsOf(lis);
    for (let i = 0; i < lis.length; i++) {
      lis[i].setAttribute("tabindex", "0");
      lis[i].setAttribute("data-pfs", "1");
      lis[i].setAttribute("title", "Comment on this item");
    }
    post({ type: "pf-share-anchors", anchors: list });
  }
  function indexOfTarget(t: any): number {
    const li = t && t.closest ? t.closest("li") : null;
    return li ? lis.indexOf(li) : -1;
  }
  doc.addEventListener("click", (e: any) => {
    if (e.target && e.target.closest && e.target.closest("a,button,.pfz-ov")) return;
    const i = indexOfTarget(e.target);
    if (i >= 0) select(i);
  });
  doc.addEventListener("keydown", (e: any) => {
    if ((e.key !== "Enter" && e.key !== " ") || !e.target || e.target.tagName !== "LI") return;
    const i = lis.indexOf(e.target);
    if (i < 0) return;
    e.preventDefault();
    select(i);
  });
  window.addEventListener("message", (e: any) => {
    if (e.source !== parent) return;
    const want = parseHighlight(e.data);
    if (!want) return;
    const marks = markedIndexes(list, want);
    for (let i = 0; i < lis.length; i++) lis[i].removeAttribute("data-pfs-c");
    for (let i = 0; i < marks.length; i++) lis[marks[i]].setAttribute("data-pfs-c", "1");
  });
  scan();
  window.addEventListener("load", scan);
}

const CSS = "li[data-pfs]{cursor:pointer}li[data-pfs]:hover{outline:1px dashed currentColor;outline-offset:2px}li[data-pfs-c]{box-shadow:inset 3px 0 0 #d9a400}li.pfs-sel{outline:2px solid #2b6cb0;outline-offset:2px}";

/** The snippet: a marker comment, one style and one script. ASCII, no `</body`, nothing that makes a request. */
export const anchorScript: string = [
  ANCHOR_MARKER,
  `<style>${CSS}</style>`,
  "<script>",
  "(function(){",
  // the source text keeps the checkout's line ends (CRLF on Windows): the served snippet is LF on every OS
  [ownText, anchorQuote, anchorsOf, isAnchor, parseHighlight, markedIndexes, run].map((f) => f.toString().replace(/\r\n?/g, "\n")).join("\n"),
  "run();",
  "})();",
  "</script>",
  "",
].join("\n");
