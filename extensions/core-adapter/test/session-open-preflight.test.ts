// D246: with `preflightSpawner` set (production), a local open runs `open --check-only` before the dialog; a refusal shows at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerSessionOpenTool, SESSION_OPEN_TOOL } from "../session.ts";
import type { SpawnResult } from "../spawn.ts";
import { sleep } from "./_session-open-rig.ts";

type Res = { content: { text: string }[]; details: { decision?: string }; isError?: boolean };

function setup(preflight: (args: string[]) => SpawnResult) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-open-preflight-")));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(root, "b.md"), "# Title\nbody\n");
  const main: string[][] = [];
  const pre: string[][] = [];
  const confirms: string[] = [];
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<Res> }>();
  const pi = { events: undefined, getCommands: () => [], registerTool: (t: { name: string; execute: never }) => void tools.set(t.name, t), sendMessage: () => {} };
  registerSessionOpenTool(pi as never, {
    spawner: async (_c, args) => (main.push(args), { code: 0, stdout: "handoff: x", stderr: "", timedOut: false }),
    preflightSpawner: async (_c, args) => (pre.push(args), preflight(args)),
    pkgRoot: "/pkg",
    session: async () => ({ id: "s1", isChild: false, cwd: root, agentDir, python: "/py", config: { sessions: { confirmWaitSeconds: 0.05 } } }),
  });
  const answers: ((y: boolean) => void)[] = [];
  const ctx = { hasUI: true, mode: "tui", isIdle: () => true, ui: { confirm: (title: string) => new Promise<boolean>((resolve) => (confirms.push(title), answers.push(resolve))) } };
  const call = (params: Record<string, unknown>) => tools.get(SESSION_OPEN_TOOL)!.execute("c1", { label: "demo", brief: "b.md", ...params }, undefined, undefined, ctx);
  return { root, main, pre, confirms, answers, call, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

async function until(f: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !f(); i++) await sleep(25);
  assert.ok(f(), "waited 5 s");
}

const refuse = (): SpawnResult => ({ code: 1, stdout: "", stderr: "pi-foreman session: --worktree needs a remote named origin in /r", timedOut: false });
const good = (): SpawnResult => ({ code: 0, stdout: "ok", stderr: "", timedOut: false });

test("a failed preflight returns the refusal, raises no dialog and runs no open", async () => {
  const r = setup(refuse);
  try {
    const res = await r.call({ worktree: true });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /^session open refused \[precheck\]: .*remote named origin/);
    assert.equal(r.confirms.length, 0);
    assert.equal(r.main.length, 0);
    assert.ok(r.pre[0].includes("--check-only") && r.pre[0].includes("--worktree"));
  } finally {
    r.cleanup();
  }
});

test("a good preflight goes on to the dialog and then the real open (no --check-only)", async () => {
  const r = setup(good);
  try {
    const p = r.call({});
    await until(() => r.confirms.length === 1);
    r.answers[0](true);
    const res = await p;
    assert.equal(res.details.decision, "opened");
    assert.equal(r.main.length, 1);
    assert.ok(!r.main[0].includes("--check-only"));
  } finally {
    r.cleanup();
  }
});

test("a machine open and a dry run run no preflight", async () => {
  const r = setup(refuse);
  try {
    const dry = await r.call({ dryRun: true });
    assert.equal(dry.details.decision, "opened");
    const p = r.call({ machine: "beta", cwd: "/remote" });
    await until(() => r.confirms.length === 1);
    assert.equal(r.pre.length, 0);
    r.answers[0](false);
    await p;
  } finally {
    r.cleanup();
  }
});

test("a second call while the dialog is pending answers pending without a second preflight", async () => {
  const r = setup(good);
  try {
    const first = await r.call({});
    assert.equal(first.details.decision, "pending");
    const again = await r.call({});
    assert.equal(again.details.decision, "pending");
    assert.equal(r.pre.length, 1);
    assert.equal(r.confirms.length, 1);
    r.answers[0](false);
    await sleep(20);
  } finally {
    r.cleanup();
  }
});
