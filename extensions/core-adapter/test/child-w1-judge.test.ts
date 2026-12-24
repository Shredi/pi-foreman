import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig, RIG_PERMISSIONS } from "./_r11rig.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { trackedTmp } from "./_tmpbase.ts";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";

const GIT = "git rebase HEAD";
const REDIRECT = 'echo x > "$D/f"';

async function rig(t: TestContext, opts: { mode?: "judge" | "allow"; role?: "builder" | "reviewer"; reply: object }) {
  const askDir = trackedTmp("pf-w1-ask-");
  const saved = process.env[BINDINGS_ENV];
  const role = opts.role ?? "builder";
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-s", role, launchId: "L1", kind: "first", workspace: "", askDir } });
  t.after(() => { if (saved === undefined) delete process.env[BINDINGS_ENV]; else process.env[BINDINGS_ENV] = saved; });
  const calls: string[] = [];
  const registry = {
    find: () => ({ id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      calls.push(c.messages[0].content);
      return { content: [{ type: "text", text: JSON.stringify(opts.reply) }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const signal = new AbortController();
  const r = await r11Rig(t, {}, {
    child: true,
    ctx: { modelRegistry: registry, signal: signal.signal, [RIG_PERMISSIONS]: { mode: "auto", allow: ["Bash(*)"] } },
    config: { gate: { unclassified: opts.mode ?? "judge", childAsk: "parent" }, providers: { fake: { review: { model: "m" }, roles: { builder: { model: "fake/builder" }, reviewer: { model: "fake/reviewer" } } } } },
  });
  const askPath = path.join(askDir, "ask.md");
  const call = (command: string) => r.call("bash", { command });
  // Resolve a real ask rather than waiting out its deadline, even on the failing-first run.
  const callWithParent = async (command: string) => {
    let ask = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = setInterval(() => {
      if (!fs.existsSync(askPath) || ask) return;
      ask = fs.readFileSync(askPath, "utf8");
      fs.writeFileSync(path.join(askDir, "ruling-1.md"), "DENY\nfixture answer\n");
    }, 10);
    try {
      timer = setTimeout(() => signal.abort(), 5000);
      return { result: await call(command), ask };
    } finally {
      clearInterval(answer);
      clearTimeout(timer);
    }
  };
  return { calls, call, callWithParent, project: r.project, events: r.events };
}

for (const mode of ["judge", "allow"] as const) for (const role of ["builder", "reviewer"] as const) {
  test(`W1: ${role} and ${mode} still refuse unreadable Git -C before the judge, even with an allow-all rule`, async (t) => {
    const r = await rig(t, { role, mode, reply: { verdict: "clear", reason: "fixture judge must not be called" } });
    const v = await r.call('git -C "$D" commit -m x');
    assert.equal(r.calls.length, 0);
    assert.equal(v?.block, true);
    assert.match(v.reason ?? "", /child-write-outside/);
  });
}

test("W1.4: a child's write-only outside-write owner verdict refuses without the repeat stop", async (t) => {
  const r = await rig(t, { reply: { verdict: "owner", class: "outside-write", reason: "fixture unreadable target" } });
  for (let i = 0; i < 3; i++) {
    const { result, ask } = await r.callWithParent(REDIRECT);
    assert.equal(ask, "");
    assert.equal(result?.block, true);
    assert.match(result.reason ?? "", /danger-write-outside.*fixture unreadable target.*Nobody is asked/);
  }
  assert.equal(r.calls.length, 3);
  assert.equal(r.events("dialog").length, 0);
});

test("W1.4: another owner class on the same line still asks", async (t) => {
  const r = await rig(t, { reply: { verdict: "owner", class: "data-loss", reason: "fixture other class" } });
  const { result, ask } = await r.callWithParent(REDIRECT);
  assert.match(ask, /reason: fixture other class/);
  assert.match(result?.reason ?? "", /denied by the parent/);
});

test("W1.4: an outside-write owner verdict with danger-git still asks", async (t) => {
  const r = await rig(t, { reply: { verdict: "owner", class: "outside-write", reason: "fixture Git danger" } });
  const command = `${REDIRECT}; ${GIT}`;
  const o = gateEvaluate("bash", { command }, r.project, {
    env: (cwd) => baseFloorEnv(cwd, { child: true, writeRoots: [r.project] }),
    roots: () => ({ worktree: r.project, child: true, role: "builder", scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], tmpAccess: false }),
    unclassified: "judge",
  });
  assert.deepEqual(o.dangers, ["danger-write-outside", "danger-git"]);
  const { result, ask } = await r.callWithParent(command);
  assert.equal(r.calls.length, 1);
  assert.match(ask, /reason: fixture Git danger/);
  assert.match(result?.reason ?? "", /denied by the parent/);
});

