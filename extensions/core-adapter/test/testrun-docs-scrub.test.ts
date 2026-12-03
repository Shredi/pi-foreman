// D285: docs/development.md names every variable and prefix the test-run wrapper scrubs (extensions/core-adapter/test/session-env.json), and the role files
// tell agents to keep reusable probes under $FOREMAN_OUT.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p: string) => fs.readFileSync(root + p, "utf8");
const list = JSON.parse(read("extensions/core-adapter/test/session-env.json")) as { keys: string[]; prefixes: string[] };

test("docs/development.md lists every scrubbed key and prefix of session-env.json", () => {
  const dev = read("docs/development.md");
  assert.ok(list.keys.length > 10 && list.prefixes.length > 0);
  const at = dev.indexOf("**Scrubbed variables:**");
  assert.ok(at >= 0, "the Scrubbed variables sentence is missing");
  const sentence = dev.slice(at, dev.indexOf("`$FOREMAN_OUT` and `$FOREMAN_SCRATCH` are therefore", at));
  for (const k of list.keys) assert.ok(sentence.includes(`\`${k}\``), `key ${k} is not named`);
  for (const p of list.prefixes) assert.ok(sentence.includes(`\`${p}*\``), `prefix ${p} is not named`);
  // and nothing else is claimed: every backticked name in the sentence is on the list
  const named = [...sentence.matchAll(/`([A-Z][A-Z0-9_]*)(\*?)`/g)].map((m): { kind: "key" | "prefix"; name: string } => ({ kind: m[2] ? "prefix" : "key", name: m[1]! }));
  for (const n of named) assert.ok(n.kind === "key" ? list.keys.includes(n.name) : list.prefixes.includes(n.name), `${JSON.stringify(n)} is not in session-env.json`);
});

test("development.md and both role files say where a reusable probe lives", () => {
  assert.match(read("docs/development.md"), /probe or script you want to run again lives under `\$FOREMAN_OUT` \(kept 7 days\)/);
  for (const f of ["agents/reviewer.md", "agents/builder.md"]) assert.match(read(f), /under `\$FOREMAN_OUT` \(kept 7 days\) and pass its literal path/, f);
});
