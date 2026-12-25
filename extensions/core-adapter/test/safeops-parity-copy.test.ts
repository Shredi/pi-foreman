import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import { defaultSpawner, type Spawner } from "../spawn.ts";
import { resolvePython } from "../python.ts";
import { parityCopySources, runSafeOp } from "../safeops.ts";
import { quoteWord } from "../testruntool.ts";
import { bashPath } from "./_bashpath.ts";
import { gateOutcome, r11Rig } from "./_r11rig.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const script = fileURLToPath(new URL("../../../scripts/safe_ops.py", import.meta.url));
const py = await resolvePython({ envPath: process.env.PI_FOREMAN_PYTHON, platform: process.platform, spawner: defaultSpawner });
const dirLink = process.platform === "win32" ? "junction" : "dir";

function python(): string {
  assert.ok(py.ok, `Parity copy tests require Python >= 3.13; set PI_FOREMAN_PYTHON. ${py.rejected.join("; ")}`);
  return py.info.executable;
}
type Result = { isError?: boolean; content: { text: string }[]; details: { precondition?: string } };
type Tool = { name: string; description: string; execute: (id: string, input: { src: string; dst: string }, signal: undefined, update: undefined, ctx: unknown) => Promise<Result> };

async function fixture(t: TestContext, spawner?: Spawner) {
  const scratch = fs.realpathSync(mkTestTmp("pf-copy-parity-scratch-"));
  const old = process.env[BINDINGS_ENV];
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent", role: "builder", launchId: "copy", scratch, workspace: "" } });
  t.after(() => {
    if (old === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = old;
    rmTestTmp(scratch);
  });
  const tools = new Map<string, Tool>();
  const rig = await r11Rig(t, {}, { child: true, piExtra: { registerTool: (tool: Tool) => tools.set(tool.name, tool) }, ...(spawner ? { deps: { spawner: probeSpawner(spawner) } } : {}) });
  const parity = path.join(rig.agentDir, "pi-foreman", "state", "parity");
  const live = (name: string, leaf = "sample") => path.join(parity, name, leaf);
  const file = (name: string, text = "sample\n") => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, text);
    return name;
  };
  const execute = (src: string, dst: string, name = "foreman_copy") => tools.get(name)!.execute("copy", { src, dst }, undefined, undefined, rig.ctx);
  return { scratch, rig, parity, live, file, execute, tools };
}

test("the copy tool description names both added source folders", async (t) => {
  const f = await fixture(t);
  for (const dir of ["state/parity/corpus", "state/parity/blobs"]) {
    assert.ok(f.tools.get("foreman_copy")?.description.includes(dir), dir);
    assert.ok(!f.tools.get("foreman_move")?.description.includes(dir), dir);
  }
});

test("a child copies parity corpus and blobs through the registered tool into its scratch", async (t) => {
  python();
  const f = await fixture(t);
  for (const dir of ["corpus", "blobs"]) {
    const src = f.file(f.live(dir), dir);
    const dst = path.join(f.scratch, dir);
    assert.equal((await f.rig.call("foreman_copy", { src, dst }))?.block, undefined, src);
    const r = await f.execute(src, dst);
    assert.equal(r.isError, undefined, r.content[0].text);
    assert.equal(fs.readFileSync(dst, "utf8"), dir);
  }
  const start = f.rig.trace().length;
  const words = [f.live("corpus"), path.join(f.scratch, "shell-copy")].map((p) => quoteWord(bashPath(p)));
  await f.rig.call("bash", { command: `cp ${words.join(" ")}` });
  assert.doesNotMatch(gateOutcome(f.rig.trace().slice(start)), /^allowed:default-/);
});

test("parity copy refuses neighbouring, outside, linked, missing and write destinations", async (t) => {
  python();
  const f = await fixture(t);
  const corpus = path.join(f.parity, "corpus");
  const blobs = path.join(f.parity, "blobs");
  const sample = f.file(f.live("corpus"));
  const key = f.file(path.join(f.parity, "mask.key"));
  const outcome = f.file(f.live("shadow", "outcome.json"));
  const neighbour = f.file(f.live("corpus-x"));
  const outside = f.file(path.join(f.rig.agentDir, "elsewhere", "sample"));
  const outDir = path.dirname(outside);
  fs.symlinkSync(outDir, path.join(corpus, "link"), dirLink);
  fs.symlinkSync(outDir, blobs, dirLink);
  const dst = path.join(f.scratch, "refused");
  const rows = [key, outcome, f.parity, neighbour, `${corpus}${path.sep}..${path.sep}mask.key`, f.live("corpus/link"), f.live("blobs"), outside];
  for (const src of rows) {
    const r = await f.execute(src, dst);
    assert.equal(r.details.precondition, "outside_workspace", `${src}: ${r.content[0].text}`);
    assert.ok(!fs.existsSync(dst));
  }
  const move = await f.execute(sample, dst, "foreman_move");
  assert.equal(move.details.precondition, "outside_workspace", move.content[0].text);
  assert.ok(fs.existsSync(sample));
  const write = path.join(corpus, "write");
  assert.equal((await f.rig.call("write", { path: write, content: "sample" }))?.block, true);
  assert.equal((await f.execute(f.file(path.join(f.rig.project, "sample")), write)).details.precondition, "outside_workspace");
  assert.ok(!fs.existsSync(write));
  fs.unlinkSync(blobs);
  assert.equal((await f.execute(f.live("blobs"), dst)).details.precondition, "src_missing");
  fs.renameSync(corpus, `${corpus}-old`);
  fs.symlinkSync(outDir, corpus, dirLink);
  assert.equal((await f.execute(f.live("corpus"), dst)).details.precondition, "outside_workspace");
  assert.ok(!fs.existsSync(dst));
});

for (const name of ["corpus", "blobs"]) for (const swapped of ["root", "ancestor"]) for (const kind of ["file", "directory"]) {
  test(`safe_ops.py refuses a ${kind} below the approved ${name} after its ${swapped} is redirected`, async (t) => {
    const tmp = fs.realpathSync.native(mkTestTmp("pf-parity-approved-"));
    t.after(() => rmTestTmp(tmp));
    const agent = path.join(tmp, "agent");
    const parity = path.join(agent, "pi-foreman", "state", "parity");
    const root = path.join(parity, name);
    const cwd = path.join(tmp, "workspace");
    fs.mkdirSync(cwd);
    const src = path.join(root, "sample");
    const dst = path.join(cwd, "copied");
    const replaced = swapped === "root" ? root : parity;
    const target = path.join(tmp, "redirect");
    const alternate = path.join(target, path.relative(replaced, src));
    for (const leaf of [src, alternate]) {
      const file = kind === "file" ? leaf : path.join(leaf, "inside.txt");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "sample");
    }
    const pinnedSrcRoots = parityCopySources(agent);
    assert.deepEqual(pinnedSrcRoots, [root]);
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const copy = () => runSafeOp({ python: python(), script, op: "copy", args: { src, dst }, cwd, config: {}, env, spawner: defaultSpawner, pinnedSrcRoots });
    const unchanged = await copy();
    assert.equal(unchanged.kind, "ran", JSON.stringify(unchanged));
    assert.equal(fs.readFileSync(kind === "file" ? dst : path.join(dst, "inside.txt"), "utf8"), "sample");
    fs.rmSync(dst, { recursive: true });
    fs.renameSync(replaced, `${replaced}-old`);
    fs.symlinkSync(target, replaced, dirLink);
    const redirected = await copy();
    assert.deepEqual({ precondition: redirected.kind === "precondition" ? redirected.precondition : redirected.kind, dstExists: fs.existsSync(dst) }, { precondition: "outside_workspace", dstExists: false });
  });
}

test("the registered copy refuses a parity root swapped just before safe_ops.py starts", async (t) => {
  python();
  let swap: (() => void) | undefined;
  const f = await fixture(t, (command, args, options) => {
    if (args.includes(script) && swap) {
      swap();
      swap = undefined;
    }
    return defaultSpawner(command, args, options);
  });
  const src = f.file(f.live("corpus"));
  const corpus = path.dirname(src);
  const target = path.dirname(f.file(path.join(f.rig.agentDir, "elsewhere", "sample")));
  const dst = path.join(f.scratch, "swapped");
  assert.equal((await f.rig.call("foreman_copy", { src, dst }))?.block, undefined);
  swap = () => {
    fs.renameSync(corpus, `${corpus}-old`);
    fs.symlinkSync(target, corpus, dirLink);
  };
  const result = await f.execute(src, dst);
  assert.equal(swap, undefined, "the spawner ran the swap");
  assert.deepEqual({ precondition: result.details.precondition, dstExists: fs.existsSync(dst) }, { precondition: "outside_workspace", dstExists: false }, result.content[0].text);
});
