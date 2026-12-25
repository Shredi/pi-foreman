import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { JUDGE_CLASSES } from "../classifier.ts";
import { JUDGE_FIRST } from "../defaults.ts";
import { readSource } from "./_permission-review-source.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const source = (file: string) => new URL(file, new URL("../", import.meta.url));
const entries = (text: string, re: RegExp) => Array.from(text.matchAll(re), (m) => m[1]);
function block(text: string, re: RegExp) {
  const match = re.exec(text);
  assert.ok(match, `missing source declaration: ${re}`);
  return match[1];
}

// The standalone skill ships no gate dependencies. Check its closed list against
// the gate's own tables/types and the literal arguments at un-tabled producers.
function checkRules(read: (file: string) => string) {
  const floors = read("floors.ts");
  const raw = block(floors, /^const RAW: .* = \[\n([\s\S]*?)^\];/m);
  const rawRules = Array.from(raw.matchAll(/^  \{ name: "([^"]+)".*$/gm), ([line, name]) => `${line.includes("judge: true") ? "danger" : "floor"}-${name}`);
  const floorCalls = Array.from(floors.matchAll(/\b(hit|askHit|opaqueDeny|flag|judgeHit)\(\s*"([a-z-]+)"/g), ([, fn, name]) => `${fn === "judgeHit" ? "danger" : "floor"}-${name}`);
  // Non-literal floor calls delegate to RAW (raw scan and PowerShell) or to a
  // helper whose literal callers are included above (the opaque floors).
  assert.deepEqual(entries(floors, /\b(?:hit|askHit|opaqueDeny|flag|judgeHit)\(\s*([\w.]+),/g).sort(), ["dl.name", "name", "r.name", "r.name", "wipeRe.name"]);
  const selfmod = entries(block(read("selfmod.ts"), /^const HITS = \{\n([\s\S]*?)^\}/m), /^  "([^"]+)":/gm);
  const gate = read("gate.ts");
  const index = read("index.ts");
  const classifier = read("classifier.ts");
  const causes = entries(block(classifier, /^export type EscalateCause = ([^;]+);/m), /"([^"]+)"/g);
  const limits = entries(block(read("judgelimit.ts"), /^export type JudgeLimitRule = ([^;]+);/m), /"([^"]+)"/g);
  const expected = new Set([
    ...rawRules, ...floorCalls, ...selfmod, ...limits,
    ...JUDGE_FIRST.map((r) => r.name),
    ...entries(gate, /\bname: "(danger-[a-z-]+)"/g),
    ...entries(gate, /\bdeny\("(child-[a-z-]+)"/g),
    ...entries(gate, /\brule: "([a-z-]+)"/g),
    ...entries(index, /\b(?:denied|refused)\("([a-z-]+)", "(?:rule|dialog)"/g),
    ...entries(index, /\bnote\("floor", "deny", "([a-z-]+)"/g),
    ...entries(index, /\ballowed\("([a-z-]+)", "mode"/g),
    // decideByDialog takes the first word of the fixed selfmod cause.
    block(index, /r\.cause === "selfmod" \? `([a-z-]+) \$\{r\.rule\}/),
    // The parent copy has arbitrary entry ids; the fixed fallback is "ask".
    block(index, /layer: "child-ask", verdict, rule: e\.ask\.entry \|\| "([a-z-]+)"/),
    // wrong_entry belongs to the protected checker; it never records a judge row.
    ...causes.filter((c) => c !== "wrong_entry").map((c) => `judge:${c}`),
    ...JUDGE_CLASSES.map((c) => `judge:owner:${c}`),
    block(classifier, /rule: "cause" in r \? `.*?` : "([a-z-]+)"/),
  ]);
  const script = read("../../skills/reviewing-permissions/scripts/permission-counts.mjs");
  const list = (name: string): string[] => {
    const body = block(script, new RegExp(`^const ${name} = \\[([^\\]]*)\\]`, "m"));
    return Array.from(body.matchAll(/"([^"]+)"|\.\.\.([A-Z_]+)/g), ([, rule, spread]) => rule ? [rule] : list(spread)).flat();
  };
  assert.deepEqual(list("RULES").sort(), [...expected].sort());
}

test("the report's closed rule list matches the gate log producers", () => checkRules((file) => readSource(source(file))));

test("the same closed-rule check reads CRLF copies of every source", (t) => {
  const tmp = mkTestTmp("pf-permission-sources-");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const copy = join(tmp, "source.txt");
  checkRules((file) => {
    writeFileSync(copy, readFileSync(source(file), "utf8").replace(/\r?\n/g, "\r\n"));
    return readSource(copy);
  });
});
