// foreman_show notes: Markdown escapes inline HTML; an HTML note is stored as is and gets no diagram pass (the tool text says so).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { Show } from "../show.ts";

function start(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(mkTestTmp("pf-shownote-"));
  t.after(() => rmTestTmp(root));
  const ws = path.join(root, "ws");
  for (const d of [path.join(ws, ".git"), path.join(root, "agent")]) fs.mkdirSync(d, { recursive: true });
  return Show.start({ agentDir: path.join(root, "agent"), sessionId: "s1", cwd: ws, home: root, platform: process.platform, scratchDir: ".workflow/scratch", handoffDir: null, trace: () => undefined } as never)!;
}
const pageOf = (show: Show): string => {
  const dir = path.join(show.dir, "pages");
  return fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((n) => /^note-.*\.html$/.test(n))!), "utf8");
};

test("markdown note: inline HTML is escaped on the page", async (t) => {
  const show = start(t);
  await show.note("T", "a <span class=\"x\">b</span> c\n");
  await show.idle();
  const page = pageOf(show);
  assert.match(page, /&lt;span class=&quot;x&quot;&gt;b&lt;\/span&gt;|&lt;span class="x"&gt;b&lt;\/span&gt;/);
  assert.doesNotMatch(page, /<span class="x">/);
});

test("html note: the page is stored as is and a mermaid pre stays text", async (t) => {
  const show = start(t);
  const html = "<html><body><pre class=\"mermaid\">graph TD\n A-->B</pre></body></html>";
  await show.note("T", "", html);
  await show.idle();
  assert.equal(pageOf(show), html);
});

test("foreman_show tool text states both rules", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "index.ts"), "utf8");
  assert.match(src, /markdown escapes inline HTML/);
  assert.match(src, /gets no diagram pass/);
});
