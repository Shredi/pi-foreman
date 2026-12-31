// The cap's HTML note. Reviewer, checkout and report text travel only through JSON and textContent.
import { reviewAnswerHeader, type CapRecord } from "./reviewloop.ts";

export const REVIEW_PAGE_TITLE = "Review decisions";
const SETTLED_BODY = "<body data-settled>";
const REVIEW_DATA = '<script type="application/json" id="review-data">';

/** Mark a generated review note without changing the report or its data. Null for other pages. */
export function settleReviewPage(html: string): string | null {
  if (!html.includes(REVIEW_DATA) || !html.includes('id="settled-banner"')) return null;
  return html.replace("<body>", SETTLED_BODY);
}

export function renderReviewPage(checkout: string, stop: CapRecord, report: string | null): string {
  const data = JSON.stringify({ checkout, header: reviewAnswerHeader(stop), run: stop.run, head: stop.head ?? "-", report, entries: stop.entries, more: stop.more ?? 0 })
    .replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${REVIEW_PAGE_TITLE}</title>
<style>
:root { color-scheme: light dark; }
body { font: 1rem/1.5 system-ui, sans-serif; max-width: 56rem; margin: auto; padding: 0 1rem 2rem; }
#copy-bar { position: sticky; top: 0; background: Canvas; padding: .65rem 0; border-bottom: 1px solid GrayText; z-index: 1; }
button, select, textarea { font: inherit; }
textarea { display: block; box-sizing: border-box; width: 100%; }
textarea[hidden] { display: none; }
#copy-status { margin-left: .5rem; }
fieldset { margin: 1rem 0; min-width: 0; border: 1px solid GrayText; }
legend { font-weight: bold; }
label, dt { font-weight: 600; }
dd { margin: 0 0 .4rem; }
.literal { white-space: pre-wrap; overflow-wrap: anywhere; }
#report { user-select: all; }
#settled-banner { display: none; }
body[data-settled] #settled-banner { display: block; }
body[data-settled] :is(#copy-bar, #review-instructions, label, #general) { display: none; }
</style>
</head>
<body>
<div id="copy-bar">
<button id="copy" type="button">Copy for chat</button><span id="copy-status" role="status"></span>
<textarea id="copy-text" aria-label="Review answer to copy" rows="4" readonly hidden></textarea>
</div>
<main>
<h1>${REVIEW_PAGE_TITLE}</h1>
<p id="settled-banner"><strong>Settled.</strong> This page no longer asks for a decision.</p>
<p id="review-instructions">Choose what to do with the latest findings, then copy your answer and paste it into chat.</p>
<dl>
<dt>Checkout</dt><dd class="literal" id="checkout"></dd>
<dt>Run id</dt><dd class="literal" id="run"></dd>
<dt>Head</dt><dd class="literal" id="head"></dd>
<dt>Verdicts</dt><dd>Previous verdict: ${stop.previous === "pass" ? "PASS" : "FAIL"} · Latest verdict: FAIL</dd>
<dt>Report file</dt><dd class="literal" id="report"></dd>
</dl>
<div id="entries"></div>
<p id="more" hidden></p>
<label for="general">General note</label>
<textarea id="general" rows="3"></textarea>
</main>
${REVIEW_DATA}${data}</script>
<script>${SCRIPT}</script>
</body>
</html>`;
}

const SCRIPT = String.raw`
const byId = (id) => document.getElementById(id);
const data = JSON.parse(byId('review-data').textContent);
const append = (parent, tag, text = '') => {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
};
for (const key of ['checkout', 'run', 'head']) byId(key).textContent = data[key];
byId('report').textContent = data.report ?? 'no report file';
if (data.more) {
  byId('more').textContent = '+' + data.more + ' more, see the report';
  byId('more').hidden = false;
}
const choices = ['none', 'fix', 'accept', 'reviewer is wrong', 'stop'];
const fields = data.entries.map((entry) => {
  const field = append(byId('entries'), 'fieldset');
  append(field, 'legend', entry.label + ' · ' + entry.kind);
  const where = entry.file ? entry.file + (entry.line ? ':' + entry.line : '') : '';
  const meta = [entry.findingId && 'Finding ' + entry.findingId, where].filter(Boolean).join(' · ');
  if (meta) append(field, 'div', meta).className = 'literal';
  append(field, 'p', entry.text).className = 'literal';
  const choice = append(append(field, 'label', 'Choice '), 'select');
  for (const value of choices) append(choice, 'option', value).value = value;
  choice.value = entry.kind !== 'item' && /\bfix: clear\b/i.test(entry.text) ? 'fix' : 'none';
  const note = append(append(append(field, 'div'), 'label', 'Note'), 'textarea');
  note.rows = 2;
  return { label: entry.label, choice, note };
});
// Continuation lines stay indented so an owner's multiline note cannot look like another choice.
const continuation = (value) => value.replace(/\r\n?|\n/g, '\n  ');
byId('copy').addEventListener('click', async () => {
  const lines = [data.header];
  for (const { label, choice, note } of fields) {
    lines.push(label + ': ' + choice.value);
    if (note.value.trim()) lines.push('  note: ' + continuation(note.value.trim()));
  }
  const general = byId('general').value.trim();
  if (general) lines.push('general: ' + continuation(general));
  const text = lines.join('\n');
  const fallback = byId('copy-text');
  const status = byId('copy-status');
  try {
    await navigator.clipboard.writeText(text);
    fallback.hidden = true;
    status.textContent = 'Copied. Paste into chat.';
  } catch {
    fallback.value = text;
    fallback.hidden = false;
    fallback.focus();
    fallback.select();
    status.textContent = 'Copy the selected text and paste it into chat.';
  }
});
`;
