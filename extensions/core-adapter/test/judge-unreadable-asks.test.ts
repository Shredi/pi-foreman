// judge-asks item 1: an answer of the judge that stays unreadable after its one retry goes to the owner (a child: its parent) like an owner answer, with no class;
// a readable refuse, a timeout, a provider error and no model keep refusing.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { Classifier } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import { r11Rig } from "./_r11rig.ts";
import { gateLogFile } from "../gatelog.ts";

type Reply = string | Error;
function fakeRegistry(replies: Reply[], found = true) {
  const calls: string[] = [];
  const registry = {
    find: () => (found ? { id: "m" } : undefined),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      calls.push(c.messages[0].content);
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      if (r instanceof Error) throw r;
      if (r === "hang") return new Promise<never>(() => undefined);
      return { content: [{ type: "text", text: r }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  return { registry, calls };
}
const config = { providers: { fake: { roles: { review: { model: "fake/m" } } } } };
const CALL: JudgeCall = { tool: "bash", payload: "git branch -D old", reason: "danger-git: x", kind: "child", role: "builder", cwd: "/w", worktree: "/w", defaultBranch: "main" };
const ctxOf = (replies: Reply[]) => {
  const reg = fakeRegistry(replies);
  const c: ClassifierCtx = { registry: reg.registry as never, config, provider: "fake", timeoutMs: 50 };
  return { c, reg };
};
const asks = (r: object): boolean => "ask" in r && r.ask === true;

test("judge: unreadable twice is an ask result with the cause kept and no class", async () => {
  const a = ctxOf(["not json", "still not json"]);
  const r = await new Classifier().judge(CALL, a.c);
  assert.deepEqual([r.clear, !r.clear && r.cause, !r.clear && r.class, asks(r)], [false, "invalid_verdict", undefined, true]);
  assert.equal(a.reg.calls.length, 2);
});

test("judge: an empty reply twice is an ask too", async () => {
  const r = await new Classifier().judge(CALL, ctxOf(["", ""]).c);
  assert.ok(asks(r));
});

test("judge: a timeout then an unreadable reply asks; an unreadable reply then a timeout, two timeouts, a readable refuse, a provider error and no model do not", async () => {
  assert.ok(asks(await new Classifier().judge(CALL, ctxOf(["hang", "not json"]).c)), "timeout then unreadable");
  const cases: [string, Reply[], boolean?][] = [
    ["unreadable then timeout", ["not json", "hang"]],
    ["two timeouts", ["hang"]],
    ["a readable refuse", [JSON.stringify({ verdict: "refuse", reason: "no" })]],
    ["a provider error", [new Error("boom")]],
    ["no model", ["x"], false],
  ];
  for (const [name, replies, found] of cases) {
    const reg = fakeRegistry(replies, found ?? true);
    const r = await new Classifier().judge(CALL, { registry: reg.registry as never, config, provider: "fake", timeoutMs: 50 });
    assert.equal(r.clear, false, name);
    assert.equal(asks(r), false, name);
  }
});

// ------------------------------------------------------------------ the gate: main session with a UI

const baseConfig = { presence: { enabled: false }, providers: { fake: { review: { model: "m" }, roles: {} } } };
async function rig(t: Parameters<typeof r11Rig>[0], replies: Reply[], o: { answers?: (string | undefined)[]; headless?: boolean } = {}) {
  const reg = fakeRegistry(replies);
  const titles: string[] = [];
  const answers = [...(o.answers ?? [])];
  const ui = { notify: () => undefined, confirm: async () => false, select: async (title: string) => (titles.push(title), answers.shift()), input: async () => undefined, setStatus: () => undefined, setWidget: () => undefined };
  const r = await r11Rig(t, {}, { ctx: { modelRegistry: reg.registry, ui, ...(o.headless ? { hasUI: false, mode: "print" } : {}) }, config: baseConfig });
  const log = (): Record<string, unknown>[] => {
    const f = gateLogFile(r.agentDir);
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  };
  return { ...r, reg, titles, log };
}
const CMD = { command: "git branch -D old-branch" };

test("main session with a UI: an unreadable judge answer twice opens the owner dialog naming it; allow once runs the call", async (t) => {
  const r = await rig(t, ["not json"], { answers: ["allow once"] });
  assert.equal(await r.call("bash", CMD), undefined);
  assert.equal(r.titles.length, 1);
  assert.match(r.titles[0], /the judge's answer could not be read \(twice\)/);
  assert.doesNotMatch(r.titles[0], /judge: (data-loss|outside-write)/);
  assert.equal(r.reg.calls.length, 2);
  const d = r.events("dialog").at(-1)!;
  assert.equal(d.decision, "allow-once");
  assert.equal(r.log().some((x) => x.rule === "judge:invalid_verdict" && x.verdict === "ask"), true);
});

test("main session with a UI: the owner's deny refuses an unreadable-answer call", async (t) => {
  const r = await rig(t, ["not json"], { answers: ["deny with comment"] });
  const res = await r.call("bash", CMD);
  assert.equal(res?.block, true);
  assert.equal(r.titles.length, 1);
});

test("main session without a UI: an unreadable judge answer refuses with the no-pane text and names the unreadable answer", async (t) => {
  const r = await rig(t, ["not json"], { headless: true });
  const res = await r.call("bash", CMD);
  assert.equal(res?.block, true);
  assert.match(String(res?.reason), /no pane/);
  assert.match(String(res?.reason), /the judge's answer could not be read \(twice\)/);
  assert.deepEqual(r.titles, []);
});

test("main session: a readable refuse still refuses with no dialog", async (t) => {
  const r = await rig(t, [JSON.stringify({ verdict: "refuse", reason: "no" })], { answers: ["allow once"] });
  const res = await r.call("bash", CMD);
  assert.equal(res?.block, true);
  assert.match(String(res?.reason), /^pi-foreman: refused: .*Nobody is asked/);
  assert.deepEqual(r.titles, []);
});
