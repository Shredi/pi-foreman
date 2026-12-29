// What makes a record count in the shadow run: empty envelopes, words of the script itself, the port's probe of the temp folder, folders that
// were there before the run, and the live values of foreman_pressure. Made-up scripts through the real recorder and the real replay.
import { after, afterEach, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { HOOK_PATH } from "../parityflag.mjs";
import { blobsDir, corpusDir, type RecordRef } from "../paritycorpus.ts";
import {
  Normaliser,
  applyVolatile,
  blobText,
  compareObserved,
  emptyRecord,
  finalState,
  fromHookRecord,
  judge,
  type Effect,
  type Observed,
  type ParityRecord,
  type PortIo,
  type PortMain,
  type Sandbox,
} from "../paritykit.ts";
import { PORTS, moduleData } from "../parity-ports.ts";
import { shadowRecord, withParentFolders, type OutcomeLine } from "../parityreplay.ts";
import { appendOutcome } from "../paritywork.ts";
import type { PythonInfo } from "../python.ts";
import { needPython } from "./_parity.ts";
import { cleanup, mk, record, TOY_ECHO, world, writeScript, type World } from "./_shadow-world.ts";

const TERMINAL = "0123456789abcdef".repeat(2);
const NL = process.platform === "win32" ? "\r\n" : "\n";
const savedScripts = process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR;
afterEach(() => {
  delete PORTS.toycount;
});
after(() => {
  if (savedScripts === undefined) delete process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR;
  else process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = savedScripts;
  cleanup();
});

interface Toy {
  py: PythonInfo;
  w: World;
  ref: RecordRef;
}
/** One record of a made-up script `toycount`. */
async function toy(t: TestContext, script: string, env: Record<string, string> = {}, prepare?: (w: World) => void): Promise<Toy | undefined> {
  const py = await needPython(t);
  if (!py) return undefined;
  const w = world();
  prepare?.(w);
  writeScript(w, "toycount", script);
  process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
  return { py, w, ref: record(py, w, "toycount", ["a"], env) };
}
const port = (main: PortMain): void => {
  PORTS.toycount = { load: async () => main, files: [], ops: ["a"] } as never;
};
const shadow = (x: Toy, python: PythonInfo | null = x.py): Promise<OutcomeLine> => shadowRecord({ parityDir: x.w.pdir, ref: x.ref, tmpDir: mk("pt-"), python });
const fileOf = (x: Toy): string => path.join(corpusDir(x.w.pdir), x.ref.module, x.ref.day, `${x.ref.id}.json`);
const readRecord = (x: Toy): Record<string, unknown> & { flags2: Record<string, boolean> } => JSON.parse(fs.readFileSync(fileOf(x), "utf8"));
const got = (l: OutcomeLine): unknown[] => [l.outcome, l.faithful, l.reason];

describe("an envelope is never replayed", () => {
  const empty = { stdin: null, stdout: null, stderr: null, reads: [], lists: [], children: [], effects: [] };
  test("without a flag: skipped as envelope; masked: masked; a flag keeps its own reason", async (t) => {
    const x = await toy(t, TOY_ECHO);
    if (!x) return;
    const full = readRecord(x);
    const as = async (flags: Record<string, boolean>, over: Record<string, unknown> = empty): Promise<unknown[]> => {
      fs.writeFileSync(fileOf(x), JSON.stringify({ ...full, ...over, flags2: { ...full.flags2, partialIO: false, ...flags } }));
      return got(await shadow(x, null)); // a replay attempt would say no-python
    };
    assert.deepEqual(await as({}), ["skipped", false, "envelope"]);
    assert.deepEqual(await as({ masked: true }), ["masked", false, undefined]);
    for (const flag of ["capped", "network", "detached"]) {
      assert.deepEqual(await as({ [flag]: true }), ["skipped", false, flag]);
      assert.deepEqual(await as({ [flag]: true, masked: true }), ["masked", false, undefined], flag);
    }
    assert.deepEqual(await as({}, { ...empty, effects: full.effects }), ["skipped", false, "no-python"], "a record that did something is no envelope");
  });
});

describe("a masked record of any module", () => {
  test("not faithful: masked, with the reason of the replay", async (t) => {
    const x = await toy(t, "import os\nprint(os.urandom(6).hex())\n", { HC_TERMINAL_ID: TERMINAL });
    if (!x) return;
    assert.equal(readRecord(x).flags2.masked, true);
    assert.deepEqual(got(await shadow(x)), ["masked", false, "stdout"]);
  });
  test("a long word of the script itself is restored from the script; the stored record stays masked", async (t) => {
    const x = await toy(t, 'import json\nprint(json.dumps({"permissionDecisionReason": "no"}))\n');
    if (!x) return;
    port(async () => ({ exit: 0, stdout: `{"permissionDecisionReason": "no"}${NL}`, stderr: "" }));
    const before = fs.readFileSync(fileOf(x), "utf8");
    assert.equal(readRecord(x).flags2.masked, true, "24 letters look like a token to the recorder");
    const line = await shadow(x);
    assert.deepEqual(got(line), ["equal", true, undefined], JSON.stringify(line));
    assert.equal(fs.readFileSync(fileOf(x), "utf8"), before);
  });
  test("a long setting name of the packaged defaults is restored and leaves no trace on disk", async (t) => {
    const defaults = path.join(path.dirname(HOOK_PATH), "..", "config", "foreman.defaults.json");
    const name = Object.keys((JSON.parse(fs.readFileSync(defaults, "utf8")) as { ceremony: Record<string, unknown> }).ceremony).find((k) => /^[A-Za-z]{24,}$/.test(k));
    assert.ok(name, "the defaults hold a name the recorder takes for a token");
    // the script reads the name from the file, as foreman_config does; its own text does not hold it
    const x = await toy(t, `import json\nd = json.load(open(${JSON.stringify(defaults)}, encoding="utf-8"))["ceremony"]\nprint([k for k in d if len(k) >= 24])\n`);
    if (!x) return;
    assert.equal(readRecord(x).flags2.masked, true);
    const before = fs.readFileSync(fileOf(x), "utf8");
    const line = await shadow(x);
    assert.deepEqual(got(line), ["skipped", true, "no-port"], JSON.stringify(line));
    assert.equal(fs.readFileSync(fileOf(x), "utf8"), before);
    appendOutcome(x.w.pdir, line);
    const files = fs.readdirSync(x.w.pdir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
    assert.ok(files.length > 3);
    assert.deepEqual(files.filter((f) => fs.readFileSync(f).includes(name)), []);
  });
  test("a long word of neither public file stays hidden", async (t) => {
    const x = await toy(t, 'import os\nprint(os.environ["HC_WORD"] + str(len(os.environ["HC_WORD"])))\n', { HC_WORD: `word${"Qx".repeat(12)}` });
    if (!x) return;
    assert.deepEqual(got(await shadow(x)), ["masked", false, "stdout"]);
  });
});

describe("the port's probe of the temp folder", () => {
  /** Python probes the folder too (`gettempdir`); the recorder drops that probe. */
  const PROBING = 'import os, tempfile\nopen(os.path.join(tempfile.gettempdir(), "kept"), "w").close()\nprint("ok")\n';
  const run = async (t: TestContext, body: (io: PortIo, tmp: string) => void): Promise<OutcomeLine | undefined> => {
    const x = await toy(t, PROBING, {}, (w) => fs.writeFileSync(path.join(w.tmp, "tmpwasthere"), "blat"));
    if (!x) return undefined;
    port(async (_argv, io) => {
      const tmp = io.env.TMPDIR ?? io.env.TEMP ?? "";
      body(io, tmp);
      io.fs.writeFile(path.join(tmp, "kept"), "");
      return { exit: 0, stdout: `ok${NL}`, stderr: "" };
    });
    return shadow(x);
  };
  const writeAndRemove = (name: string, text: string, inHome = false) => (io: PortIo, tmp: string): void => {
    const f = path.join(inHome ? (io.env.HOME ?? "") : tmp, name);
    io.fs.writeFile(f, text);
    io.fs.remove(f);
  };
  test("write and remove of the probe is no difference", async (t) => {
    const line = await run(t, writeAndRemove("tmpab12_xyz", "blat"));
    if (line) assert.deepEqual(got(line), ["equal", true, undefined], JSON.stringify(line));
  });
  const real: [string, (io: PortIo, tmp: string) => void][] = [
    ["another name", writeAndRemove("tmpab12", "blat")],
    ["another content", writeAndRemove("tmpab12_xyz", "blob")],
    ["another folder", writeAndRemove("tmpab12_xyz", "blat", true)],
    ["written twice", (io, tmp) => (io.fs.writeFile(path.join(tmp, "tmpab12_xyz"), "blat"), writeAndRemove("tmpab12_xyz", "blat")(io, tmp))],
  ];
  for (const [name, body] of real) {
    test(`a real extra remove stays unexplained: ${name}`, async (t) => {
      const line = await run(t, body);
      if (line) assert.deepEqual([line.outcome, line.faithful], ["unexplained", true], JSON.stringify(line));
    });
  }
  test("a probe-shaped file that is not removed stays unexplained", async (t) => {
    const line = await run(t, (io, tmp) => io.fs.writeFile(path.join(tmp, "tmpab12_xyz"), "blat"));
    if (line) assert.deepEqual([line.outcome, line.reason], ["unexplained", "files"], JSON.stringify(line));
  });
  test("a file the record names is no probe", async (t) => {
    const x = await toy(t, 'import os, tempfile\nprint(open(os.path.join(tempfile.gettempdir(), "tmpwas_here")).read())\n', {}, (w) => fs.writeFileSync(path.join(w.tmp, "tmpwas_here"), "blat"));
    if (!x) return;
    port(async (_argv, io) => {
      writeAndRemove("tmpwas_here", "blat")(io, io.env.TMPDIR ?? io.env.TEMP ?? "");
      return { exit: 0, stdout: `blat${NL}`, stderr: "" };
    });
    const line = await shadow(x);
    assert.deepEqual([line.outcome, line.faithful], ["unexplained", true], JSON.stringify(line));
  });
});

describe("the parent of a folder the run made", () => {
  test("a parent that was there before the run gives no extra mkdir", async (t) => {
    const x = await toy(t, 'import os\nos.makedirs(os.path.join(os.environ["HOME"], "a", "b"), exist_ok=True)\nprint("ok")\n', {}, (w) => fs.mkdirSync(path.join(w.home, "a")));
    if (!x) return;
    port(async (_argv, io) => {
      io.fs.mkdir(path.join(io.env.HOME ?? "", "a", "b"));
      return { exit: 0, stdout: `ok${NL}`, stderr: "" };
    });
    const line = await shadow(x);
    assert.deepEqual(got(line), ["equal", true, undefined], JSON.stringify(line));
  });
  const base = (over: Partial<ParityRecord>): ParityRecord => ({
    ...emptyRecord(),
    roots: { home: "/h", agent: "/g", state: "/s", workspace: "/w", tmp: "/t" } as unknown as ParityRecord["roots"],
    effects: [{ op: "mkdir", path: "/w/a/b" }],
    ...over,
  });
  const dirs = (r: ParityRecord): string[] => withParentFolders(r).lists.map((l) => l.dir);
  test("the parent is one more empty listing in memory; the record itself is unchanged", () => {
    const r = base({});
    assert.deepEqual(withParentFolders(r).lists, [{ dir: "/w/a", names: [] }]);
    assert.deepEqual(r.lists, []);
  });
  test("not a parent the run made itself", () => {
    assert.deepEqual(dirs(base({ effects: [{ op: "mkdir", path: "/w/a" }, { op: "mkdir", path: "/w/a/b" }] })), []);
  });
  test("not a parent outside the roots", () => {
    assert.deepEqual(dirs(base({ effects: [{ op: "mkdir", path: "/elsewhere/a/b" }] })), []);
  });
  test("not a parent the record opened as a file", () => {
    assert.deepEqual(dirs(base({ reads: [{ path: "/w/a", blob: "x" }] })), []);
  });
  test("not in a run that failed", () => {
    assert.deepEqual(dirs(base({ exit: 1 })), []);
  });
});

describe("ledger: the port's copy of the ledger to its temp file", () => {
  const LED = "/w/.workflow/LEDGER-a.md";
  const DONE = "/w/.workflow/LEDGER-a.done.md";
  const save = (file: string, text: string, copy: boolean, tmp = `/w/.workflow/.ledger-${file === DONE ? "ab12_xyz" : "cd34_uvw"}.tmp`): Effect[] => [
    ...(copy ? [{ op: "copyfile", from: file, to: tmp } as Effect] : []),
    { op: "write", path: tmp, blob: text },
    { op: "rename", from: tmp, to: file },
  ];
  const side = (effects: Effect[], over: Partial<Observed> = {}): Observed => {
    const { writes, ops } = finalState(effects);
    return { exit: 0, stdout: "ok\n", stderr: "", writes, ops, effects, children: [], ...over };
  };
  const { volatile, rules } = moduleData("ledger");
  const outcome = (python: Observed, ts: Observed): string => {
    const n = new Normaliser({});
    const sandbox = { sandboxNorm: n, recordNorm: n, roots: { tmp: "/t" }, outside: [] } as unknown as Sandbox;
    return judge({ record: emptyRecord(), sandbox, actual: ts, expectedSide: { observed: python, norm: n, tmpRoot: "/t" }, faithful: true, volatile, rules }).outcome;
  };
  const python = side([...save(DONE, "d\n", false), ...save(LED, "l\n", false)]);
  const both = [...save(DONE, "d\n", true), ...save(LED, "l\n", true)];
  test("the copy of the live and the done ledger is explained", () => {
    assert.equal(outcome(side(save(LED, "l\n", false)), side(save(LED, "l\n", true))), "explained");
    assert.equal(outcome(python, side(both)), "explained");
  });
  const other: [string, Observed][] = [
    ["another extra operation", side([...both, { op: "remove", path: "/w/x" }])],
    ["an extra rename", side([...both, { op: "rename", from: "/w/x", to: "/w/y" }])],
    ["a third copy", side([...save(LED, "l\n", true), ...both])],
    ["a copy to another name", side([...both, { op: "copyfile", from: LED, to: "/w/.workflow/LEDGER-b.md" }])],
    ["the only copy goes to another name", side([...save(DONE, "d\n", false), { op: "copyfile", from: LED, to: "/w/.workflow/x.tmp" }, ...save(LED, "l\n", false)])],
    ["a copy to a temp file in another folder", side([...save(DONE, "d\n", false), ...save(LED, "l\n", true, "/w/.ledger-ab12_xyz.tmp")])],
    ["a copy of another file", side([...save(DONE, "d\n", false), { op: "copyfile", from: "/w/.workflow/notes.md", to: "/w/.workflow/.ledger-ab12_xyz.tmp" }, ...save(LED, "l\n", false)])],
    ["a wrong final ledger", side([...save(DONE, "d\n", true), ...save(LED, "L\n", true)])],
    ["no rename", side([...save(DONE, "d\n", true), ...save(LED, "l\n", true).slice(0, 2)])],
    ["another exit", side(both, { exit: 1 })],
    ["another stdout", side(both, { stdout: "no\n" })],
    ["another stderr", side(both, { stderr: "x\n" })],
  ];
  for (const [name, ts] of other) test(`${name} stays unexplained`, () => assert.equal(outcome(python, ts), "unexplained"));
  test("an operation of Python stays unexplained", () => {
    assert.equal(outcome(side([...save(LED, "l\n", false), { op: "mkdir", path: "/w/x" }]), side(save(LED, "l\n", true))), "unexplained");
  });
  test("mark with the real script and the real port", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const w = world();
    const core = path.join(path.dirname(HOOK_PATH), "..", "core", "scripts");
    for (const f of fs.readdirSync(core).filter((n) => /^ledger.*\.py$/.test(n))) fs.copyFileSync(path.join(core, f), path.join(w.scripts, f));
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    const led = path.join(w.cwd, ".workflow", "LEDGER-a.md");
    fs.mkdirSync(path.dirname(led));
    fs.writeFileSync(led, "- [ ] 1. first\n- [ ] V. verify\n");
    const line = await shadow({ py, w, ref: record(py, w, "ledger", ["-f", led, "mark", "1"]) });
    assert.deepEqual(got(line), ["explained", true, "ops"], JSON.stringify(line));
  });
});

describe("replay at the end of a second", () => {
  const sample = async (t: TestContext, offset: number): Promise<OutcomeLine | undefined> => {
    const x = await toy(t, "import time\nend = time.perf_counter() + 0.02\nwhile time.perf_counter() < end:\n    pass\nprint(int(time.time()))\n");
    if (!x) return undefined;
    const raw = readRecord(x);
    const { record, skip } = fromHookRecord(raw, blobsDir(x.w.pdir));
    assert.equal(skip, undefined);
    const stdout = blobText(record.stdout).trim();
    assert.match(stdout, /^\d+$/);
    const clock = new Date(Number(stdout) * 1000 + offset).toISOString();
    fs.writeFileSync(fileOf(x), JSON.stringify({ ...raw, clock }));
    port(async (_argv, io) => ({ exit: 0, stdout: `${Math.floor(io.now() / 1000)}${NL}`, stderr: "" }));
    return shadow(x);
  };
  test("recorded second stays faithful and agrees with the port", async (t) => {
    const line = await sample(t, 999);
    if (line) assert.deepEqual(got(line), ["equal", true, undefined], JSON.stringify(line));
  });
  test("previous second is unfaithful rather than an unexplained port difference", async (t) => {
    const line = await sample(t, -1);
    if (line) assert.deepEqual(got(line), ["unfaithful", false, "stdout"], JSON.stringify(line));
  });
});

describe("foreman_pressure: values read live", () => {
  const rules = moduleData("foreman_pressure").volatile;
  const host = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ loadPerCore: 0.51, load1PerCore: 1, freeMemMB: 8000, freeDiskGB: 1.5e-5, swapUsedMB: 10, totalMemMB: 16000, ...over });
  /** As Python writes it: a space after each colon and comma. */
  const text = (h: Record<string, unknown>, level = "ok"): string =>
    `{"level": "${level}", "reasons": [], "severe": [], "at": "2026-01-01T00:00:00Z", "host": {${Object.entries(h).map(([k, v]) => `"${k}": ${JSON.stringify(v)}`).join(", ")}}}`;
  const seen = (s: string): Observed => ({ exit: 0, stdout: `${s}\n`, stderr: "", writes: new Map([["/w/state.json", Buffer.from(s)]]), ops: [], children: [] });
  const kinds = (a: string, b: string): string[] => {
    const n = new Normaliser({});
    return compareObserved(seen(a), seen(b), { expectedNorm: n, actualNorm: n, volatile: rules }).diffs.map((d) => d.kind);
  };
  test("load and free disk space do not count, in stdout and in the state file", () => {
    assert.deepEqual(kinds(text(host()), text(host({ loadPerCore: 12, load1PerCore: 0.25, freeDiskGB: 911.0625 }))), []);
  });
  test("a missing value is not hidden", () => {
    for (const k of ["loadPerCore", "load1PerCore", "freeDiskGB"]) {
      assert.deepEqual(kinds(text(host()), text(host({ [k]: null }))), ["stdout", "files"], k);
      assert.match(applyVolatile(text(host({ [k]: null })), rules), new RegExp(`"${k}": null`));
    }
  });
  test("memory, swap and a wrong level are not hidden", () => {
    for (const k of ["freeMemMB", "swapUsedMB", "totalMemMB"]) assert.deepEqual(kinds(text(host()), text(host({ [k]: 1 }))), ["stdout", "files"], k);
    assert.deepEqual(kinds(text(host()), text(host(), "high")), ["stdout", "files"]);
  });
  test("a live sample of the real script counts on macOS and is skipped on Windows", { skip: process.platform === "linux" ? "the port cannot read /proc/meminfo in the sandbox" : false }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const w = world();
    fs.copyFileSync(path.join(path.dirname(HOOK_PATH), "foreman_pressure.py"), path.join(w.scripts, "foreman_pressure.py"));
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    // limits no machine crosses, so the level does not depend on the moment
    const args = ["sample", "--state", path.join(w.home, "st", "p.json"), "--limits", '{"maxLoadPerCore": 100000, "minFreeMemMB": 0, "minFreeDiskGB": 0}'];
    const once = (): Promise<OutcomeLine> => shadow({ py, w, ref: record(py, w, "foreman_pressure", args) });
    let line = await once();
    // The sample may cross a second boundary during recording; replay starts at the recorded time and only advances on sleep.
    for (let i = 0; i < 4 && line.outcome === "unfaithful" && line.reason === "stdout"; i++) line = await once();
    if (process.platform === "win32") assert.deepEqual(got(line), ["skipped", false, "ctypes"], JSON.stringify(line));
    else assert.deepEqual(got(line), ["equal", true, undefined], JSON.stringify(line));
  });
});
