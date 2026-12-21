import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { renderReviewPage } from "../reviewpage.ts";
import type { CapRecord } from "../reviewloop.ts";
import { scriptBody } from "./_review-page-html.ts";

// Exercise the script that is shipped in the note, with a small DOM double and no network.
class Node {
  textContent = "";
  value = "";
  hidden = false;
  selected = false;
  focused = false;
  children: Node[] = [];
  click?: () => Promise<void>;
  readonly tag: string;
  constructor(tag: string) { this.tag = tag; }
  append(node: Node) { this.children.push(node); }
  addEventListener(event: string, handler: () => Promise<void>) {
    assert.equal(event, "click");
    this.click = handler;
  }
  focus() { this.focused = true; }
  select() { this.selected = true; }
  find(tag: string): Node | undefined {
    return this.tag === tag ? this : this.children.map((c) => c.find(tag)).find(Boolean);
  }
}

const breakout = "</script><img onerror=alert(1)> & \u2028\u2029";
const report = `${breakout}\nreport path`;
const stop: CapRecord = {
  run: "run-57", head: null,
  entries: [
    { label: "F1", kind: "defect", text: `SECURITY: broken; fix: clear · ${breakout}`, file: "src/x.ts", line: 7, findingId: "abcdef123456" },
    { label: "F2", kind: "defect", text: "DECISION: decide", file: "src/y.ts" },
    { label: "I3", kind: "item", text: "line one\nline two" },
    { label: "IV", kind: "item", text: "no note" },
    { label: "I8", kind: "item", text: "unanswered" },
  ],
};

function fixture(clipboard?: { writeText(text: string): Promise<void> }) {
  const html = renderReviewPage(breakout, stop, report);
  const raw = scriptBody(html, '<script type="application/json" id="review-data">');
  assert.ok(raw);
  const script = scriptBody(html, "<script>");
  assert.ok(script);
  const map = new Map<string, Node>();
  const node = (id: string) => {
    if (!map.has(id)) map.set(id, new Node(id));
    return map.get(id)!;
  };
  node("review-data").textContent = raw;
  node("copy-text").hidden = true;
  vm.runInNewContext(script, { document: { getElementById: node, createElement: (tag: string) => new Node(tag) }, navigator: { clipboard } });
  return { html, raw, node, fields: node("entries").children };
}

test("review page script: unsafe markup and multiline notes render as literal text", () => {
  const { html, raw, node, fields } = fixture();
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(raw, /[<>&\u2028\u2029]/);
  for (const escape of ["003c", "003e", "0026", "2028", "2029"]) assert.ok(raw.includes(`\\u${escape}`));
  assert.equal(node("checkout").textContent, breakout);
  assert.equal(node("report").textContent, report);
  assert.equal(node("head").textContent, "-");
  assert.equal(fields[0]?.find("p")?.textContent, stop.entries[0]?.text);
  assert.equal(fields[0]?.find("div")?.textContent, "Finding abcdef123456 · src/x.ts:7");
  assert.equal(fields[2]?.find("p")?.textContent, "line one\nline two");
  for (const field of fields) {
    assert.deepEqual(field.find("select")?.children.map((o) => o.value), ["none", "fix", "accept", "reviewer is wrong", "stop"]);
    assert.ok(field.find("textarea"));
  }
});

test("review page script: copy sends the exact owner choices, notes and general text", async () => {
  let copied = "";
  const { node, fields } = fixture({ writeText: async (text) => { copied = text; } });
  assert.deepEqual(fields.map((f) => f.find("select")?.value), ["fix", "none", "none", "none", "none"]);
  fields[1]!.find("select")!.value = "reviewer is wrong";
  fields[1]!.find("textarea")!.value = "This is the evidence.\nWith context.";
  fields[2]!.find("select")!.value = "accept";
  fields[3]!.find("select")!.value = "stop";
  node("general").value = "Pause this round.";
  await node("copy").click!();
  assert.equal(copied, "review run-57 -\nF1: fix\nF2: reviewer is wrong\n  note: This is the evidence.\n  With context.\nI3: accept\nIV: stop\nI8: none\ngeneral: Pause this round.");
  assert.equal(node("copy-text").hidden, true);
  assert.equal(node("copy-status").textContent, "Copied. Paste into chat.");
});

for (const mode of ["missing", "rejecting"] as const) {
  test(`review page script: ${mode} clipboard uses a selected textarea`, async () => {
    const { node } = fixture(mode === "missing" ? undefined : { writeText: () => Promise.reject(new Error("not available")) });
    await node("copy").click!();
    const fallback = node("copy-text");
    assert.equal(fallback.value, "review run-57 -\nF1: fix\nF2: none\nI3: none\nIV: none\nI8: none");
    assert.ok(!fallback.hidden && fallback.focused && fallback.selected);
    assert.equal(node("copy-status").textContent, "Copy the selected text and paste it into chat.");
  });
}
