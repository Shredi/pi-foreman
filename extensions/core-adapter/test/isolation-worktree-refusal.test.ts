// T3 (test-wait, D13): every launch that asks for a pi-subagents isolation worktree (`worktree: true` or `isolation: "worktree"`, anywhere in the arguments) is
// refused whole by the launch gate, first in the launch path: before the pressure narrowing and before any binding or folder write; nested children included.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";
import { pressurePath } from "../pressure.ts";

process.env.PI_OFFLINE = "1";

type T = Parameters<typeof r11Rig>[0];
const TEXT = "isolation worktrees are not used: create a foreman worktree (foreman_worktree_add) and launch with cwd set to it";

async function rig(t: T, child = false) {
  const base = reviewAllowOpts();
  return r11Rig(t, {}, { ctx: base.ctx, config: base.config, child });
}
const setHigh = (agentDir: string): void => {
  const file = pressurePath(agentDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ level: "high", reasons: ["load"], at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), host: {} }));
};

const FORBIDDEN: [string, () => Record<string, unknown>][] = [
  ["single worktree: true", () => ({ agent: "builder", task: "go", worktree: true })],
  ["single isolation alias", () => ({ agent: "builder", task: "go", isolation: "worktree" })],
  ["explorer worktree: true", () => ({ agent: "explorer", task: "go", worktree: true })],
  ["tasks entry", () => ({ tasks: [{ agent: "builder", task: "a" }, { agent: "builder", task: "b", worktree: true }] })],
  ["chain entry", () => ({ chain: [{ agent: "builder", task: "a", isolation: "worktree" }] })],
  ["outer workflow arguments", () => ({ workflow: { steps: [{ agent: "builder", task: "a", worktree: true }] } })],
];

test("D13 (a): every shape that asks for an isolation worktree is refused with the foreman-worktree text", async (t) => {
  for (const [name, mk] of FORBIDDEN) {
    const r = await rig(t);
    const { res } = await r.launch(mk());
    assert.equal(res?.block, true, name);
    assert.ok(String(res?.reason).includes(TEXT), `${name}: ${res?.reason}`);
  }
});

test("D13 (a): the same shapes are refused in a nested child", async (t) => {
  for (const [name, mk] of FORBIDDEN) {
    const r = await rig(t, true);
    const { res } = await r.launch(mk());
    assert.equal(res?.block, true, name);
    assert.ok(String(res?.reason).includes(TEXT), `${name}: ${res?.reason}`);
  }
});

test("D13 (a): high load + a grouped launch whose second task has worktree: true → the whole launch is refused, nothing narrowed, bound or started", async (t) => {
  const r = await rig(t);
  setHigh(r.agentDir);
  // control: the same grouped launch without the forbidden key is narrowed by the load (the first task runs, the rest is queued)
  const ok: Record<string, unknown> = { tasks: [{ agent: "builder", task: "a" }, { agent: "builder", task: "b" }] };
  assert.equal((await r.launch(ok)).res, undefined);
  assert.equal((ok.tasks as unknown[]).length, 1);
  assert.equal(r.events("launch_narrowed").length, 1);

  const input: Record<string, unknown> = { tasks: [{ agent: "builder", task: "a" }, { agent: "builder", task: "b", worktree: true }] };
  const before = JSON.stringify(input);
  const { res } = await r.launch(input);
  assert.equal(res?.block, true);
  assert.ok(String(res?.reason).includes(TEXT), String(res?.reason));
  assert.equal(JSON.stringify(input), before, "the arguments are untouched: nothing narrowed, bound or rewritten");
  assert.equal(r.events("launch_narrowed").length, 1, "no further narrowing");
  assert.equal(r.events("launch_refused").some((e) => e.reason === "isolation_worktree"), true);
});

test("D13: a launch with worktree: false or cwd set to a foreman worktree is not refused", async (t) => {
  const r = await rig(t);
  const { res } = await r.launch({ agent: "explorer", task: "go", worktree: false, cwd: r.project });
  assert.ok(!res?.block || !String(res.reason).includes(TEXT), String(res?.reason));
});

// The effective launch: pi-subagents applies `worktree: true` from its config after the gate to every launch whose own `worktree` is unset.
const setDefault = (agentDir: string, worktree: unknown): void => {
  const file = path.join(agentDir, "extensions", "subagent", "config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ worktree }));
};

test("D13 (b): with worktree: true as pi-subagents' configured default a launch without worktree fields is refused; explicit false is not", async (t) => {
  for (const child of [false, true]) {
    const r = await rig(t, child);
    setDefault(r.agentDir, true);
    const { res } = await r.launch({ agent: "builder", task: "go" });
    assert.equal(res?.block, true, `child=${child}`);
    assert.ok(String(res?.reason).includes(TEXT), String(res?.reason));
    const grouped = await r.launch({ tasks: [{ agent: "builder", task: "a" }] });
    assert.equal(grouped.res?.block, true, "grouped");
    const off = await r.launch({ agent: "explorer", task: "go", worktree: false, cwd: r.project });
    assert.ok(!off.res?.block || !String(off.res.reason).includes(TEXT), "explicit false stays allowed");
  }
});

test("D13 (b): a default of false, an absent config or an invalid one refuses nothing", async (t) => {
  const r = await rig(t);
  for (const v of [false, "yes", undefined]) {
    setDefault(r.agentDir, v);
    const { res } = await r.launch({ agent: "builder", task: "go" });
    assert.ok(!res?.block || !String(res.reason).includes(TEXT), String(v));
  }
});
