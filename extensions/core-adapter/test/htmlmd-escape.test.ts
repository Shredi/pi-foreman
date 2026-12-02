// htmlmd: a backslash in a link label or a table cell is escaped together with the characters it guards (CodeQL 18, 19).
import { test } from "node:test";
import assert from "node:assert/strict";
import { htmlToMarkdown } from "../htmlmd.ts";

const md = (html: string): string => htmlToMarkdown(html).markdown;

test("htmlmd: a backslash in a link label is doubled so it cannot swallow the bracket escape", () => {
  assert.equal(md('<p><a href="https://a.example/x">a\\[b\\]</a></p>').trim(), "[a\\\\\\[b\\\\\\]](https://a.example/x)");
  assert.equal(md('<p><a href="https://a.example/x">a\\</a></p>').trim(), "[a\\\\](https://a.example/x)");
});

test("htmlmd: a backslash in a table cell is doubled, a pipe still escaped", () => {
  const out = md("<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>x\\</td><td>a|b</td></tr></tbody></table>");
  assert.match(out, /\| x\\\\ \| a\\\|b \|/);
});
