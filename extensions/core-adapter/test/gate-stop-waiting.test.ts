// "deny and stop" also holds a call that was already waiting for the judge or the protected check when the owner gave the answer, also when a new prompt came
// before the verdict. The real tool_call handler with a fake model whose answers the test holds back; no command runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig, RIG_PERMISSIONS } from "./_r11rig.ts";
import { OwnerStops, STOP_TEXT } from "../gatedialog.ts";
import { gateLogFile } from "../gatelog.ts";
import { setGhRunnerForTest } from "../shellwriteguard.ts";

const CLEAR = JSON.stringify({ verdict: "clear", reason: "fine" });
const OWNER = JSON.stringify({ verdict: "owner", class: "data-loss", reason: "cannot tell" });
const REFUSE = JSON.stringify({ verdict: "refuse", reason: "not needed" });
const branch = (name: string) => ({ command: `git branch -D ${name}` });
/** The call the owner answers with "deny and stop". */
const STOPPER = branch("stopper-topic");

type Held = { text: string; reply: (answer: string | Error) => void };

/** `held` collects the model calls about a payload with `slow` in it until the test answers them; every other call gets `owner`, so its dialog opens. */
async function rig(t: Parameters<typeof r11Rig>[0], o: { answer?: string; perms?: Record<string, unknown>; git?: "real" } = {}) {
  const held: Held[] = [];
  const titles: string[] = [];
  const registry = {
    find: () => ({ id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      const text = c.messages[0].content;
      const answer = text.includes("slow") ? await new Promise<string | Error>((reply) => held.push({ text, reply })) : OWNER;
      if (answer instanceof Error) throw answer;
      return { content: [{ type: "text", text: answer }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const ui = {
    notify: () => undefined, confirm: async () => false, input: async () => "", editor: async () => undefined, setStatus: () => undefined, setWidget: () => undefined,
    select: async (title: string) => (titles.push(title), o.answer ?? "deny and stop"),
  };
  const r = await r11Rig(t, {}, {
    ctx: { modelRegistry: registry, ui, hasUI: true, ...(o.perms ? { [RIG_PERMISSIONS]: o.perms } : {}) },
    config: { providers: { fake: { review: { model: "m" }, roles: {} } }, presence: { enabled: false } },
    ...(o.git ? { git: o.git } : {}),
  });
  const waiting = async (n: number): Promise<void> => {
    for (let i = 0; held.length < n; i++) {
      assert.ok(i < 2000, `the model was asked ${held.length} of ${n} times`);
      await new Promise((ok) => setTimeout(ok, 5));
    }
  };
  const lastLog = (): Record<string, unknown> => JSON.parse(fs.readFileSync(gateLogFile(r.agentDir), "utf8").trim().split("\n").at(-1) as string) as Record<string, unknown>;
  return { r, held, titles, waiting, lastLog };
}
const isStop = (res: unknown): void => assert.deepEqual(res, { block: true, reason: STOP_TEXT });

for (const [name, verdict] of [["clear", CLEAR], ["owner", OWNER], ["refuse", REFUSE]] as const) {
  test(`a call waiting for the judge is refused after "deny and stop" (verdict ${name}); no second dialog opens`, async (t) => {
    const { r, held, titles, waiting, lastLog } = await rig(t);
    const slow = r.call("bash", branch("slow-topic"));
    await waiting(1);
    isStop(await r.call("bash", STOPPER));
    held[0].reply(verdict);
    isStop(await slow);
    assert.equal(titles.length, 1);
    assert.equal(lastLog().rule, "user-stop");
  });
}

test("a new prompt before the verdict does not free the waiting call; a call made after it is judged as usual", async (t) => {
  const { r, held, waiting } = await rig(t);
  const slow = r.call("bash", branch("slow-topic"));
  await waiting(1);
  isStop(await r.call("bash", STOPPER));
  await r.ownerPrompt("go on with the other branch");
  held[0].reply(CLEAR);
  isStop(await slow);
  const next = r.call("bash", branch("slow-next"));
  await waiting(2);
  held[1].reply(CLEAR);
  assert.equal(await next, undefined);
});

/** A repository with the branch `slow-early`; the merged lookup of its delete runs before the gate reads the line and is held here until `release`. */
async function earlyRig(t: Parameters<typeof r11Rig>[0]) {
  const s = await rig(t, { git: "real" });
  const git = (...args: string[]): void => void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: s.r.project, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("branch", "slow-early");
  let release: () => void = () => undefined;
  const gate = new Promise<void>((ok) => (release = ok));
  let asked = 0;
  t.after(() => setGhRunnerForTest(null));
  setGhRunnerForTest(async () => { asked++; await gate; return { ok: false, out: "" }; });
  /** Starts the call and returns once it waits in the lookup. */
  const start = async (): Promise<{ early: Promise<unknown> }> => {
    const early = s.r.call("bash", branch("slow-early"));
    for (let i = 0; asked === 0; i++) {
      assert.ok(i < 2000, "the merged lookup never started");
      await new Promise((ok) => setTimeout(ok, 5));
    }
    return { early };
  };
  /** Lets the lookup end; a call that reaches the judge gets a clear verdict. */
  const finish = async (early: Promise<unknown>): Promise<unknown> => {
    assert.equal(s.held.length, 0);
    release();
    const first = await Promise.race([early.then(() => "ended"), s.waiting(1).then(() => "asked")]);
    if (first === "asked") s.held[0].reply(CLEAR);
    return early;
  };
  return { ...s, start, finish };
}

test("a stop and a new prompt during the first awaits of a call do not free it", async (t) => {
  const { r, start, finish } = await earlyRig(t);
  const { early } = await start();
  isStop(await r.call("bash", STOPPER));
  await r.ownerPrompt("another task");
  isStop(await finish(early));
});

test("a call that starts while a stop is set stays refused when a new prompt comes during its first awaits", async (t) => {
  const { r, start, finish } = await earlyRig(t);
  isStop(await r.call("bash", STOPPER));
  const { early } = await start();
  await r.ownerPrompt("another task");
  isStop(await finish(early));
});

test("a call that starts after the new prompt is judged as usual", async (t) => {
  const { r, start, finish } = await earlyRig(t);
  isStop(await r.call("bash", STOPPER));
  await r.ownerPrompt("another task");
  const { early } = await start();
  assert.equal(await finish(early), undefined);
});

test("OwnerStops: a watch keeps a stop that was set when it was taken or came later, a new prompt frees only later watches", () => {
  const stops = new OwnerStops();
  const before = stops.watch("a");
  stops.stop("a");
  const during = stops.watch("a");
  const other = stops.watch("b");
  stops.prompt("a");
  const after = stops.watch("a");
  assert.deepEqual([before(), during(), after(), other(), stops.watch(undefined)()], [true, true, false, false, false]);
  stops.stop("a");
  assert.deepEqual([after(), other()], [true, false], "a second stop");
});

const PROTECTED = { protected: [{ path: "**/slow-data/**", note: "live data" }] };
for (const [name, answer] of [["allow", JSON.stringify({ effect: "write", confidence: "high", verdict: "allow", entry: null, reason: "a note" })], ["a failure", new Error("503 down")]] as const) {
  test(`a call waiting for the protected check is refused after "deny and stop" (${name})`, async (t) => {
    const { r, held, titles, waiting } = await rig(t, { perms: PROTECTED });
    const target = path.join(r.project, ".workflow", "slow-data", "notes.txt");
    const slow = r.call("write", { path: target, content: "x" });
    await waiting(1);
    isStop(await r.call("bash", STOPPER));
    let done = false;
    void slow.then(() => (done = true));
    for (let i = 0; !done; i++) { // a failed check is retried
      if (held[i]) held[i].reply(answer);
      else i--;
      await new Promise((ok) => setTimeout(ok, 5));
    }
    isStop(await slow);
    assert.equal(titles.length, 1);
  });
}

test("without a stop two parallel calls each get their own answer", async (t) => {
  const { r, held, titles, waiting } = await rig(t, { answer: "allow once" });
  const a = r.call("bash", branch("slow-a"));
  const b = r.call("bash", branch("slow-b"));
  await waiting(2);
  for (const h of held) h.reply(h.text.includes("slow-a") ? CLEAR : OWNER);
  assert.equal(await a, undefined);
  assert.equal(await b, undefined);
  assert.equal(titles.length, 1);
});
