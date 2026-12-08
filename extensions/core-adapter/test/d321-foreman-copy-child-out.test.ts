// D321: the foreman's foreman_copy reads the kept output of its own children (child-out/<session>, all runs); another session's child-out stays refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { registerSafeOps, SAFE_OP_TOOLS } from "../safeops.ts";
import type { SafeOpsSession } from "../safeops.ts";
import { createKept, keptSessionDir } from "../childscratch.ts";
import { resolvePython } from "../python.ts";
import { defaultSpawner } from "../spawn.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "scripts", "safe_ops.py");
type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details: Record<string, unknown>; isError?: boolean }> };
const py = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const git = spawnSync("git", ["--version"]).status === 0;
const SKIP = !py.ok ? "no Python >= 3.13" : !git ? "no git" : false;

test("foreman_copy: a builder's kept output is copied after the run ended; another session's child-out is refused", { skip: SKIP }, async () => {
  const tmp = fs.realpathSync(mkTestTmp("pf-d321-"));
  try {
    const ws = path.join(tmp, "ws");
    const agent = path.join(tmp, "agent");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(agent, { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: ws }).status, 0);
    const mine1 = createKept(agent, "sessA", "launch1");
    const mine2 = createKept(agent, "sessA", "launch2");
    const other = createKept(agent, "sessB", "launchX");
    assert.ok(mine1 && mine2 && other);
    fs.writeFileSync(path.join(mine1, "script.sh"), "echo one\n");
    fs.writeFileSync(path.join(mine2, "script.sh"), "echo two\n");
    fs.writeFileSync(path.join(other, "script.sh"), "echo other\n");
    const dir = keptSessionDir(agent, "sessA");
    assert.equal(dir, path.dirname(mine1));
    const tools = new Map<string, Tool>();
    const session: SafeOpsSession = { python: py.ok ? py.info.executable : "/py", isChild: false, opsConfig: {}, handoffDirs: [dir!], trace: () => {} };
    registerSafeOps({ registerTool: (t: unknown) => void tools.set((t as Tool).name, t as Tool) } as never, { isChild: false, session: async () => session, script: SCRIPT, spawner: defaultSpawner, env: () => ({ PATH: process.env.PATH ?? "" }) });
    const call = (src: string, dst: string) => tools.get("foreman_copy")!.execute("id1", { src, dst }, undefined, undefined, { cwd: ws });
    for (const [i, m] of [mine1, mine2].entries()) {
      const ok = await call(path.join(m, "script.sh"), `s${i}.sh`);
      assert.equal(ok.isError, undefined, ok.content[0].text);
    }
    assert.equal(fs.readFileSync(path.join(ws, "s1.sh"), "utf8"), "echo two\n");
    const no = await call(path.join(other, "script.sh"), "o.sh");
    assert.equal(no.details.precondition, "outside_workspace");
    assert.ok(!fs.existsSync(path.join(ws, "o.sh")));
  } finally {
    rmTestTmp(tmp);
  }
});

test("foreman_copy description names the kept output of the foreman's own children", () => {
  const d = SAFE_OP_TOOLS.find((t) => t.name === "foreman_copy")!.description;
  assert.match(d, /kept output `\$FOREMAN_OUT` of its own children/);
});
