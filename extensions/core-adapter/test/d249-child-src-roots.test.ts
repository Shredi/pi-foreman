// D249 addendum: a child's foreman_copy reads from the Pi install root and the bundled package roots (`childSrcRoots`) into its own scratch.
// Destinations stay the workspace and the child's own dirs; a move gets no source root; a refusal names the failing side.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { registerSafeOps } from "../safeops.ts";
import type { SafeOpsSession } from "../safeops.ts";
import { resolvePython } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";
import type { Spawner } from "../spawn.ts";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "safe_ops.py");
type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown>; isError?: boolean }> };

const py = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const git = spawnSync("git", ["--version"]).status === 0;
const SKIP = !py.ok ? "no Python >= 3.13" : !git ? "no git" : false;

function fixture() {
  const tmp = fs.realpathSync(mkTestTmp("pf-d249src-"));
  const ws = path.join(tmp, "ws");
  const install = path.join(tmp, "pi-install");
  const bundled = path.join(tmp, "pkg", "node_modules", "pi-subagents");
  const foreign = path.join(tmp, "foreign");
  const scratch = path.join(tmp, "scratch");
  for (const d of [ws, install, bundled, foreign, scratch]) fs.mkdirSync(d, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: ws }).status, 0);
  fs.writeFileSync(path.join(install, "types.d.ts"), "install\n");
  fs.writeFileSync(path.join(bundled, "index.js"), "bundled\n");
  fs.writeFileSync(path.join(foreign, "x.txt"), "foreign\n");
  return { tmp, ws, install, bundled, foreign, scratch };
}

function setup(f: ReturnType<typeof fixture>, srcRoots: string[] | null) {
  const tools = new Map<string, Tool>();
  const inputs: Record<string, unknown>[] = [];
  const spawner: Spawner = async (cmd, args, o) => {
    inputs.push(JSON.parse(o.input ?? "{}"));
    return defaultSpawner(cmd, args, o);
  };
  const session: SafeOpsSession = { python: py.ok ? py.info.executable : "/py", isChild: true, opsConfig: {}, trace: () => {} };
  registerSafeOps({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, {
    isChild: true,
    session: async () => session,
    script: SCRIPT,
    spawner,
    env: () => ({ PATH: process.env.PATH ?? "" }),
    childDstRoots: () => [f.scratch],
    ...(srcRoots ? { childSrcRoots: async () => srcRoots } : {}),
  });
  const call = (name: string, params: Record<string, unknown>) => tools.get(name)!.execute("id1", params, undefined, undefined, { cwd: f.ws });
  return { call, inputs };
}

test("a child copies a file from the install root and from a bundled root into its scratch", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const h = setup(f, [f.install, f.bundled]);
    const a = await h.call("foreman_copy", { src: path.join(f.install, "types.d.ts"), dst: path.join(f.scratch, "types.d.ts") });
    assert.equal(a.isError, undefined, a.content[0].text);
    assert.equal(fs.readFileSync(path.join(f.scratch, "types.d.ts"), "utf8"), "install\n");
    const b = await h.call("foreman_copy", { src: path.join(f.bundled, "index.js"), dst: path.join(f.scratch, "index.js") });
    assert.equal(b.isError, undefined, b.content[0].text);
    assert.deepEqual(h.inputs[0].srcRoots, [f.install, f.bundled]);
    assert.equal((h.inputs[0].args as Record<string, unknown>).srcRoots, undefined);
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("a source in a foreign dir is refused and the text names the source side", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const h = setup(f, [f.install, f.bundled]);
    const r = await h.call("foreman_copy", { src: path.join(f.foreign, "x.txt"), dst: path.join(f.scratch, "x.txt") });
    assert.equal(r.details.precondition, "outside_workspace");
    assert.match(r.content[0].text, /src resolves outside the workspace root/);
    assert.ok(!fs.existsSync(path.join(f.scratch, "x.txt")));
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("a destination in a foreign dir is refused and the text names the destination side", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const h = setup(f, [f.install, f.bundled]);
    const r = await h.call("foreman_copy", { src: path.join(f.install, "types.d.ts"), dst: path.join(f.foreign, "t.ts") });
    assert.equal(r.details.precondition, "outside_workspace");
    assert.match(r.content[0].text, /dst resolves outside the workspace root/);
    assert.ok(!fs.existsSync(path.join(f.foreign, "t.ts")));
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("a child's move from the install root is refused and sends no srcRoots", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const h = setup(f, [f.install]);
    const r = await h.call("foreman_move", { src: path.join(f.install, "types.d.ts"), dst: path.join(f.scratch, "m.ts") });
    assert.equal(r.details.precondition, "outside_workspace");
    assert.equal("srcRoots" in h.inputs[0], false);
    assert.ok(fs.existsSync(path.join(f.install, "types.d.ts")));
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("without the dep a child's copy sends no srcRoots (as before)", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const h = setup(f, null);
    const r = await h.call("foreman_copy", { src: path.join(f.install, "types.d.ts"), dst: path.join(f.scratch, "t.ts") });
    assert.equal(r.details.precondition, "outside_workspace");
    assert.equal("srcRoots" in h.inputs[0], false);
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("the child gate lets foreman_copy read from an install root into its scratch", () => {
  const base = fs.realpathSync(mkTestTmp("pf-d249gate-"));
  try {
    const wt = path.join(base, "wt");
    const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
    const inst = path.join(base, "pi-install");
    for (const d of [wt, scr, inst]) fs.mkdirSync(d, { recursive: true });
    const roots = { worktree: wt, scratch: [scr], tmp: [], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [inst], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: false } as never;
    const r = gateEvaluate("foreman_copy", { src: path.join(inst, "types.d.ts"), dst: path.join(scr, "types.d.ts") }, wt, { env: (c) => baseFloorEnv(c, { child: true }), roots: () => roots }).result as { block?: boolean } | undefined;
    assert.notEqual(r?.block, true);
  } finally {
    rmTestTmp(base);
  }
});
