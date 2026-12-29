// instructions/foreman.md is rendered per setting (applyVariants, `<!--key=value-->` line tags). One test per knob value: the tagged lines render when
// the value is set and are gone otherwise. A size ceiling on the default render keeps the text from growing back; no model family names; each skeleton
// placeholder is named once. Replaces the old tests that replayed earlier file versions and pinned exact line counts.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyVariants } from "../ledgercall.ts";

const root = path.join(import.meta.dirname, "..", "..", "..");
// A Windows checkout has CRLF line endings, so the file is read with LF only.
const raw = fs.readFileSync(path.join(root, "instructions", "foreman.md"), "utf8").replace(/\r\n/g, "\n");

/** The settings of a default session (promptVariants in index.ts with the default config; reviewPanel is off without shadow models). */
const DEFAULTS: Record<string, string> = {
  ledgerHelper: "tool", reviewPerRevision: "on", trivialPath: "builder", multiSession: "on",
  "tools.pr": "on", "retro.report": "on", factRulings: "on", launchBriefs: "on", research: "on", orientationRoots: "on", reviewMarks: "on", show: "on",
  protect: "on", ownerScript: "on", ownerReadable: "on", proactive: "on", planReview: "on", reviewPanel: "off",
};
/** The rendered default text may not grow past this many characters (about 7,772 tokens at four chars per token). */
const CEILING_CHARS = 31_088;

const TAG = /^<!--([A-Za-z][A-Za-z0-9.]*)=([A-Za-z0-9|_-]+)-->/;
const tagged = raw.split("\n").flatMap((line) => {
  const m = TAG.exec(line);
  return m ? [{ key: m[1], values: m[2].split("|"), text: line.slice(m[0].length) }] : [];
});
const keys = [...new Set(tagged.map((l) => l.key))].sort();
const plain = new Set(raw.split("\n").filter((l) => !TAG.test(l)));

test("every knob is a known setting of a default session", () => {
  for (const k of keys) assert.ok(k in DEFAULTS, `${k} is tagged in foreman.md but has no default here`);
});

for (const key of keys) {
  const values = [...new Set(tagged.filter((l) => l.key === key).flatMap((l) => l.values))].sort();
  for (const value of [...values, "unset"]) {
    test(`knob ${key}=${value}: its tagged lines render when the value is listed and are gone otherwise`, () => {
      const out = applyVariants(raw, { ...DEFAULTS, [key]: value === "unset" ? "" : value });
      const lines = new Set(out.split("\n"));
      for (const l of tagged.filter((t) => t.key === key)) {
        if (plain.has(l.text)) continue; // the same text also stands untagged: presence says nothing
        assert.equal(lines.has(l.text), l.values.includes(value), l.text.slice(0, 70));
      }
      assert.ok(!out.includes("<!--"), "no tag is left in the rendered text");
    });
  }
}

test("the default render stays under the size ceiling", () => {
  const out = applyVariants(raw, DEFAULTS);
  assert.ok(out.length <= CEILING_CHARS, `${out.length} chars, ceiling ${CEILING_CHARS}`);
});

for (const mode of ["on", "off"]) test(`resumed review verdict guidance renders with reviewPerRevision ${mode}`, () => {
  const lines = applyVariants(raw, { ...DEFAULTS, reviewPerRevision: mode }).split("\n");
  const section = lines.indexOf("### Review and revision rounds");
  const at = lines.findIndex((line) => line.startsWith("- Read a resumed review's report"));
  assert.ok(at > section && !lines.slice(section + 1, at).some((line) => line.startsWith("### ")));
  const rule = lines[at];
  for (const text of ["share a record", "own verdict on the current head", "fresh reviewer", 'occasion: "pre-pr"', "PR gate", 'occasion: "second-opinion"', "advice", "FAIL to the builder", "normal review", "tell the user", "no PR on a doubtful PASS"]) assert.ok(rule.includes(text), text);
  const revision = lines.find((line) => line.startsWith("- One reviewer per revision:"));
  if (mode === "on") assert.match(revision ?? "", /a resumed review's PASS is doubtful/);
  else assert.equal(revision, undefined);
});

test("launch size and risk guidance has no variant", () => {
  const guidance = raw.split("\n").find((line) => line.startsWith("- Builder launches carry `size:"));
  assert.ok(guidance);
  assert.match(guidance, /without `risk` the recorded risks of the task apply/);
});

test("the text names no model family or vendor", () => {
  assert.ok(!/claude|sonnet|opus|fable|gpt|gemini|copilot|openrouter/i.test(raw));
});

test("each skeleton placeholder is named once", () => {
  for (const p of ["{{planSkeleton}}", "{{briefSkeleton}}"]) assert.equal(raw.split(p).length - 1, 1, p);
});
