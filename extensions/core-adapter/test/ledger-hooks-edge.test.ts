// Edge cases of the two hook ports of step 05 (ledger-guard-write.ts, ledger-bind.ts) beyond the live parity corpus: the exported pyJsonLoads signature, the cases where the port
// is STRICTER than Python (the io root cannot see a ledger path or the session marker: the guard denies, the binder does not bind), and the named parity exceptions of
// `~user` / `~` without HOME (and the raw-byte names of the binder). Python is the oracle where a Python run is possible.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runChildSync } from "./_childrun.ts";
import { after, describe, test } from "node:test";
import { main as bindMain } from "../ledger-bind.ts";
import { main as guardMain } from "../ledger-guard-write.ts";
import { pyJsonLoads } from "../pytext.ts";
import { pyJsonModel, pyJsonModelLimit } from "../pyjson.ts";
import { pyPathFor } from "../pypath.ts";
import type { RecordRoots } from "../paritykit.ts";
import { guardedIo, needPython, runLive, type VolatileField } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPTS = path.resolve(import.meta.dirname, "..", "..", "..", "core", "scripts");
const GUARD = path.join(SCRIPTS, "ledger_guard_write.py");
const BIND = path.join(SCRIPTS, "ledger_bind.py");
const FLAGS = [["-X", "utf8", "-E", "-s"], ["-I"]];
const vol = (m: string): VolatileField[] =>
  JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", "parity", m, "parity-volatile.json"), "utf8")).map(
    (v: { field: string; pattern: string; reason: string }) => ({ name: v.field, pattern: new RegExp(v.pattern), reason: v.reason }),
  );
const LED = ".workflow/LEDGER-a.md";
const SID = "sess-1";
const MARKER = `../tmp/fable-orch-model-${SID}.json`;
const BASE = "- [ ] 1. first\n- [ ] V. verify\n";
const LONG = `- [ ] 1. ${"x".repeat(1100)}\n`;
const payload = (o: Record<string, unknown>): string => JSON.stringify({ session_id: SID, tool_name: "Write", tool_input: { file_path: LED, content: "y" }, ...o });
const bindPayload = (o: Record<string, unknown> = {}): string => JSON.stringify({ session_id: SID, tool_name: "Write", tool_input: { file_path: LED }, ...o });

describe("pytext.pyJsonLoads keeps its exported signature (text, limit); the model is pyjson.pyJsonModel(text), the limit variant pyJsonModelLimit", () => {
  test("a third argument is ignored: ints stay numbers and objects stay plain", () => {
    const v = (pyJsonLoads as (t: string, l?: number, x?: boolean) => unknown)('{"a": 1}', 10000, true) as Record<string, unknown>;
    assert.equal(v instanceof Map, false);
    assert.equal(v.a, 1);
    assert.equal(pyJsonLoads.length, 1);
  });
  test("pyJsonModel: bigint ints, Map objects; one parameter", () => {
    const v = pyJsonModel('{"a": 1, "b": 1.0}') as Map<string, unknown>;
    assert.equal(v.get("a"), 1n);
    assert.equal(v.get("b"), 1);
    assert.equal(pyJsonModel.length, 1);
    assert.deepEqual(pyJsonModelLimit('{"a": 1}', 10000), pyJsonModel('{"a": 1}'));
  });
});

describe("stricter than Python: a ledger path that leaves the io root (a link to another drive) fails closed", () => {
  const OUTSIDE = fs.realpathSync.native(mkTestTmp("edge-out-"));
  after(() => rmTestTmp(OUTSIDE));
  const outsideLedger = path.join(OUTSIDE, ".workflow", "LEDGER-o.md");
  const linkOut = (r: RecordRoots): void => {
    fs.mkdirSync(path.dirname(outsideLedger), { recursive: true });
    fs.writeFileSync(outsideLedger, BASE);
    fs.mkdirSync(path.join(r.cwd, ".workflow"), { recursive: true });
    fs.symlinkSync(outsideLedger, path.join(r.cwd, LED), "file");
  };
  const marker = (ledger: string): Record<string, string> => ({ [MARKER]: JSON.stringify({ started: 1, ledger }) });
  const deny = (s: string): boolean => s.includes('"permissionDecision": "deny"');

  test("guard: a foreign ledger behind a link out of the root is denied by both (the texts differ)", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const [r] = await runLive(py, { python: { script: GUARD }, main: guardMain, stdin: payload({}), files: marker("x"), setup: linkOut, flagSets: [FLAGS[0]!], volatile: vol("ledger_guard_write") });
    assert.equal(deny(r!.python.stdout), true, r!.python.stdout);
    assert.equal(deny(r!.ts.stdout), true, r!.ts.stdout);
    assert.match(r!.ts.stdout, /resolves outside the root the harness can read \(for example a link to another drive\)/);
  });
  test("guard, stricter: the session's own ledger behind a link out of the root is denied by the port, allowed by Python", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const [r] = await runLive(py, { python: { script: GUARD }, main: guardMain, stdin: payload({}), files: marker(outsideLedger), setup: linkOut, flagSets: [FLAGS[0]!], volatile: vol("ledger_guard_write") });
    assert.equal(r!.python.stdout, "");
    assert.equal(deny(r!.ts.stdout), true, r!.ts.stdout);
    assert.equal(r!.ts.exit, 0);
  });
  test("guard: a link out of the root that is no live ledger name is denied too (the guard runs on every Write; Python allows a plain file)", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const setup = (r: RecordRoots): void => {
      const f = path.join(OUTSIDE, "plain.txt");
      fs.writeFileSync(f, BASE);
      fs.symlinkSync(f, path.join(r.cwd, "plain.md"), "file");
    };
    const [r] = await runLive(py, { python: { script: GUARD }, main: guardMain, stdin: payload({ tool_input: { file_path: "plain.md", content: "y" } }), files: marker("x"), setup, flagSets: [FLAGS[0]!], volatile: vol("ledger_guard_write") });
    assert.equal(r!.python.stdout, "");
    assert.equal(deny(r!.ts.stdout), true, r!.ts.stdout);
  });
  test("bind: a ledger behind a link out of the root is not bound (Python binds the real path)", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const [r] = await runLive(py, { python: { script: BIND }, main: bindMain, stdin: bindPayload(), files: marker("x"), setup: linkOut, flagSets: [FLAGS[0]!], volatile: vol("ledger_bind") });
    assert.equal(r!.python.writes.size, 1, "Python binds");
    assert.equal(r!.ts.writes.size, 0, "the port does not bind");
    assert.equal(r!.ts.exit, 0);
    assert.equal(r!.ts.stdout, "");
  });
});

describe("stricter than Python: the session marker lies outside the io root (a temp dir on another drive) fails closed", () => {
  const dirs: string[] = [];
  after(() => dirs.forEach(rmTestTmp));
  function world(bound: "own" | "other") {
    const base = fs.realpathSync.native(mkTestTmp("edge-mk-"));
    const outside = fs.realpathSync.native(mkTestTmp("edge-mkout-"));
    dirs.push(base, outside);
    fs.mkdirSync(path.join(base, ".workflow"));
    const ledger = path.join(base, ".workflow", "LEDGER-a.md");
    fs.writeFileSync(ledger, BASE);
    const markerFile = path.join(outside, `fable-orch-model-${SID}.json`);
    fs.writeFileSync(markerFile, JSON.stringify({ started: 1, ledger: bound === "own" ? ledger : "other.md" }));
    const env = { TMPDIR: outside, FABLE_ORCH_METRICS: "0" };
    return { base, outside, ledger, markerFile, env };
  }
  const io = (w: ReturnType<typeof world>, stdin: string) => ({ ...guardedIo(w.base), stdin, env: w.env, cwd: w.base });

  test("an existing live ledger is denied with a plain reason (Python, bound to it, allows)", async (t) => {
    const w = world("own");
    const stdin = payload({ tool_input: { file_path: ".workflow/LEDGER-a.md", content: "y" } });
    const r = await guardMain([], io(w, stdin));
    assert.equal(r.exit, 0);
    assert.match(r.stdout, /"permissionDecision": "deny".*session marker lies outside the root the harness can read \(for example on another drive\)/);
    const py = await needPython(t);
    if (!py) return;
    const pr = runChildSync(py.executable, ["-I", GUARD], { input: stdin, cwd: w.base, env: { ...w.env, PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    assert.equal(pr.stdout, "", "Python finds the marker and allows the bound ledger");
  });
  test("the item-limit check still comes first (Python's order)", async () => {
    const w = world("own");
    const r = await guardMain([], io(w, payload({ tool_input: { file_path: ".workflow/LEDGER-a.md", content: LONG } })));
    assert.match(r.stdout, /item 1 would be \d+ characters/);
    assert.doesNotMatch(r.stdout, /session marker/);
  });
  test("a brand-new ledger is allowed, a non-ledger path is none of its business", async () => {
    const w = world("own");
    assert.equal((await guardMain([], io(w, payload({ tool_input: { file_path: ".workflow/LEDGER-new.md", content: "y" } })))).stdout, "");
    assert.equal((await guardMain([], io(w, payload({ tool_input: { file_path: "notes.md", content: "y" } })))).stdout, "");
  });
  test("a session without an id needs no marker: allowed", async () => {
    const w = world("own");
    assert.equal((await guardMain([], io(w, payload({ session_id: "", tool_input: { file_path: ".workflow/LEDGER-a.md", content: "y" } })))).stdout, "");
  });
  test("bind does not bind (the marker stays as it was), exit 0, no output", async (t) => {
    const w = world("other");
    const before = fs.readFileSync(w.markerFile, "utf8");
    const r = await bindMain([], { ...io(w, bindPayload()), env: { ...w.env, FABLE_ORCH_SESSION_BINDING: "1" } });
    assert.deepEqual(r, { exit: 0, stdout: "", stderr: "" });
    assert.equal(fs.readFileSync(w.markerFile, "utf8"), before);
    const py = await needPython(t);
    if (!py) return;
    runChildSync(py.executable, ["-I", BIND], { input: bindPayload(), cwd: w.base, env: { ...w.env, PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    assert.notEqual(fs.readFileSync(w.markerFile, "utf8"), before, "Python binds the ledger");
  });
});

describe("stricter than Python: the session marker FILE is a link leading out of the io root fails closed", () => {
  const dirs: string[] = [];
  after(() => dirs.forEach(rmTestTmp));
  function world(bound: "own" | "other" | "missing") {
    const base = fs.realpathSync.native(mkTestTmp("edge-ml-"));
    const outside = fs.realpathSync.native(mkTestTmp("edge-mlout-"));
    dirs.push(base, outside);
    fs.mkdirSync(path.join(base, ".workflow"));
    fs.mkdirSync(path.join(base, "tmp"));
    const ledger = path.join(base, ".workflow", "LEDGER-a.md");
    fs.writeFileSync(ledger, BASE);
    fs.writeFileSync(path.join(base, ".workflow", "LEDGER-b.md"), BASE);
    if (bound !== "missing") {
      const target = path.join(outside, "m.json");
      fs.writeFileSync(target, JSON.stringify({ started: 1, ledger: bound === "own" ? ledger : path.join(base, ".workflow", "LEDGER-b.md") }));
      fs.symlinkSync(target, path.join(base, "tmp", `fable-orch-model-${SID}.json`));
    }
    return { base, ledger, env: { TMPDIR: path.join(base, "tmp"), FABLE_ORCH_METRICS: "0" } };
  }
  const run = async (w: ReturnType<typeof world>, stdin: string) => guardMain([], { ...guardedIo(w.base), stdin, env: w.env, cwd: w.base });
  const stdin = payload({ tool_input: { file_path: LED, content: "y" } });
  const oracle = (py: { executable: string }, w: ReturnType<typeof world>) =>
    runChildSync(py.executable, ["-I", GUARD], { input: stdin, cwd: w.base, env: { ...w.env, PATH: process.env.PATH ?? "" }, encoding: "utf8" }).stdout;

  test("the marker link leads to a marker binding ANOTHER ledger: deny with the plain reason (Python denies too)", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX symlinks");
    const w = world("other");
    const r = await run(w, stdin);
    assert.match(r.stdout, /"permissionDecision": "deny".*session marker lies outside the root the harness can read/);
    const py = await needPython(t);
    if (!py) return;
    assert.match(oracle(py, w), /"permissionDecision": "deny"/);
  });
  test("the marker link leads to a marker binding the SAME ledger: Python allows, the port denies (stricter, pinned)", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX symlinks");
    const w = world("own");
    const r = await run(w, stdin);
    assert.match(r.stdout, /"permissionDecision": "deny".*session marker lies outside the root the harness can read/);
    const py = await needPython(t);
    if (!py) return;
    assert.equal(oracle(py, w), "", "Python follows the link and allows the bound ledger");
  });
  test("the item-limit check still comes first, a brand-new ledger is allowed", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX symlinks");
    const w = world("other");
    const lim = await run(w, payload({ tool_input: { file_path: LED, content: LONG } }));
    assert.match(lim.stdout, /item 1 would be \d+ characters/);
    assert.equal((await run(w, payload({ tool_input: { file_path: ".workflow/LEDGER-new.md", content: "y" } }))).stdout, "");
  });
  test("no marker at all INSIDE the root keeps the Python fail-open answer", async (t) => {
    const w = world("missing");
    assert.equal((await run(w, stdin)).stdout, "");
    const py = await needPython(t);
    if (!py) return;
    assert.equal(oracle(py, w), "");
  });
});

describe("parity exception: `~user` and `~` without HOME (the port has no user database)", () => {
  const cmd = (p: string): string => JSON.stringify({ session_id: SID, tool_name: "Bash", cwd: ".", tool_input: { command: `ledger -f ${p} mark 1` } });
  test("expanduser keeps `~user` and a HOME-less `~` as written (Python asks the user database)", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX user database");
    const user = os.userInfo().username;
    const px = pyPathFor("linux");
    assert.equal(px.expanduser(`~${user}/x`, { HOME: "/h" }), `~${user}/x`);
    assert.equal(px.expanduser("~/x", {}), "~/x");
    assert.equal(px.expanduser("~/x", { HOME: "/h" }), "/h/x", "with HOME set `~` expands like Python");
    const py = await needPython(t);
    if (!py) return;
    const r = runChildSync(py.executable, ["-I", "-c", "import os, sys; print(os.path.expanduser('~' + sys.argv[1] + '/x'))", user], { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } });
    assert.notEqual(r.stdout.trim(), `~${user}/x`, "Python expands the named user's home");
  });
  test("bind with `ledger -f ~user/...` or `~/...` without HOME: no bind, no crash, exit 0", async () => {
    const base = fs.realpathSync.native(mkTestTmp("edge-user-"));
    try {
      fs.mkdirSync(path.join(base, "tmp"));
      fs.mkdirSync(path.join(base, ".workflow"));
      fs.writeFileSync(path.join(base, ".workflow", "LEDGER-a.md"), BASE);
      const markerFile = path.join(base, "tmp", `fable-orch-model-${SID}.json`);
      fs.writeFileSync(markerFile, "{}");
      for (const p of [`~${os.userInfo().username}/.workflow/LEDGER-a.md`, "~/.workflow/LEDGER-a.md", "~nosuchuserxyz/x"]) {
        const r = await bindMain([], { ...guardedIo(base), cwd: base, stdin: cmd(p), env: { TMPDIR: path.join(base, "tmp") } });
        assert.deepEqual(r, { exit: 0, stdout: "", stderr: "" }, p);
        assert.equal(fs.readFileSync(markerFile, "utf8"), "{}", p);
      }
    } finally {
      rmTestTmp(base);
    }
  });
  test("`~/...` WITH HOME set binds the existing file, like Python", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const files = { "../home/.workflow/LEDGER-h.md": BASE, [MARKER]: JSON.stringify({ started: 1 }) };
    for (const p of ["~/.workflow/LEDGER-h.md", "~//.workflow/LEDGER-h.md"]) {
      const [a, b] = await runLive(py, { python: { script: BIND }, main: bindMain, stdin: cmd(p), files, flagSets: FLAGS, volatile: vol("ledger_bind"), clock: 1_700_000_000_000 });
      for (const r of [a!, b!]) {
        assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
        assert.equal(r.ts.writes.size, 1, `${p}: the port binds`);
      }
    }
  });
});

describe("stricter than Python: a raw non-UTF-8 byte in a file name (a U+DC80..U+DCFF character in the path) is a file the port cannot look at", () => {
  test("Python binds the raw-byte ledger, the port does not (skipped where the file system refuses such a name)", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const setup = (r: RecordRoots): void => {
      fs.mkdirSync(path.join(r.cwd, ".workflow"), { recursive: true });
      fs.writeFileSync(Buffer.concat([Buffer.from(path.join(r.cwd, ".workflow") + "/LEDGER-"), Buffer.from([0x80]), Buffer.from(".md")]), BASE);
    };
    let supported = true;
    try {
      const probe = fs.mkdtempSync(path.join(os.tmpdir(), "rawbyte-"));
      try {
        fs.writeFileSync(Buffer.concat([Buffer.from(probe + "/x"), Buffer.from([0x80])]), "1");
      } finally {
        fs.rmSync(probe, { recursive: true, force: true });
      }
    } catch {
      supported = false;
    }
    if (!supported || process.platform === "win32") return t.skip("this file system refuses a non-UTF-8 name");
    const [r] = await runLive(py, {
      python: { script: BIND },
      main: bindMain,
      stdin: bindPayload({ tool_input: { file_path: ".workflow/LEDGER-\udc80.md" } }),
      files: { [MARKER]: JSON.stringify({ started: 1 }) },
      setup,
      flagSets: [FLAGS[0]!],
      volatile: vol("ledger_bind"),
    });
    assert.equal(r!.python.writes.size, 1, "Python binds");
    assert.equal(r!.ts.writes.size, 0, "the port does not");
  });
});
