// The frame anchor script (plan-sharing D15): pure functions on a minimal tree object (no DOM), and the script itself run once in a fake page.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as vm from "node:vm";
import { anchorQuote, anchorScript, anchorsOf, isAnchor, markedIndexes, ownText, parseHighlight } from "../shareanchor.ts";
import { injectBeforeBodyEnd } from "../shareserver.ts";
import { injectZoom } from "../zoom.ts";

type N = { nodeType: 1; tagName: string; childNodes: N[]; [k: string]: unknown } | { nodeType: 3; data: string };
const t = (data: string): N => ({ nodeType: 3, data });
const e = (tagName: string, ...childNodes: N[]): N => ({ nodeType: 1, tagName, childNodes });

test("quote: own text only, nested lists left out, whitespace collapsed", () => {
  const li = e("LI", t("  Build\n   the   thing "), e("CODE", t("x()")), t(", then"), e("UL", e("LI", t("nested one")), e("LI", t("nested two"))), t(" ship it "));
  assert.equal(anchorQuote(li), "Build the thing x(), then ship it");
  assert.equal(ownText(e("LI", e("OL", e("LI", t("deep"))))).trim(), "");
  // a block child is separated by a space, an inline one is not
  assert.equal(anchorQuote(e("LI", t("a"), e("P", t("b")), t("c"))), "a b c");
  assert.equal(anchorQuote(e("LI", t("a"), e("B", t("b")), t("c"))), "abc");
});

test("quote: cut at 300 characters, no trailing space", () => {
  const long = anchorQuote(e("LI", t(`${"word ".repeat(100)}`)));
  assert.ok(long.length <= 300);
  assert.equal(long, long.trimEnd());
  assert.equal(anchorQuote(e("LI", t("x".repeat(500)))).length, 300);
  // a space at the cut position is dropped
  assert.equal(anchorQuote(e("LI", t(`${"x".repeat(299)} y`))), "x".repeat(299));
});

test("occurrence: index among the elements with the same quote, document order, nested lists included", () => {
  const nested = [e("LI", t("same")), e("LI", t("other")), e("LI", t("same"))];
  const outer = e("LI", t("outer"), e("UL", ...nested));
  const ordered = [e("LI", t("same")), outer, ...nested, e("LI", t("same"))];
  assert.deepEqual(anchorsOf(ordered), [
    { quote: "same", occurrence: 0 },
    { quote: "outer", occurrence: 0 },
    { quote: "same", occurrence: 1 },
    { quote: "other", occurrence: 0 },
    { quote: "same", occurrence: 2 },
    { quote: "same", occurrence: 3 },
  ]);
  // an empty element is an anchor with an empty quote; a quote named like an object key does not collide
  assert.deepEqual(anchorsOf([e("LI"), e("LI", t("constructor")), e("LI", t("__proto__")), e("LI", t("constructor"))]).map((a) => a.occurrence), [0, 0, 0, 1]);
});

test("isAnchor and parseHighlight accept only the exact shape", () => {
  assert.equal(isAnchor({ quote: "a", occurrence: 0 }), true);
  for (const bad of [null, {}, { quote: 1, occurrence: 0 }, { quote: "a", occurrence: -1 }, { quote: "a", occurrence: 1.5 }, { quote: "a".repeat(301), occurrence: 0 }, { quote: "a", occurrence: "0" }, { quote: "a", occurrence: 100001 }]) assert.equal(isAnchor(bad), false);
  assert.deepEqual(parseHighlight({ type: "pf-share-highlight", anchors: [{ quote: "a", occurrence: 1, extra: 1 }] }), [{ quote: "a", occurrence: 1 }]);
  for (const bad of [null, "x", { type: "other", anchors: [] }, { type: "pf-share-highlight" }, { type: "pf-share-highlight", anchors: "x" }, { type: "pf-share-highlight", anchors: [{ quote: 1 }] }, { type: "pf-share-highlight", anchors: Array.from({ length: 5001 }, () => ({ quote: "a", occurrence: 0 })) }]) assert.equal(parseHighlight(bad), null);
});

test("markedIndexes picks the elements whose anchor carries a comment", () => {
  const list = [{ quote: "a", occurrence: 0 }, { quote: "a", occurrence: 1 }, { quote: "b", occurrence: 0 }];
  assert.deepEqual(markedIndexes(list, [{ quote: "a", occurrence: 1 }, { quote: "zz", occurrence: 0 }]), [1]);
  assert.deepEqual(markedIndexes(list, []), []);
  assert.deepEqual(markedIndexes(list, [{ quote: "b", occurrence: 0 }, { quote: "a", occurrence: 0 }]), [0, 2]);
});

test("the snippet is ASCII, inline only, makes no request, and does not hide a later </body from injectZoom", () => {
  assert.match(anchorScript, /^<!-- pi-foreman:anchors -->/);
  assert.equal(/[^\x09\x0a\x20-\x7e]/.test(anchorScript), false, "ASCII");
  assert.equal(/<\/body/i.test(anchorScript), false);
  assert.equal(/<script[^>]*\ssrc=|fetch\(|XMLHttpRequest|WebSocket|eval\(|new Function|innerHTML|localStorage/.test(anchorScript), false);
  const html = "<html><body><ul><li>one</li></ul></body></html>";
  const out = injectZoom(injectBeforeBodyEnd(html, anchorScript));
  assert.equal(out.indexOf("pi-foreman:anchors") < out.indexOf("pi-foreman:zoom"), true);
  assert.equal(out.endsWith("</body></html>"), true);
  assert.equal(out.split("</body").length, 2);
});

interface Listener {
  type: string;
  fn: (ev: Record<string, unknown>) => void;
}
// The body between the first <script> and the following </script> of the harness's own snippet.
function anchorScriptBody(html: string): string {
  const open = html.indexOf("<script>");
  assert.notEqual(open, -1, "anchorScript has a <script> tag");
  const start = open + "<script>".length;
  const end = html.indexOf("</script>", start);
  assert.notEqual(end, -1, "anchorScript has a </script> tag");
  return html.slice(start, end);
}

function fakePage(items: { li: Record<string, unknown>; text: string }[]) {
  const posted: unknown[] = [];
  const docListeners: Listener[] = [];
  const winListeners: Listener[] = [];
  const parent = { postMessage: (m: unknown, target: string) => void posted.push({ m, target }) };
  const mk = (text: string) => {
    const attrs: Record<string, string> = {};
    const classes = new Set<string>();
    const el: Record<string, unknown> = { nodeType: 1, tagName: "LI", childNodes: [t(text)], attrs, classes };
    el.setAttribute = (k: string, v: string) => void (attrs[k] = v);
    el.removeAttribute = (k: string) => {
      delete attrs[k];
    };
    el.classList = { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) };
    el.closest = (sel: string) => (sel === "li" ? el : null);
    return el;
  };
  const lis = items.map((i) => mk(i.text));
  const document = { querySelectorAll: () => lis, addEventListener: (type: string, fn: Listener["fn"]) => void docListeners.push({ type, fn }) };
  const window = { addEventListener: (type: string, fn: Listener["fn"]) => void winListeners.push({ type, fn }) };
  const ctx = vm.createContext({ document, window, parent, Object, Array, String, JSON, Math });
  vm.runInContext(anchorScriptBody(anchorScript), ctx);
  return { posted, lis, docListeners, winListeners, parent };
}

test("the script, run in a fake page, reports the anchors, makes li focusable, reports a click and a key, and marks only on a message from the parent", () => {
  const p = fakePage([{ li: {}, text: "one" }, { li: {}, text: "two" }, { li: {}, text: "one" }]);
  const first = p.posted[0] as { m: { type: string; anchors: unknown[] }; target: string };
  assert.equal(first.m.type, "pf-share-anchors");
  assert.deepEqual(JSON.parse(JSON.stringify(first.m.anchors)), [{ quote: "one", occurrence: 0 }, { quote: "two", occurrence: 0 }, { quote: "one", occurrence: 1 }]);
  assert.equal((p.lis[0].attrs as Record<string, string>).tabindex, "0");
  const click = p.docListeners.find((l) => l.type === "click")!;
  click.fn({ target: p.lis[2] });
  const sel = p.posted[p.posted.length - 1] as { m: { type: string; anchor: unknown } };
  assert.deepEqual(JSON.parse(JSON.stringify(sel.m)), { type: "pf-share-select", anchor: { quote: "one", occurrence: 1 } });
  const key = p.docListeners.find((l) => l.type === "keydown")!;
  key.fn({ key: "Enter", target: p.lis[1], preventDefault() {} });
  assert.deepEqual(JSON.parse(JSON.stringify((p.posted[p.posted.length - 1] as { m: unknown }).m)), { type: "pf-share-select", anchor: { quote: "two", occurrence: 0 } });
  const before = p.posted.length;
  key.fn({ key: "a", target: p.lis[1], preventDefault() {} });
  assert.equal(p.posted.length, before);
  // a highlight message: only from the parent window, only with the exact shape
  const msg = p.winListeners.find((l) => l.type === "message")!;
  msg.fn({ source: {}, data: { type: "pf-share-highlight", anchors: [{ quote: "two", occurrence: 0 }] } });
  assert.equal((p.lis[1].attrs as Record<string, string>)["data-pfs-c"], undefined);
  msg.fn({ source: p.parent, data: { type: "pf-share-highlight", anchors: "no" } });
  assert.equal((p.lis[1].attrs as Record<string, string>)["data-pfs-c"], undefined);
  msg.fn({ source: p.parent, data: { type: "pf-share-highlight", anchors: [{ quote: "two", occurrence: 0 }, { quote: "one", occurrence: 1 }] } });
  assert.equal((p.lis[1].attrs as Record<string, string>)["data-pfs-c"], "1");
  assert.equal((p.lis[2].attrs as Record<string, string>)["data-pfs-c"], "1");
  assert.equal((p.lis[0].attrs as Record<string, string>)["data-pfs-c"], undefined);
  msg.fn({ source: p.parent, data: { type: "pf-share-highlight", anchors: [] } });
  assert.equal((p.lis[1].attrs as Record<string, string>)["data-pfs-c"], undefined);
});
