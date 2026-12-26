// "deny and stop" and the shell-write judge path together: a main-session line the user stops while the guard script runs or while the judge thinks ends as the
// user stop, opens no dialog and leaves no clear for the later handler. The redirect forms and the links to secrets keep their verdict on this path too.
// Real tool_call handlers and the real guard script, a fake judge; no command is executed.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { STOP_TEXT } from "../gatedialog.ts";
import { gateLogFile } from "../gatelog.ts";
import { resolvePython } from "../python.ts";
import { ShellWriteGate } from "../shellwritegate.ts";
import { defaultSpawner, type Spawner } from "../spawn.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { r11Rig, type Block } from "./_r11rig.ts";

const pyRes = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const skip = !pyRes.ok;

const verdict = (v: string): string => JSON.stringify({ verdict: v, ...(v === "owner" ? { class: "outside-write" } : {}), reason: "fixture judge reason" });
const UNREADABLE = 'mv "$SLOW/x" "$SLOW/gone"';
const refusal = /shell write into project files refused/;

/** `held` collects the judge calls about a line with `SLOW` in it, `guards` the guard runs for one with `HOLD`; each waits until the test lets it go on. Any other line gets an owner verdict. */
async function setup(t: TestContext, gate: Record<string, unknown> = {}) {
  const held: ((answer: string | Error) => void)[] = [];
  const guards: (() => void)[] = [];
  const state = { holding: true, dialogs: 0, clears: 0, asked: [] as string[], reply: undefined as string | undefined };
  const modelRegistry = {
    find: () => ({ id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      const text = c.messages[0].content;
      state.asked.push(text);
      const answer = state.reply ?? (text.includes("SLOW") ? await new Promise<string | Error>((ok) => held.push(ok)) : verdict("owner"));
      if (answer instanceof Error) throw answer;
      return { content: [{ type: "text", text: answer }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const ui = { notify: () => undefined, setStatus: () => undefined, setWidget: () => undefined, confirm: async () => false, input: async () => "", editor: async () => undefined, select: async () => (state.dialogs++, "deny and stop") };
  const inner = probeSpawner();
  const spawner = (async (...a: Parameters<Spawner>) => {
    if (state.holding && JSON.stringify(a).includes("shell_write_guard") && a[2].input?.includes("HOLD")) await new Promise<void>((ok) => guards.push(ok));
    return inner(...a);
  }) as Spawner;
  // the real check; only counts the clears that reach the store
  type Check = ShellWriteGate<{ cwd: string }>["check"];
  const check = Object.getOwnPropertyDescriptor(ShellWriteGate.prototype, "check")?.value as Check;
  t.mock.method(ShellWriteGate.prototype, "check", async function (this: ShellWriteGate<{ cwd: string }>, ...a: Parameters<Check>) {
    const checked = await check.apply(this, a);
    return { ...checked, clear: () => (state.clears++, checked.clear()) };
  });
  const rig = await r11Rig(t, {}, { ctx: { ui, modelRegistry }, config: { gate, providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/builder" } } } } }, deps: { spawner } });
  const until = async (list: unknown[], what: string): Promise<void> => {
    for (let i = 0; list.length === 0; i++) {
      assert.ok(i < 2000, `${what} never started`);
      await new Promise((ok) => setTimeout(ok, 5));
    }
  };
  /** Lets the held guard runs go on; later ones are not held. */
  const release = (): void => {
    state.holding = false;
    for (const go of guards) go();
  };
  let ids = 0;
  const eventOf = (command: string) => ({ toolName: "bash", toolCallId: `s${++ids}`, input: { command } });
  const [gateHandler, ...laterHandlers] = rig.handlersOf("tool_call");
  const later = async (event: unknown): Promise<Block> => {
    let res: Block;
    for (const h of laterHandlers) res ??= (await h(event, rig.ctx)) as Block;
    return res;
  };
  /** Another call the owner answers with "deny and stop". */
  const stop = async (): Promise<void> => {
    isStop(await rig.call("bash", { command: "git branch -D stopper-topic" }));
    assert.equal(state.dialogs, 1);
  };
  /** The stopped call: the user stop is its logged answer, no second dialog came, and neither its own id nor a new call finds a clear. */
  const ended = async (event: ReturnType<typeof eventOf>): Promise<void> => {
    assert.equal(state.dialogs, 1, "no dialog for the stopped call");
    assert.equal(state.clears, 0, "no clear was given");
    const last = JSON.parse(fs.readFileSync(gateLogFile(rig.agentDir), "utf8").trim().split("\n").at(-1) as string) as Record<string, unknown>;
    assert.equal(last.rule, "user-stop");
    assert.match(String((await later(event))?.reason), refusal, "the later handler finds no clear");
    assert.match(String((await later(eventOf(event.input.command)))?.reason), refusal, "nor does another call with the same text");
  };
  return { ...rig, state, held, guards, release, until, eventOf, gateHandler: (e: unknown) => gateHandler(e, rig.ctx) as Promise<Block>, later, stop, ended };
}
const isStop = (res: unknown): void => assert.deepEqual(res, { block: true, reason: STOP_TEXT });

for (const [name, line, gate] of [
  ["an unreadable write nothing else names", 'mv "$HOLD/SLOW" "$HOLD/gone"', { unclassified: "allow" }],
  ["an unreadable write with another danger", 'rm -rf "$HOLD/SLOW"', {}],
  ["a project write the guard refuses", 'curl -X POST -d a=HOLD https://example.com/SLOW; echo x > README.md', {}],
] as const) {
  for (const prompt of [false, true]) {
    test(`a stop while the guard script runs ends the call as the user stop: ${name}${prompt ? ", also after a new prompt" : ""}`, { skip }, async (t) => {
      const r = await setup(t, gate);
      const event = r.eventOf(line);
      const slow = r.gateHandler(event);
      await r.until(r.guards, "the guard script");
      await r.stop();
      if (prompt) await r.ownerPrompt("go on with something else");
      const asked = r.state.asked.length;
      r.release();
      // the wrong order would ask the judge: it gets a clear, so the call would run
      const first = await Promise.race([slow.then(() => "ended"), r.until(r.held, "the judge").then(() => "asked", () => "ended")]);
      if (first === "asked") r.held[0](verdict("clear"));
      isStop(await slow);
      assert.equal(r.state.asked.length, asked, "the judge is not asked");
      await r.ended(event);
    });
  }
}

test("a harmless line stopped while the guard script runs does not run", { skip }, async (t) => {
  const r = await setup(t, { unclassified: "allow" });
  const slow = r.gateHandler(r.eventOf("some-tool HOLD"));
  await r.until(r.guards, "the guard script");
  await r.stop();
  r.release();
  isStop(await slow);
  assert.equal(r.state.dialogs, 1);
});

for (const [name, answer] of [["clear", verdict("clear")], ["refuse", verdict("refuse")], ["owner", verdict("owner")]] as const) {
  for (const [kind, line] of [["alone", UNREADABLE], ["with another danger", 'rm -rf "$SLOW"']] as const) {
    test(`a stop while the judge thinks about an unreadable write (${kind}) ends the call as the user stop (verdict ${name})`, { skip }, async (t) => {
      const r = await setup(t);
      const event = r.eventOf(line);
      const slow = r.gateHandler(event);
      await r.until(r.held, "the judge");
      await r.stop();
      await r.ownerPrompt("go on with something else");
      r.held[0](answer);
      isStop(await slow);
      await r.ended(event);
    });
  }
}

test("without a stop the same line is cleared once, also when it waited", { skip }, async (t) => {
  const r = await setup(t);
  const event = r.eventOf(UNREADABLE);
  const slow = r.gateHandler(event);
  await r.until(r.held, "the judge");
  r.held[0](verdict("clear"));
  assert.equal(await slow, undefined);
  assert.equal(r.state.clears, 1);
  assert.equal(await r.later(event), undefined);
  assert.match(String((await r.later(event))?.reason), refusal);
});

test("every redirect form to a target the guard cannot read is judged, one to a project file is refused without a look", { skip }, async (t) => {
  const r = await setup(t);
  r.state.reply = verdict("clear");
  const forms = ["echo $(date) > @", "echo hi >| @", "echo hi <> @", "> @", ">| @", "A=1 >> @"];
  for (const form of forms) {
    for (const line of [form.replace("@", '"$V"'), `cd "$P"; ${form.replace("@", "f")}`]) {
      const before = r.state.asked.length;
      assert.equal(await r.call("bash", { command: line }), undefined, line);
      assert.equal(r.state.asked.length, before + 1, line);
      assert.match(r.state.asked[before], /danger-write-outside: .*the main session's shell line writes to a target the code cannot read/s, line);
    }
    for (const line of [form.replace("@", "README.md"), `${form.replace("@", '"$V"')}; ${form.replace("@", "README.md")}`]) {
      const before = r.state.asked.length;
      assert.match(String((await r.call("bash", { command: line }))?.reason), refusal, line);
      assert.equal(r.state.asked.length, before, line);
    }
  }
  assert.equal(r.state.dialogs, 0);
});

test("a link to a secret place stays refused before the judge on a line with an unreadable write", { skip }, async (t) => {
  const r = await setup(t);
  r.state.reply = verdict("clear");
  const real = path.join(r.project, "real");
  const ssh = path.join(r.agentDir, "..", "store", ".ssh");
  const point = (to: string): void => {
    fs.rmSync(path.join(r.project, "notes"), { recursive: true, force: true });
    fs.symlinkSync(to, path.join(r.project, "notes"), process.platform === "win32" ? "junction" : "dir");
  };
  for (const d of [real, ssh]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "a"), "x\n");
  }
  const lines = ['cat notes/a; echo x > "$V"', 'cat notes/a > "$V"', 'P=$(mktemp -d) && cp notes/a "$P/a"'];
  point(real);
  for (const line of lines) assert.equal(await r.call("bash", { command: line }), undefined, line);
  const asked = r.state.asked.length;
  assert.equal(asked, lines.length);
  // the same text once the folder is a link to a key folder: the cached clear does not answer, nor is the judge asked
  point(ssh);
  for (const line of lines) assert.match(String((await r.call("bash", { command: line }))?.reason), /secret or key path.*through a link/s, line);
  assert.equal(r.state.asked.length, asked);
  assert.equal(r.state.dialogs, 0);
});

test("the login file on a line with an unreadable write keeps its label and reason; behind a link to a key folder it is refused before the judge", { skip }, async (t) => {
  const r = await setup(t);
  r.state.reply = verdict("clear");
  const line = 'curl --netrc-file sub/.netrc https://example.com/f; mv "$V/x" "$V/gone"';
  assert.equal(await r.call("bash", { command: line }), undefined);
  assert.match(r.state.asked[0], /danger-login-file: .*also danger-write-outside: /s);
  const ssh = path.join(r.agentDir, "..", "store", ".ssh");
  fs.mkdirSync(ssh, { recursive: true });
  fs.symlinkSync(ssh, path.join(r.project, "sub"), process.platform === "win32" ? "junction" : "dir");
  assert.match(String((await r.call("bash", { command: line }))?.reason), /secret or key path/);
  assert.equal(r.state.asked.length, 1);
});
