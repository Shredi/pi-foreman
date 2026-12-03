// D281: a child's foreman_copy may read from its own scratch dir and from the kept output of its parent session (siblings, earlier runs); never another session's output.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { registerSafeOps, SAFE_OP_TOOLS } from "../safeops.ts";
import type { SafeOpsSession } from "../safeops.ts";
import { childCopySources } from "../childscratch.ts";
import { resolvePython } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "safe_ops.py");
type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown>; isError?: boolean }> };
const py = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const git = spawnSync("git", ["--version"]).status === 0;
const SKIP = !py.ok ? "no Python >= 3.13" : !git ? "no git" : false;

function fixture() {
  const tmp = fs.realpathSync(mkTestTmp("pf-d281-"));
  const ws = path.join(tmp, "ws");
  const kept = path.join(tmp, "agent", "pi-foreman", "child-out");
  const own = path.join(kept, "sessA", "launch2"); // $FOREMAN_OUT of this child
  const sibling = path.join(kept, "sessA", "launch1"); // an earlier launch of the same parent session
  const other = path.join(kept, "sessB", "launchX"); // another session
  const scratch = path.join(tmp, "scratch");
  for (const d of [ws, own, sibling, other, scratch]) fs.mkdirSync(d, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: ws }).status, 0);
  fs.writeFileSync(path.join(sibling, "probe.txt"), "sibling\n");
  fs.writeFileSync(path.join(other, "probe.txt"), "other\n");
  fs.writeFileSync(path.join(scratch, "note.txt"), "scratch\n");
  return { tmp, ws, kept, own, sibling, other, scratch };
}

function call(f: ReturnType<typeof fixture>) {
  const tools = new Map<string, Tool>();
  const session: SafeOpsSession = { python: py.ok ? py.info.executable : "/py", isChild: true, opsConfig: {}, trace: () => {} };
  registerSafeOps({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, {
    isChild: true,
    session: async () => session,
    script: SCRIPT,
    spawner: defaultSpawner,
    env: () => ({ PATH: process.env.PATH ?? "" }),
    childDstRoots: () => [f.scratch, f.own],
    childSrcRoots: async () => childCopySources(f.scratch, f.own),
  });
  return (params: Record<string, unknown>) => tools.get("foreman_copy")!.execute("id1", params, undefined, undefined, { cwd: f.ws });
}

test("childCopySources: own scratch and the parent-session folder only", () => {
  const f = fixture();
  try {
    assert.deepEqual(childCopySources(f.scratch, f.own), [f.scratch, path.join(f.kept, "sessA")]);
    assert.deepEqual(childCopySources(undefined, undefined), []);
    assert.deepEqual(childCopySources(f.scratch, path.join(f.tmp, "elsewhere")), [f.scratch], "an out dir outside child-out gives no session folder");
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("a child copies from its own scratch into its own out dir", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const r = await call(f)({ src: path.join(f.scratch, "note.txt"), dst: path.join(f.own, "note.txt") });
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.equal(fs.readFileSync(path.join(f.own, "note.txt"), "utf8"), "scratch\n");
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("a child copies a sibling launch's kept probe into its scratch", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const r = await call(f)({ src: path.join(f.sibling, "probe.txt"), dst: path.join(f.scratch, "probe.txt") });
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.equal(fs.readFileSync(path.join(f.scratch, "probe.txt"), "utf8"), "sibling\n");
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("another session's kept output is refused", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const r = await call(f)({ src: path.join(f.other, "probe.txt"), dst: path.join(f.scratch, "probe.txt") });
    assert.equal(r.details.precondition, "outside_workspace");
    assert.ok(!fs.existsSync(path.join(f.scratch, "probe.txt")));
  } finally {
    rmTestTmp(f.tmp);
  }
});

test("the foreman_copy tool text names the scratch and kept-output sources", () => {
  const text = SAFE_OP_TOOLS.find((t) => t.name === "foreman_copy")!.description;
  assert.match(text, /read from its own scratch dir, from the kept output of every child of the same parent session/);
});
