// The main session's shell line whose only refused targets are ones the shell write guard cannot read (`unresolvedOnly`) goes to the permission judge
// (`danger-write-outside`); a clear covers this one call, everything else refuses without a dialog. Real tool_call handlers and the real guard
// script, a fake judge; no command is executed.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { gateLogFile } from "../gatelog.ts";
import { resolvePython } from "../python.ts";
import { defaultSpawner, type Spawner } from "../spawn.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { r11Rig, type Block } from "./_r11rig.ts";
import { shPath } from "./_shpath.ts";

const pyRes = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const skip = !pyRes.ok;

type Reply = "clear" | "refuse" | "unsure" | "owner" | "timeout" | "provider_error" | "no_model" | "invalid_verdict";
const NO_CLEAR: Reply[] = ["refuse", "unsure", "owner", "timeout", "provider_error", "no_model", "invalid_verdict"];
const REPORTED = 'P=$(mktemp -d) && cd "$P" && touch x && mv x gone';
const PLAIN = 'mv "$P/x" "$P/gone"';
const refusal = /shell write into project files refused/;

async function setup(t: TestContext, o: { headless?: boolean; ceremony?: Record<string, unknown>; gate?: Record<string, unknown> } = {}) {
  const state = { reply: "clear" as Reply, asked: [] as string[], dialogs: 0, guardRuns: 0, during: undefined as (() => Promise<void>) | undefined };
  const modelRegistry = {
    find: () => (state.reply === "no_model" ? undefined : { id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async (_m: never, input: { messages: { content: string }[] }) => {
      state.asked.push(input.messages[0].content);
      await state.during?.();
      if (state.reply === "timeout") return new Promise<never>(() => undefined);
      if (state.reply === "provider_error") throw new Error("fixture provider error");
      const text = state.reply === "invalid_verdict" ? "not json" : JSON.stringify({ verdict: state.reply, ...(state.reply === "owner" ? { class: "outside-write" } : {}), reason: "fixture judge reason" });
      return { content: [{ type: "text", text }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const ui = { notify: () => undefined, setStatus: () => undefined, setWidget: () => undefined, confirm: async () => (state.dialogs++, true), select: async () => (state.dialogs++, "allow once"), input: async () => (state.dialogs++, "x") };
  const inner = probeSpawner();
  const spawner = ((...a: Parameters<Spawner>) => {
    if (JSON.stringify(a).includes("shell_write_guard")) state.guardRuns++;
    return inner(...a);
  }) as Spawner;
  const abort = new AbortController();
  t.after(() => abort.abort());
  const config = { gate: o.gate, providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/builder" } } } } };
  const rig = await r11Rig(t, o.ceremony ?? {}, { ctx: { ui, modelRegistry, signal: abort.signal, ...(o.headless ? { hasUI: false, mode: "print" } : {}) }, config, deps: { spawner } });
  const bash = (command: string): Promise<Block> => rig.call("bash", { command });
  const limitRows = () => (fs.existsSync(gateLogFile(rig.agentDir)) ? fs.readFileSync(gateLogFile(rig.agentDir), "utf8") : "").split("\n").filter((l) => /judge-limit-(row|total)/.test(l));
  return { ...rig, state, bash, limitRows };
}

test("a cleared line whose target the guard cannot read runs, with one judge look and one guard run", { skip }, async (t) => {
  for (const line of [REPORTED, PLAIN]) {
    const r = await setup(t);
    assert.equal(await r.bash(line), undefined, line);
    assert.equal(r.state.asked.length, 1);
    assert.match(r.state.asked[0], /danger-write-outside: /);
    assert.match(r.state.asked[0], /clear only when the line itself shows/);
    assert.equal(r.state.guardRuns, 1, "the script does not run twice for one line");
    assert.deepEqual(r.events("shell_write_refused"), [], "a cleared line is not traced as refused");
  }
});

test("with gate.unclassified allow nothing names the line, and the unreadable write is still judged", { skip }, async (t) => {
  const r = await setup(t, { gate: { unclassified: "allow" } });
  assert.equal(await r.bash(PLAIN), undefined);
  assert.match(r.state.asked[0], /why it is on the list: danger-write-outside: /);
  r.state.reply = "refuse";
  assert.match(String((await r.bash('cd "$P"; mv x gone'))?.reason), refusal);
  assert.equal(r.state.asked.length, 2);
  assert.equal((await r.bash("echo x > README.md"))?.block, true);
  assert.equal(r.state.asked.length, 2, "a write the guard can read is not judged");
  assert.equal(r.state.guardRuns, 3, "one guard run per line");
});

test("a project write a built-in allow covers is still refused by the later handler, without a judge look", { skip }, async (t) => {
  const r = await setup(t);
  assert.match(String((await r.bash("touch README.md"))?.reason), refusal);
  assert.ok(r.events("guard").some((e) => e.decision === "allowed" && e.rule === "default-write-in"), "the gate itself allowed the line");
  assert.equal(r.state.asked.length, 0);
});

test("an inner codemode call is cleared under its own id", { skip }, async (t) => {
  const r = await setup(t);
  assert.equal(await r.fire("tool_call", { toolName: "bash", toolCallId: "cm1/1", input: { command: PLAIN } }), undefined);
  assert.equal(r.state.asked.length, 1);
});

test("a clear covers neither another line nor a line changed after it", { skip }, async (t) => {
  const r = await setup(t);
  assert.equal(await r.bash(PLAIN), undefined);
  r.state.reply = "refuse";
  assert.equal((await r.bash('mv "$Q/x" "$Q/gone"'))?.block, true);
  // the gate handler clears the call, then the command text changes before the second handler reads it
  r.state.reply = "clear";
  const [gate, ...later] = r.handlersOf("tool_call");
  const event = { toolName: "bash", toolCallId: "swap1", input: { command: 'mv "$P/y" "$P/gone"' } };
  assert.equal(await gate(event, r.ctx), undefined);
  let res: Block;
  for (const h of later) res ??= (await h({ ...event, input: { command: 'mv README.md "$P/gone"' } }, r.ctx)) as Block;
  assert.match(String(res?.reason), refusal);
  // the entry was taken: the same id and the cleared text do not pass again without a new look
  res = undefined;
  for (const h of later) res ??= (await h({ ...event, input: { command: 'mv "$P/y" "$P/gone"' } }, r.ctx)) as Block;
  assert.match(String(res?.reason), refusal);
});

test("a clear does not survive a reload", { skip }, async (t) => {
  const a = await setup(t);
  const event = { toolName: "bash", toolCallId: "reload1", input: { command: PLAIN } };
  assert.equal(await a.handlersOf("tool_call")[0](event, a.ctx), undefined);
  const b = await setup(t);
  let res: Block;
  for (const h of b.handlersOf("tool_call").slice(1)) res ??= (await h(event, b.ctx)) as Block;
  assert.match(String(res?.reason), refusal);
});

/** The handlers after the gate handler, in order; the first block wins. */
async function later(r: Awaited<ReturnType<typeof setup>>, event: unknown, ctx: unknown = r.ctx): Promise<Block> {
  let res: Block;
  for (const h of r.handlersOf("tool_call").slice(1)) res ??= (await h(event, ctx)) as Block;
  return res;
}

for (const reason of ["resume", "fork"]) {
  for (const events of [["session_shutdown", "session_start"], ["session_shutdown"], ["session_start"]]) {
    test(`a clear does not survive ${events.join(" and ")} with reason ${reason} in the same extension instance`, { skip }, async (t) => {
      const r = await setup(t);
      const event = { toolName: "bash", toolCallId: `${reason}1`, input: { command: PLAIN } };
      assert.equal(await r.handlersOf("tool_call")[0](event, r.ctx), undefined);
      for (const name of events) for (const h of r.handlersOf(name)) await h({ type: name, reason }, r.ctx);
      assert.match(String((await later(r, event))?.reason), refusal);
    });
  }
}

test("a clear ends with its call when the later handler blocks early or throws", { skip }, async (t) => {
  const r = await setup(t);
  const call = (id: string) => ({ toolName: "bash", toolCallId: id, input: { command: PLAIN } as Record<string, unknown> });
  const gate = r.handlersOf("tool_call")[0];
  const blocked = call("early1");
  assert.equal(await gate(blocked, r.ctx), undefined);
  blocked.input.extra = "added after the gate";
  assert.match(String((await later(r, blocked))?.reason), /changed after the permission gate checked it/);
  assert.match(String((await later(r, call("early1")))?.reason), refusal);

  const thrown = call("early2");
  assert.equal(await gate(thrown, r.ctx), undefined);
  const broken = Object.create(r.ctx, { cwd: { get: () => { throw new Error("fixture: no folder"); } } }) as unknown;
  await assert.rejects(later(r, thrown, broken), /fixture: no folder/);
  assert.match(String((await later(r, thrown))?.reason), refusal);

  // a normal cleared call runs exactly once
  const normal = call("early3");
  assert.equal(await gate(normal, r.ctx), undefined);
  assert.equal(await later(r, normal), undefined);
  assert.match(String((await later(r, normal))?.reason), refusal);
});

for (const name of ["session_shutdown", "session_start"]) {
  test(`a clear the judge gives after ${name} lets nothing pass`, { skip }, async (t) => {
    const r = await setup(t);
    const event = { toolName: "bash", toolCallId: "late1", input: { command: PLAIN } };
    r.state.during = async () => {
      for (const h of r.handlersOf(name)) await h({ type: name, reason: "resume" }, r.ctx);
    };
    await r.handlersOf("tool_call")[0](event, r.ctx);
    assert.equal(r.state.asked.length, 1);
    assert.match(String((await later(r, event))?.reason), refusal);
  });
}

/** A line the judge first sees as a network read only: `work/sub` does not exist yet, so the guard has nothing to refuse. */
async function clearedCopy(t: TestContext) {
  const r = await setup(t);
  const work = path.join(r.handoff("h1", "child"), "work");
  fs.mkdirSync(path.join(work, "real"), { recursive: true });
  const line = 'curl -s https://example.com > /dev/null && cp "$SRC" "$PI_FOREMAN_HANDOFF_DIR/work/sub"';
  assert.equal(await r.bash(line), undefined);
  assert.equal(r.state.asked.length, 1);
  assert.doesNotMatch(r.state.asked[0], /danger-write-outside/);
  r.state.reply = "refuse";
  const link = (to: string): void => fs.symlinkSync(to, path.join(work, "sub"), process.platform === "win32" ? "junction" : "dir");
  return { r, line, link, work };
}

test("a cached clear does not cover the same line once its folder is a link and the write cannot be read", { skip }, async (t) => {
  const { r, line, link, work } = await clearedCopy(t);
  link(path.join(work, "real"));
  assert.match(String((await r.bash(line))?.reason), refusal);
  assert.equal(r.state.asked.length, 2, "the judge is asked again");
  assert.match(r.state.asked[1], /also danger-write-outside: /);
  r.state.reply = "clear";
  assert.equal(await r.bash(line), undefined);
  assert.equal(r.state.asked.length, 3);
  assert.equal(await r.bash(line), undefined);
  assert.equal(r.state.asked.length, 3, "the same labels are still served from the cache");
});

test("the same line is refused with no judge look once its folder is a link to the project", { skip }, async (t) => {
  const { r, line, link } = await clearedCopy(t);
  link(r.project);
  assert.match(String((await r.bash(line))?.reason), refusal);
  assert.equal(r.state.asked.length, 1);
});

test("git that writes in the workspace is refused with no judge look when it cannot be read", { skip }, async (t) => {
  const r = await setup(t);
  for (const line of ['git rm "$V"', 'git mv "$A" "$B"', 'git -C src rm "$V"', 'git --work-tree=src rm "$V"', 'git -C "$P" rm "$V"', "find . -execdir touch f \\;"]) {
    assert.match(String((await r.bash(line))?.reason), refusal, line);
    assert.equal(r.state.asked.length, 0, line);
    assert.equal(r.state.dialogs, 0, line);
  }
});

test("no clear refuses with both reasons, without a dialog and without a limit question, whatever the cause", { skip }, async (t) => {
  for (const reply of NO_CLEAR) {
    const r = await setup(t, reply === "timeout" ? { gate: { reviewTimeoutMs: 200 } } : {});
    r.state.reply = reply;
    for (let i = 0; i < 4; i++) {
      const res = await r.bash(`mv "$P/x${i}" "$P/gone"`);
      assert.equal(res?.block, true, reply);
      assert.match(String(res?.reason), refusal, reply);
      assert.match(String(res?.reason), reply === "no_model" ? /no permission judge model/ : /pi-foreman: refused: /, reply);
      if (["refuse", "unsure", "owner"].includes(reply)) assert.match(String(res?.reason), /fixture judge reason/);
    }
    assert.equal(r.state.dialogs, 0, reply);
    assert.deepEqual(r.limitRows(), [], reply);
  }
});

test("a second danger on the line keeps its place, the judge sees both reasons, and no clear still asks nobody", { skip }, async (t) => {
  const lines: [string, string][] = [   // [the line's first label, the line]; a curl that sends data also carries danger-net-write
    ["danger-unknown-program", 'curl -X POST -d a=b https://example.com/x; echo x > ".workflow/$V"'],
    ["danger-remote", 'ssh host.example uptime; echo x > ".workflow/$V"'],
    ["danger-delete-unknown-target", 'rm -rf "$V"'],
  ];
  for (const [label, line] of lines) {
    for (const reply of NO_CLEAR) {
      const r = await setup(t, reply === "timeout" ? { gate: { reviewTimeoutMs: 200 } } : {});
      r.state.reply = reply;
      for (let i = 0; i < 4; i++) assert.match(String((await r.bash(`${line} # ${i}`))?.reason), refusal, `${label} ${reply}`);
      assert.equal(r.state.dialogs, 0, `${label} ${reply}`);
      assert.deepEqual(r.limitRows(), [], `${label} ${reply}`);
      if (reply === "refuse") assert.match(r.state.asked[0], new RegExp(`${label}: .*also danger-write-outside: `, "s"));
    }
    const r = await setup(t);
    assert.equal(await r.bash(line), undefined, `${label}: one clear covers both`);
    assert.equal(r.state.asked.length, 1);
  }
});

test("refused unreadable writes do not move the refusal limit of other calls", { skip }, async (t) => {
  const r = await setup(t);
  r.state.reply = "refuse";
  for (let i = 0; i < 3; i++) await r.bash(`mv "$P/x${i}" "$P/gone"`);
  for (let i = 0; i < 2; i++) assert.equal((await r.bash(`git branch -D topic-${i}`))?.block, true);
  assert.equal(r.state.dialogs, 0);
  await r.bash("git branch -D topic-2");
  assert.equal(r.state.dialogs, 1, "the third counted refusal asks");
});

test("a write the guard can read, git and globs in an unknown folder, inline code and an ask result stay refused with no judge look", { skip }, async (t) => {
  const r = await setup(t);
  for (const line of [
    "echo x > README.md",
    'echo x > "$V"; echo y > README.md',
    `cd "$P"; touch f; echo x > ${shPath(r.project)}/README.md`,
    'mv README.md "$P/gone"',
    'D=src; echo x > "$D/a.ts"',
    'cd "$P"; git checkout -- f',
    'cd "$P"; rm *.txt',
    "cd \"$P\"; python3 -c \"open('f', 'w')\"",
    `echo x > ${shPath(r.agentDir)}/foreman.json; echo y > "$V/f"`,
  ]) {
    assert.equal((await r.bash(line))?.block, true, line);
    assert.equal(r.state.asked.length, 0, line);
    assert.equal(r.state.dialogs, 0, line);
  }
});

test("an unreadable write is judged the same headless and in the plan phase", { skip }, async (t) => {
  for (const o of [{ headless: true }, { ceremony: { default: "heavy", foremanEdits: "readonly" } }]) {
    const r = await setup(t, o);
    assert.equal(await r.bash(PLAIN), undefined);
    r.state.reply = "refuse";
    const res = await r.bash('mv "$P/z" "$P/gone"');
    assert.match(String(res?.reason), refusal);
    assert.equal(r.state.dialogs, 0);
  }
});

test("the own ruling file is refused before the judge sees the line", { skip }, async (t) => {
  const r = await setup(t);
  const dir = shPath(r.handoff("h1", "child"));
  const res = await r.bash(`echo ok > "${dir}/ruling.md"; echo x > "$V"`);
  assert.equal(res?.block, true);
  assert.equal(r.state.asked.length, 0);
  r.state.reply = "refuse";
  assert.equal((await r.bash('echo ok > "$H/ruling.md"'))?.block, true);
  assert.equal(r.state.dialogs, 0);
});
