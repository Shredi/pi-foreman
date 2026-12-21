// An unreadable judge answer refuses after its shared retry, with the reason and no dialog.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { Classifier, parseJudgeVerdict } from "../classifier.ts";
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

test("judge: unreadable twice is a refusal with the cause kept and no class", async () => {
  const a = ctxOf(["not json", "still not json"]);
  const r = await new Classifier().judge(CALL, a.c);
  assert.deepEqual([r.clear, !r.clear && r.cause, !r.clear && r.class, asks(r)], [false, "invalid_verdict", undefined, false]);
  assert.equal(a.reg.calls.length, 2);
});

test("judge: an empty reply twice refuses too", async () => {
  const r = await new Classifier().judge(CALL, ctxOf(["", ""]).c);
  assert.deepEqual([r.clear, !r.clear && r.cause, asks(r)], [false, "invalid_verdict", false]);
  assert.match(r.reason, /empty reply/);
});

test("judge: either order of timeout and unreadable reply refuses; other failures also ask nobody", async () => {
  const timedOutFirst = await new Classifier().judge(CALL, ctxOf(["hang", "not json"]).c);
  assert.deepEqual([timedOutFirst.clear, !timedOutFirst.clear && timedOutFirst.cause, asks(timedOutFirst)], [false, "invalid_verdict", false]);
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

const CLEAR = '{"verdict":"clear"}';
const WRAPPED = `<invoke>${CLEAR}</invoke>`;
for (const [name, reply] of [
  ["no JSON", "not json"],
  ["two verdicts", `${WRAPPED}\n${WRAPPED}`],
  ["object after", `${WRAPPED}{"x":1}`],
  ["partial object after", `${WRAPPED}{"verdict":"clear"`],
  ["truncated verdict", '<invoke>{"verdict":"clear"</invoke>'],
  ["unknown field", '<invoke>{"verdict":"clear","extra":1}</invoke>'],
  ["wrong verdict value", '<invoke>{"verdict":"maybe"}</invoke>'],
  ["owner without class", '<invoke>{"verdict":"owner"}</invoke>'],
  ["invalid owner then clear", `<invoke>{"verdict":"owner"}</invoke>${WRAPPED}`],
] as const) {
  test(`main UI: ${name} twice logs a judge refusal and opens no dialog`, async (t) => {
    const parsed = parseJudgeVerdict(reply);
    assert.ok("error" in parsed);
    assert.equal(parsed.error, "invalid_verdict");
    const r = await rig(t, [reply, reply], { answers: ["allow once"] });
    const res = await r.call("bash", CMD);
    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /^pi-foreman: refused: the permission judge's answer could not be read: .*Nobody is asked/);
    assert.ok(res?.reason?.includes(parsed.detail), res?.reason);
    assert.equal(r.reg.calls.length, 2);
    assert.deepEqual(r.titles, []);
    assert.deepEqual(r.events("dialog"), []);
    const rows = r.log().filter((x) => x.layer === "classifier");
    assert.deepEqual(rows.map((x) => [x.verdict, x.rule]), [["deny", "judge:invalid_verdict"]]);
  });
}

test("main session without a UI: an unreadable judge answer gives the same refusal and no dialog", async (t) => {
  const r = await rig(t, ["not json"], { headless: true });
  const res = await r.call("bash", CMD);
  assert.equal(res?.block, true);
  assert.match(String(res?.reason), /^pi-foreman: refused: the permission judge's answer could not be read: .*reply is not JSON/);
  assert.deepEqual(r.titles, []);
  assert.deepEqual(r.events("dialog"), []);
});

test("main session: a readable refuse still refuses with no dialog", async (t) => {
  const r = await rig(t, [JSON.stringify({ verdict: "refuse", reason: "no" })], { answers: ["allow once"] });
  const res = await r.call("bash", CMD);
  assert.equal(res?.block, true);
  assert.match(String(res?.reason), /^pi-foreman: refused: .*Nobody is asked/);
  assert.deepEqual(r.titles, []);
});
