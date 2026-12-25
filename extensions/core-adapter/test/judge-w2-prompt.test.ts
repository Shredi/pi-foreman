import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { Classifier, judgeSystemPrompt } from "../classifier.ts";
import { AGENT_ALLOW, judgeReadScope, MAX_READ_ROUNDS } from "../judgereads.ts";
import { readSource } from "./_permission-review-source.ts";

const OPTIONS = [false, true] as const;
const PRINT = /Printing a local file that is not a secret place is harmless anywhere, even if you cannot read it yourself; its unseen content matters only if the call runs it, sends it or writes it somewhere/;
const REDIRECT = /A redirect with no program \(> file\) empties the file and is data-loss for a tracked file/;
const FETCH = /It is not plain[^\n]*--prune-tags \(also spelled -P\)/;
const SEARCH = /Searching the home folder or whole disk for key or login file names is secrets/;
const NEVER_COVER = /Before clearing under a sentence, check the never-cover list below\.[^\n]*a copy, move or redirect that replaces a file outside/;

for (const sentences of OPTIONS) {
  test(`only the reads prompt names every agent allow entry (sentences=${sentences})`, () => {
    const list = AGENT_ALLOW.join(", ");
    const reads = judgeSystemPrompt(true, sentences);
    assert.ok(reads.includes(`only these entries may be read: ${list}.`));
    assert.doesNotMatch(judgeSystemPrompt(false, sentences), /only these entries may be read:/);
  });
}

for (const [name, rule] of [["printing nonsecret files", PRINT], ["bare redirects", REDIRECT], ["fetch prune-tags", FETCH], ["searches for key or login names", SEARCH]] as const) {
  test(`${name}: the judge rule holds with or without reads and sentences`, () => {
    for (const reads of OPTIONS) for (const sentences of OPTIONS) assert.match(judgeSystemPrompt(reads, sentences), rule);
  });
}

test("judge checks never-cover before clearing under an allow sentence", () => {
  for (const reads of OPTIONS) {
    assert.match(judgeSystemPrompt(reads, true), NEVER_COVER);
    assert.doesNotMatch(judgeSystemPrompt(reads, false), NEVER_COVER);
  }
});

test("final decision keeps the effects rules but drops read invitations", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "judge-w2-final-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const readScope = judgeReadScope({ cwd, worktree: cwd, agentDir: path.join(cwd, "agent"), config: {} })!;
  const config = { providers: { fake: { roles: { review: { model: "fake/m" } } } } };
  for (const sentences of OPTIONS) {
    const allow = sentences ? [{ id: "A1", text: "Allowed", hash: "12345678" }] : undefined;
    const systems: string[] = [];
    const registry = { find: () => ({ id: "m" }), complete: async (_m: unknown, req: { systemPrompt: string }) => {
      const answer = systems.length < MAX_READ_ROUNDS ? { verdict: "read", reason: "need evidence", paths: [`missing${systems.length}`] } : { verdict: "clear", reason: "ok" };
      systems.push(req.systemPrompt);
      return { content: [{ type: "text", text: JSON.stringify(answer) }], stopReason: "stop" };
    } };
    const result = await new Classifier().judge({ tool: "bash", payload: "script", reason: "danger-inline-code: unknown", kind: "owner", role: "foreman", cwd, worktree: cwd, defaultBranch: "main", readScope, allow }, { config, registry: registry as never, provider: "fake", timeoutMs: 200 });
    assert.equal(result.clear, true);
    assert.equal(systems.length, MAX_READ_ROUNDS + 1);
    const final = systems.at(-1)!;
    for (const rule of [PRINT, REDIRECT, FETCH, SEARCH]) assert.match(final, rule);
    if (sentences) assert.match(final, NEVER_COVER);
    else assert.doesNotMatch(final, NEVER_COVER);
    assert.doesNotMatch(final, /"verdict":"read"|only these entries may be read:/);
  }
});

test("judge and gates docs distinguish harmless prints, secret scans and the session list peek", () => {
  const doc = (name: string) => readSource(new URL(`../../../docs/${name}.md`, import.meta.url));
  const permissions = doc("permissions").split("## The judge\n")[1].split("\n## ")[0];
  assert.match(permissions, /Printing a local file that is not a secret place is harmless/);
  assert.match(permissions, /search of the home folder or whole disk for key or login file names is `secrets`/);
  assert.match(permissions, /`session list --peek`[^\n]*plain `session list`/);
  assert.match(doc("gates"), /^\| `judge:model`[^\n]*`session list --peek`[^\n]*plain `session list`/m);
});
