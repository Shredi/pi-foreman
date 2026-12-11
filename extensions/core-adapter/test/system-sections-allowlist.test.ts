// G2, the static tripwire of round compact-size: every place the adapter writes a system prompt section is listed here with the reason its text is fixed
// for the session. A section whose text changes mid-session makes the prompt cache rewrite the whole history (docs/cache.md "Stable prefix"; with
// claude-bridge a new Claude Code session with a full re-import, 100-180k tokens of cache write each time). A new or moved write site fails this test
// until it is listed with its reason. Session state that changes (tier, finish line, digest) goes in the `foreman_state` message (statemsg.ts).
// Covers: every `systemPromptOptions.sections[...] =` site of the adapter files. Cannot cover: a volatile value that reaches a listed site on a path
// the scripted session test (foreman-state.test.ts) does not drive, sections of other extensions, Pi's own prompt parts.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const DIR = path.join(import.meta.dirname, "..");

/** Every write site, as "<file>: sections[<key>] = <value>", with the reason its text is fixed per session. */
const ALLOWED: Record<string, string> = {
  "index.ts: sections[DEFERRED_SECTION] = deferred.hint": "changes on a tool_search unhide or a floor restore (a documented cold prefix, docs/cache.md \"Deferred tools\"); never on state, tier or digest",
  "index.ts: sections[MODEL_ONLY_SECTION] = modelOnly.hint": "built once per process from the tools declared model-only (modelOnly.done), the same bytes every turn",
  "index.ts: sections[SKILLS_SECTION] = skillState.hint": "built once per process from the hidden skill list (skillState.split), the same bytes every turn",
  'index.ts: sections["pi-foreman-mcp"] = mcpNote': "a child's note of its MCP servers, fixed by its launch binding",
  'index.ts: sections["pi-foreman-role"] = append': "roles.<role>.promptAppend, read once per child session (rolePromptAppends)",
  'index.ts: sections["pi-foreman"] = extra': "the reviewer's static instructions/reviewer.md with its variants, fixed per launch",
  'index.ts: sections["pi-foreman"] = s.foremanSection': "the foreman's instructions plus the orientation, read once per session object; tier line, finish line and digest are in the foreman_state message",
};

function sites(): { found: string[]; stray: string[] } {
  const found: string[] = [];
  const stray: string[] = [];
  for (const name of fs.readdirSync(DIR).filter((n) => n.endsWith(".ts")).sort()) {
    const text = fs.readFileSync(path.join(DIR, name), "utf8");
    for (const m of text.matchAll(/systemPromptOptions\.sections\[([^\]]+)\]\s*=(?!=)\s*([^;]+);/g)) found.push(`${name}: sections[${m[1]}] = ${m[2].trim()}`);
    // any other use of the sections object (an alias, Object.assign, a spread write) escapes the pattern above
    for (const m of text.matchAll(/systemPromptOptions\??\.sections\b(?!\[)/g)) stray.push(`${name}: ${text.slice(m.index, m.index + 60).split("\n")[0]}`);
  }
  return { found, stray };
}

test("G2: every system section write site is on the list, each with its reason", () => {
  const { found, stray } = sites();
  assert.deepEqual(stray, [], "a use of systemPromptOptions.sections other than a direct keyed write: add a direct write or extend this test");
  assert.deepEqual([...found].sort(), Object.keys(ALLOWED).sort(), "a new, moved or changed system section write: list it here with the reason its text is fixed per session");
  for (const [site, reason] of Object.entries(ALLOWED)) assert.ok(reason.length > 20, `${site} needs a reason`);
});
