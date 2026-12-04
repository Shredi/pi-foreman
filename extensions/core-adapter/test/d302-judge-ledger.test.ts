// D302: the permission judge reads the bound ledger fresh at each judge call (owner session and child), shows it in the request, and a changed ledger never replays an earlier verdict.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Classifier, judgeRequestText } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import { markerPath } from "../marker.ts";
import { r11Rig } from "./_r11rig.ts";

const config = { providers: { fake: { review: { model: "m" }, roles: { explorer: { model: "fake/e" }, builder: { model: "fake/b" }, reviewer: { model: "fake/r" } } } }, presence: { enabled: false } };
const REMOTE = "ssh host.example.net 'systemctl restart example'";
const CLEAR = JSON.stringify({ verdict: "clear", reason: "ok" });

function judge() {
  const prompts: string[] = [];
  const registry = { find: () => ({ id: "m" }), getProviderAuthStatus: () => ({ configured: false }), complete: async (_m: unknown, req: { messages: { content: string }[] }) => { prompts.push(req.messages[0].content); return { content: [{ type: "text", text: CLEAR }], stopReason: "stop", usage: { input: 1, output: 1 } }; } };
  return { prompts, registry };
}

function bindLedger(r: { agentDir: string; project: string; sessionId: string }, body: string): string {
  const file = path.join(r.project, ".workflow", "LEDGER-d302.md");
  fs.writeFileSync(file, body);
  const dir = path.join(r.agentDir, "pi-foreman", "state");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(markerPath(dir, r.sessionId), JSON.stringify({ ledger: file }));
  return file;
}

for (const child of [false, true]) {
  test(`${child ? "child" : "owner"}: a STOP note replaced before the next judge call reaches the judge as the current note`, async (t) => {
    const j = judge();
    const r = await r11Rig(t, {}, { child, ctx: { hasUI: false, modelRegistry: j.registry }, config });
    const file = bindLedger(r, "# Round\n- [ ] 1. STOP: do not restart anything on host.example.net\n");
    await r.call("bash", { command: REMOTE });
    assert.equal(j.prompts.length, 1);
    assert.match(j.prompts[0], /STOP: do not restart anything/);
    fs.writeFileSync(file, "# Round\n- [ ] 1. STOP lifted: restarts on host.example.net are fine\n");
    await r.call("bash", { command: REMOTE });
    assert.equal(j.prompts.length, 2, "the changed ledger is a new judge call, not a replayed verdict");
    assert.match(j.prompts[1], /STOP lifted/);
    assert.doesNotMatch(j.prompts[1], /do not restart anything/);
  });
}

test("real child shape: the child's own marker names no ledger, the parent's marker does: the judge request carries the parent's current ledger", async (t) => {
  const j = judge();
  process.env.PI_SUBAGENT_PARENT_SESSION = "parent-d302";
  t.after(() => { delete process.env.PI_SUBAGENT_PARENT_SESSION; });
  const r = await r11Rig(t, {}, { child: true, ctx: { hasUI: false, modelRegistry: j.registry }, config });
  const dir = path.join(r.agentDir, "pi-foreman", "state");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(markerPath(dir, r.sessionId), JSON.stringify({ model: "x" }));
  const file = path.join(r.project, ".workflow", "LEDGER-d302-parent.md");
  fs.writeFileSync(file, "# Round\n- [ ] 1. STOP: do not restart anything on host.example.net\n");
  fs.writeFileSync(markerPath(dir, "parent-d302"), JSON.stringify({ ledger: file }));
  await r.call("bash", { command: REMOTE });
  assert.equal(j.prompts.length, 1);
  assert.match(j.prompts[0], /STOP: do not restart anything/);
  fs.writeFileSync(file, "# Round\n- [ ] 1. STOP lifted: restarts are fine\n");
  await r.call("bash", { command: REMOTE });
  assert.equal(j.prompts.length, 2);
  assert.match(j.prompts[1], /STOP lifted/);
  assert.doesNotMatch(j.prompts[1], /do not restart anything/);
  assert.doesNotMatch(j.prompts[1], /the owner's current notes/);
});

test("the judge request names the ledger section only when a ledger text is given, capped at 4000 characters, a cut ending in a marker", () => {
  const call: JudgeCall = { tool: "bash", payload: "x", reason: "danger-remote: r", kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", defaultBranch: null };
  assert.doesNotMatch(judgeRequestText(call, "n"), /bound ledger/);
  const text = judgeRequestText({ ...call, ledger: "A".repeat(5000) }, "n");
  assert.match(text, /## The bound ledger, read just now/);
  assert.match(text, /not the owner's word/);
  assert.equal(/A+/.exec(text.split("BEGIN DATA LEDGER n")[1])![0].length, 4000 - "\n[ledger cut at 4000 chars]".length);
});

test("the cache key holds the ledger: a clear for one ledger text is not reused for another", async () => {
  const j = judge();
  const c: ClassifierCtx = { registry: j.registry as never, config, provider: "fake", log: { file: "", record: () => "id" }, timeoutMs: 200 };
  const call: JudgeCall = { tool: "bash", payload: "x", reason: "danger-remote: r", kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", defaultBranch: null };
  const k = new Classifier();
  await k.judge({ ...call, ledger: "- [ ] 1. STOP" }, c);
  await k.judge({ ...call, ledger: "- [ ] 1. STOP" }, c);
  assert.equal(j.prompts.length, 1);
  await k.judge({ ...call, ledger: "- [ ] 1. STOP lifted" }, c);
  assert.equal(j.prompts.length, 2);
});

test("the judge ledger text holds the notes of open items, past the old 800-character point; a long ledger ends in a cut marker", async () => {
  const { ledgerJudgeText, ledgerTaskText } = await import("../judgecontext.ts");
  const filler = Array.from({ length: 12 }, (_, i) => `- [ ] ${i + 1}. ${"x".repeat(90)}\n  > 2026-12-03 note ${i + 1}`).join("\n");
  const ledger = `# t\n\n${filler}\n- [x] 13. done\n  > hidden done note\n- [ ] 14. last open\n  > STOP: do not push\n`;
  const text = ledgerJudgeText(ledger);
  assert.ok(text.indexOf("STOP: do not push") > 800, "the note sits past the old cap");
  assert.ok(!text.includes("hidden done note"));
  assert.ok(!ledgerTaskText(ledger).includes("STOP: do not push"), "the protected check's text is unchanged");
  const call: JudgeCall = { tool: "bash", payload: "x", reason: "r", kind: "owner", role: "foreman", cwd: "/w", worktree: "/w", ledger: text } as never;
  const req = judgeRequestText(call, "Q9");
  assert.match(req, /STOP: do not push/);
  assert.doesNotMatch(req, /ledger cut at/);
  const cut = judgeRequestText({ ...call, ledger: `${text}\n${"y".repeat(5000)}` }, "Q9");
  assert.match(cut, /\[ledger cut at 4000 chars\]/);
  assert.doesNotMatch(cut, /y{4000}/);
});

test("real judge path: a STOP note on a `>` line of a later open item, past 800 characters, reaches the judge request", async (t) => {
  const j = judge();
  const r = await r11Rig(t, {}, { ctx: { hasUI: false, modelRegistry: j.registry }, config });
  const filler = Array.from({ length: 8 }, (_, i) => `- [ ] ${i + 1}. ${"x".repeat(100)}\n  > 2026-12-03 launched`).join("\n");
  bindLedger(r, `# Round\n${filler}\n- [ ] 9. last\n  > STOP: do not restart anything on host.example.net\n`);
  await r.call("bash", { command: REMOTE });
  assert.equal(j.prompts.length, 1);
  assert.match(j.prompts[0], /STOP: do not restart anything/);
});
