// The shell page files (plan-sharing D14): nothing in them writes markup from outside text, runs a string as code or sets an inline style or script.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const dir = path.join(import.meta.dirname, "..", "share-app");
const read = (n: string): string => fs.readFileSync(path.join(dir, n), "utf8");

test("app.js uses no innerHTML, outerHTML, insertAdjacentHTML, document.write, eval or new Function", () => {
  const js = read("app.js");
  for (const bad of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new\s+Function/, /setTimeout\(\s*["'`]/, /\.setAttribute\(\s*["']style["']/, /\.cssText/]) assert.equal(bad.test(js), false, String(bad));
  assert.match(js, /textContent/);
});

test("the page loads its script and style from itself: no inline script, style element or style attribute, no outside address", () => {
  const html = read("index.html");
  assert.match(html, /<script src="app\.js" defer><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="app\.css">/);
  assert.equal(/<script(?![^>]*\ssrc=)/i.test(html), false);
  assert.equal(/<style|\sstyle=|\son\w+=|https?:\/\//i.test(html), false);
  assert.equal(/https?:\/\//.test(read("app.js")), false);
  assert.equal(/@import|url\(\s*["']?https?:/.test(read("app.css")), false);
});

test("the shell fills the viewport: #app and the .shell it holds both take the full height", () => {
  const css = read("app.css");
  assert.match(css, /html, body, #app \{[^}]*height: 100%/);
  assert.match(css, /\.shell \{[^}]*height: 100%/);
});

test("the connected list shows each agent as '<agent> (agent of <name>)' like the comment author, through textContent", () => {
  const line = read("app.js").split("\n").find((l) => l.includes("\"Agents (\"")) ?? "";
  assert.match(line, /ui\.agents\.textContent = /);
  assert.match(line, /\+ " \(agent of " \+ a\.name \+ "\)"/);
  assert.doesNotMatch(line, /return a\.name;/);
});

test("app.js accepts frame messages only from the frame's own window, and builds the frame with a sandbox that has no same-origin", () => {
  const js = read("app.js");
  assert.match(js, /e\.source !== ui\.frame\.contentWindow/);
  assert.match(js, /setAttribute\("sandbox", "allow-scripts"\)/);
  assert.equal(/allow-same-origin/.test(js), false);
});
