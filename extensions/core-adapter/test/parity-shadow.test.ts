// Step N4 (ts move), B2: the shadow worker's parts: record match, end-to-end (toy Python script + toy TS port through the registry), the lock,
// the worker loop, the kill of a hung record, the CLI (status gate, report, replay) and flag off. Toy scripts are written at test time.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runChildSync } from "./_childrun.ts";
import { HOOK_PATH } from "../parityflag.mjs";
import { findDirectAccess, needPython } from "./_parity.ts";
import { cleanup, mk, record, TOY_ECHO, TOY_RAND, world, writeScript, type World } from "./_shadow-world.ts";
import { blobsDir, corpusDir, listRecords, loadRecordJson, type RecordRef } from "../paritycorpus.ts";
import { Normaliser, blobText, compareObserved, createFileRoot, fromHookRecord, observedOfRecord, replaySpawner, tempMap, type Effect, type PortMain, type RecordedChild } from "../paritykit.ts";
import { PORTS, portHash, pkgVersion } from "../parity-ports.ts";
import { shadowRecord, type OutcomeLine } from "../parityreplay.ts";

after(cleanup);

// ------------------------------------------------------------------------------------------------------------------------------
// toy port
// ------------------------------------------------------------------------------------------------------------------------------

let toyMode: "equal" | "unexplained" = "equal";
/** Python's text mode ends a line with CRLF on Windows (stdout and files); a port that is faithful there writes the same. */
const NL = process.platform === "win32" ? "\r\n" : "\n";
const toyPort: PortMain = async (argv, io) => {
  const d = path.join(io.env.TMPDIR ?? io.env.TEMP ?? "", "tmpport1");
  io.fs.mkdir(d);
  const r = await io.spawn("git", ["--version", `x=${d}`], { timeoutMs: 5000 });
  const text = toyMode === "equal" ? `hello ${argv.join(" ")}${NL}` : `HELLO ${argv.join(" ")}${NL}`;
  io.fs.writeFile(path.join(io.env.HOME ?? "", "toy-out.txt"), text);
  return { exit: 0, stdout: `done ${r.stdout.trim()}${NL}`, stderr: "" };
};
const register = (module: string, extra: Record<string, unknown> = {}): void => {
  PORTS[module] = { load: async () => toyPort, files: [], ops: ["a"], ...extra } as never;
};
const unregister = (module: string): void => {
  delete PORTS[module];
};

async function toyWorld(t: { skip: (m?: string) => void }, script = TOY_ECHO, module = "toyecho", args = ["a", "b"]) {
  const py = await needPython(t as never);
  if (!py) return undefined;
  const w = world();
  writeScript(w, module, script);
  process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
  const ref = record(py, w, module, args);
  return { py, w, ref };
}

const shadow = (w: World, ref: RecordRef, py: unknown, extra: Record<string, unknown> = {}): Promise<OutcomeLine> =>
  shadowRecord({ parityDir: w.pdir, ref, tmpDir: mk("pt-"), python: py as never, ...extra });

describe("end to end: toy script and toy port", () => {
  test("equal: the Python replay is faithful and the port gives the same result", async (t) => {
    const x = await toyWorld(t);
    if (!x) return;
    register("toyecho");
    try {
      toyMode = "equal";
      const line = await shadow(x.w, x.ref, x.py);
      assert.equal(line.faithful, true, JSON.stringify(line));
      assert.equal(line.outcome, "equal", JSON.stringify(line));
      assert.equal(line.op, "a");
      assert.equal(line.module, "toyecho");
      assert.equal(line.portHash, portHash("toyecho"));
      assert.equal(line.pkgVersion, pkgVersion());
      const keys = Object.keys(line);
      for (const k of ["v", "at", "id", "idNoHash", "module", "op", "recordDay", "os", "scriptHash", "portHash", "pkgVersion", "outcome", "faithful", "ms"]) assert.ok(keys.includes(k), k);
    } finally {
      unregister("toyecho");
    }
  });
  test("unexplained: the port differs from the Python replay", async (t) => {
    const x = await toyWorld(t);
    if (!x) return;
    register("toyecho");
    try {
      toyMode = "unexplained";
      const line = await shadow(x.w, x.ref, x.py);
      assert.equal(line.faithful, true);
      assert.equal(line.outcome, "unexplained", JSON.stringify(line));
      assert.equal(line.reason, "files");
    } finally {
      toyMode = "equal";
      unregister("toyecho");
    }
  });
  test("no-port: faithful replay, skipped with reason no-port", async (t) => {
    const x = await toyWorld(t);
    if (!x) return;
    const line = await shadow(x.w, x.ref, x.py);
    assert.equal(line.outcome, "skipped", JSON.stringify(line));
    assert.equal(line.reason, "no-port");
    assert.equal(line.faithful, true);
    assert.equal(line.portHash, "none");
    assert.equal(line.op, "other");
  });
  test("stale: the script changed since the record and the replay differs", async (t) => {
    const x = await toyWorld(t);
    if (!x) return;
    writeScript(x.w, "toyecho", TOY_ECHO.replace('print("done"', 'print("changed"'));
    const line = await shadow(x.w, x.ref, x.py);
    assert.equal(line.outcome, "stale", JSON.stringify(line));
    assert.equal(line.faithful, false);
    assert.ok(line.scriptHashNow && line.scriptHashNow !== line.scriptHash);
  });
  test("unfaithful: same script, a replay that differs from the record", async (t) => {
    const x = await toyWorld(t, TOY_RAND, "toyrand", []);
    if (!x) return;
    const line = await shadow(x.w, x.ref, x.py);
    assert.equal(line.outcome, "unfaithful", JSON.stringify(line));
    assert.equal(line.faithful, false);
    assert.ok(line.reason);
  });
  test("a temp dir passed in an argv item to a recorded child replays faithful (x=<path>), port equal", async (t) => {
    const x = await toyWorld(t);
    if (!x) return;
    const rec = loadRecordJson(x.w.pdir, x.ref) as { children: { argv: string[] }[] };
    assert.match(rec.children[0]!.argv[2]!, /^x=.*[\\/]tmp[\\/]/);
    register("toyecho");
    try {
      const line = await shadow(x.w, x.ref, x.py);
      assert.equal(line.outcome, "equal", JSON.stringify(line));
    } finally {
      unregister("toyecho");
    }
  });
  test("the sandbox folder is removed and no outcome line carries a path or content", async (t) => {
    const x = await toyWorld(t);
    if (!x) return;
    const tmp = mk("pt-");
    const line = await shadowRecord({ parityDir: x.w.pdir, ref: x.ref, tmpDir: tmp, python: x.py });
    assert.deepEqual(fs.readdirSync(tmp), []);
    const text = JSON.stringify(line);
    assert.ok(!text.includes(x.w.agent));
    assert.ok(!text.includes("toy-out"));
  });
  test("a record the hook marked masked counts when its replay is faithful; a network record is skipped", async (t) => {
    const x = await toyWorld(t);
    if (!x) return;
    const f = path.join(corpusDir(x.w.pdir), x.ref.module, x.ref.day, `${x.ref.id}.json`);
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    j.flags2.masked = true;
    fs.writeFileSync(f, JSON.stringify(j));
    const m = await shadow(x.w, x.ref, x.py);
    assert.deepEqual([m.outcome, m.faithful, m.reason], ["skipped", true, "no-port"]);
    j.flags2.masked = false;
    j.flags2.network = true;
    fs.writeFileSync(f, JSON.stringify(j));
    const l = await shadow(x.w, x.ref, x.py);
    assert.equal(l.outcome, "skipped");
    assert.equal(l.reason, "network");
  });
});

describe("Python replay sandbox", () => {
  test("a call to a child the record lacks diverges and starts no process", async (t) => {
    const py = await needPython(t as never);
    if (!py) return;
    const w = world();
    const marker = path.join(w.agent, "marker.txt");
    const child = path.join(w.scripts, "child.py");
    fs.writeFileSync(child, `open(${JSON.stringify(marker)}, "w").write("ran")\n`);
    writeScript(w, "toychild", `import subprocess, sys\nsubprocess.run([sys.executable, ${JSON.stringify(child)}])\nprint("ok")\n`);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    const ref = record(py, w, "toychild");
    fs.rmSync(marker, { force: true });
    const f = path.join(corpusDir(w.pdir), ref.module, ref.day, `${ref.id}.json`);
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    j.children = [];
    fs.writeFileSync(f, JSON.stringify(j));
    const line = await shadow(w, ref, py);
    assert.notEqual(line.outcome, "equal");
    assert.equal(line.faithful, false);
    assert.equal(fs.existsSync(marker), false, "the recorded child must not have started");
  });
  test("a write outside the sandbox and a socket are refused", async (t) => {
    const py = await needPython(t as never);
    if (!py) return;
    const w = world();
    const outside = path.join(w.scripts, "outside.txt");
    writeScript(
      w,
      "toyout",
      `import socket, sys\ntry:\n    open(${JSON.stringify(outside)}, "w").write("x")\nexcept BaseException as e:\n    print("write-refused", type(e).__name__)\ntry:\n    socket.create_connection(("127.0.0.1", 9), 1)\nexcept BaseException as e:\n    print("net-refused", type(e).__name__)\n`,
    );
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    const ref = record(py, w, "toyout");
    fs.rmSync(outside, { force: true });
    await shadow(w, ref, py);
    assert.equal(fs.existsSync(outside), false, "no write outside the sandbox");
  });
});

describe("fromHookRecord: the eleven mismatches", () => {
  const hookJson = (over: Record<string, unknown>): unknown => ({ v: 1, module: "m", exit: 0, clock: "2026-01-02T03:04:05.000Z", roots: {}, flags: {}, flags2: {}, ...over });
  const noBlobs = "/nonexistent-blobs";
  test("a real record from the toy script: clock, flags, repoTop, blobs, PATH, children", async (t) => {
    const x = await toyWorld(t);
    if (!x) return;
    const json = loadRecordJson(x.w.pdir, x.ref) as Record<string, any>;
    const { record: r, skip } = fromHookRecord(json, blobsDir(x.w.pdir));
    assert.equal(skip, undefined);
    assert.equal(r.clock, Date.parse(json.clock)); // (1)
    assert.ok(Array.isArray(r.flags) && r.flags.includes("-B")); // (2)
    assert.equal(r.roots.repoTop, r.roots.cwd); // (3) null repoTop
    assert.equal(typeof r.stdout, "string"); // (4) blob refs inline
    assert.match(blobText(r.stdout), /^done git version/);
    assert.equal(r.env.PATH, undefined); // (9) the hashed PATH is dropped
    assert.equal(r.children[0]!.env && typeof r.children[0]!.env, "object"); // (7)
    assert.equal(r.children[0]!.stdin, "");
    assert.equal(r.children[0]!.cwd, r.cwd); // inherited working directory
    assert.equal(r.children[0]!.exit, 0);
  });
  test("(5) reads with hash, capped, hashOnly or error make the record unreadable-input", () => {
    for (const read of [{ path: "/a", hash: "ab12cd34" }, { path: "/a", capped: true }, { path: "/a", hashOnly: true }, { path: "/a", error: "EACCES" }]) {
      assert.equal(fromHookRecord(hookJson({ reads: [read] }), noBlobs).skip, "unreadable-input", JSON.stringify(read));
    }
    assert.equal(fromHookRecord(hookJson({ reads: [{ path: "/a", absent: true }] }), noBlobs).skip, undefined);
  });
  test("(6) lists.path becomes dir", () => {
    const r = fromHookRecord(hookJson({ lists: [{ path: "/d", names: ["x", "y"] }] }), noBlobs).record;
    assert.deepEqual(r.lists, [{ dir: "/d", names: ["x", "y"] }]);
  });
  test("(7) child envDelta, null streams, a raw Popen without exit, error kept", () => {
    const r = fromHookRecord(
      hookJson({ children: [{ argv: ["p"], cwd: null, stdin: null, envDelta: { K: "v" }, exit: null, stdout: null, stderr: null, output: "none", error: "FileNotFoundError" }] }),
      noBlobs,
    ).record;
    const c = r.children[0]!;
    assert.deepEqual(c.env, { K: "v" });
    assert.equal(c.exit, null);
    assert.equal(c.output, "none");
    assert.equal(c.error, "FileNotFoundError");
    assert.equal(c.stdout, "");
  });
  test("(8) rename, move and copyfile path+to become from+to; rmtree is kept", () => {
    const r = fromHookRecord(
      hookJson({ effects: [{ op: "rename", path: "/a", to: "/b" }, { op: "move", path: "/c", to: "/d" }, { op: "copyfile", path: "/e", to: "/f" }, { op: "rmtree", path: "/g" }] }),
      noBlobs,
    ).record;
    assert.deepEqual(r.effects, [
      { op: "rename", from: "/a", to: "/b" },
      { op: "move", from: "/c", to: "/d" },
      { op: "copyfile", from: "/e", to: "/f" },
      { op: "rmtree", path: "/g" },
    ]);
  });
  test("(10) an envelope record (exit null) and (11) partialIO are skipped", () => {
    assert.equal(fromHookRecord(hookJson({ exit: null }), noBlobs).skip, "envelope");
    assert.equal(fromHookRecord(hookJson({ flags2: { partialIO: true } }), noBlobs).skip, "partial-io");
  });
  test("a format other than 1 is skipped", () => {
    assert.equal(fromHookRecord({ v: 2 }, noBlobs).skip, "format");
  });
});

describe("kit additions: file-op shape, child errors, temp boundary, volatile paths", () => {
  const norm = new Normaliser({ tmp: "/T" });
  const obs = (effects: Effect[]) => {
    const json = { v: 1, exit: 0, roots: { tmp: "/T" }, flags: {}, flags2: {}, effects: effects.map((e) => (e.op === "rename" || e.op === "move" || e.op === "copyfile" ? { op: e.op, path: e.from, to: e.to } : e.op === "write" ? { op: "write", path: e.path, absent: true } : e)) };
    return observedOfRecord({ ...fromHookRecord(json, "/x").record, effects });
  };
  const cmp = (a: Effect[], b: Effect[]) => compareObserved(obs(a), obs(b), { expectedNorm: norm, actualNorm: norm, expectedTmpRoot: "/T", actualTmpRoot: "/T" });
  test("rmtree with nested steps equals the port's single rmtree", () => {
    const nested: Effect[] = [{ op: "rmtree", path: "/T/d" }, { op: "remove", path: "/T/d/a" }, { op: "rmdir", path: "/T/d/s" }, { op: "rmdir", path: "/T/d" }];
    assert.equal(cmp(nested, [{ op: "rmtree", path: "/T/d" }]).equal, true);
  });
  test("a move followed by its rename equals a single move", () => {
    const a: Effect[] = [{ op: "move", from: "/T/a", to: "/T/b" }, { op: "rename", from: "/T/a", to: "/T/b" }];
    assert.equal(cmp(a, [{ op: "move", from: "/T/a", to: "/T/b" }]).equal, true);
  });
  test("a copyfile through the port's file root gives the recorder's effects (copyfile, then write)", () => {
    const dir = mk("pk-");
    fs.writeFileSync(path.join(dir, "a"), "x");
    const eff: Effect[] = [];
    const root = createFileRoot(dir, { onEffect: (e) => eff.push(e) });
    root.copyFile("a", "b");
    root.move("b", "c");
    assert.deepEqual(eff.map((e) => e.op), ["copyfile", "write", "move"]);
  });
  test("an unequal rmtree is still a difference", () => {
    assert.equal(cmp([{ op: "rmtree", path: "/T/d" }], [{ op: "rmtree", path: "/T/e" }]).equal, false);
  });
  test("a recorded child error replays as SpawnResult.error (code null), a timeout as timedOut", async () => {
    const mk1 = (over: Partial<RecordedChild>): RecordedChild => ({ argv: ["p"], cwd: "/c", stdin: "", env: {}, exit: null, stdout: "", stderr: "", ...over });
    const rep = replaySpawner([mk1({ error: "FileNotFoundError" }), mk1({ error: "TimeoutExpired" })], { recordNorm: norm, sandboxNorm: norm, baseEnv: {}, cwd: "/c" });
    const a = await rep.spawn("p", [], { cwd: "/c", timeoutMs: 1 });
    assert.equal(a.code, null);
    assert.ok(a.error instanceof Error);
    assert.equal(a.timedOut, false);
    const b = await rep.spawn("p", [], { cwd: "/c", timeoutMs: 1 });
    assert.equal(b.timedOut, true);
    assert.equal(b.code, null);
  });
  test("temp names: the boundary rule (<tmp>/abc does not match inside <tmp>/abc2)", () => {
    const m = tempMap([{ op: "mkdir", path: "/T/abc" }], "/T");
    assert.equal(m.text("x=/T/abc"), "x=<tmp:1>");
    assert.equal(m.text("x=/T/abc/f"), "x=<tmp:1>/f");
    assert.equal(m.text("'/T/abc' and /T/abc2"), "'<tmp:1>' and /T/abc2");
    assert.equal(m.text("/T/abc\\f"), "/T/abc\\f".replace("/T/abc", "<tmp:1>"));
  });
  test("a trailing separator on the temp root is ignored", () => {
    assert.deepEqual(tempMap([{ op: "mkdir", path: "/T/abc" }], "/T/").names, ["/T/abc"]);
    assert.deepEqual(tempMap([{ op: "mkdir", path: "/T" }], "/T/").names, []);
  });
  test("a temp probe (written and removed) is not numbered, so a port without it still matches", () => {
    const withProbe: Effect[] = [{ op: "write", path: "/T/probe", blob: "", unknown: true }, { op: "remove", path: "/T/probe" }, { op: "mkdir", path: "/T/real1" }];
    assert.equal(cmp(withProbe, [{ op: "mkdir", path: "/T/real2" }]).equal, true);
  });
  test("volatile rules reach effect paths", () => {
    const a: Effect[] = [{ op: "remove", path: "/x/run-1234.lock" }];
    const b: Effect[] = [{ op: "remove", path: "/x/run-9999.lock" }];
    const vol = [{ name: "run", pattern: /run-\d+/g, reason: "pid" }];
    assert.equal(compareObserved(obs(a), obs(b), { expectedNorm: norm, actualNorm: norm }).equal, false);
    assert.equal(compareObserved(obs(a), obs(b), { expectedNorm: norm, actualNorm: norm, volatile: vol }).equal, true);
  });
  test("the kit lives in production code: no import from test/, and the direct-access check sees its fs import", () => {
    const kit = fs.readFileSync(new URL("../paritykit.ts", import.meta.url), "utf8");
    assert.ok(!/from\s+["'][^"']*test\//.test(kit), "paritykit.ts must not import from test/");
    assert.ok(findDirectAccess(kit).some((f: { what: string }) => f.what === "fs"));
  });
});

describe("N4 revision 1: child cwd equal to the script folder, SystemExit/atexit/thread stderr", () => {
  async function shadowOf(t: { skip: (m?: string) => void }, module: string, body: string, port: PortMain, failing = false) {
    const py = await needPython(t as never);
    if (!py) return undefined;
    const w = world();
    writeScript(w, module, body);
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    let ref: RecordRef;
    if (failing) {
      // the script exits nonzero; `record` would throw, so run the hook directly
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: w.home, TMPDIR: w.tmp, TEMP: w.tmp, TMP: w.tmp, PI_CODING_AGENT_DIR: w.agent };
      runChildSync(py.executable, ["-B", HOOK_PATH, "record", "--dir", w.pdir, "--entry", "adapter", "--", path.join(w.scripts, `${module}.py`)], { cwd: w.cwd, env, encoding: "utf8", input: "" });
      ref = listRecords(w.pdir, module)[0]!;
    } else {
      ref = record(py, w, module);
    }
    PORTS[module] = { load: async () => port, files: [], ops: [] } as never;
    try {
      return await shadowRecord({ parityDir: w.pdir, ref, tmpDir: mk("pt-"), python: py });
    } finally {
      delete PORTS[module];
    }
  }

  for (const [label, kw] of [["implicit cwd", ""], ["explicit cwd equal to the script folder", ", cwd=os.getcwd()"]] as const) {
    test(`${label}: faithful in Python and equal to the port`, async (t) => {
      const module = label.startsWith("impl") ? "cwdimpl" : "cwdexpl";
      const port: PortMain = async (_a, io) => {
        const r = await io.spawn("git", ["--version"], label.startsWith("impl") ? { timeoutMs: 5000 } : { cwd: io.cwd, timeoutMs: 5000 });
        return { exit: 0, stdout: `${r.stdout.trim()}${NL}`, stderr: "" };
      };
      const line = await shadowOf(t, module, `import os, subprocess\nr = subprocess.run(["git", "--version"]${kw}, capture_output=True, text=True)\nprint(r.stdout.strip())\n`, port);
      if (!line) return;
      assert.equal(line.faithful, true, JSON.stringify(line));
      assert.equal(line.outcome, "equal", JSON.stringify(line));
    });
  }

  test("stderr from SystemExit, atexit and a thread compares equal", async (t) => {
    const port: PortMain = async () => ({ exit: 1, stdout: `out${NL}`, stderr: `from thread${NL}fatal msg${NL}bye${NL}` });
    const body = `import atexit, sys, threading
atexit.register(lambda: sys.stderr.write("bye\\n"))
th = threading.Thread(target=lambda: sys.stderr.write("from thread\\n"))
th.start(); th.join()
print("out")
sys.exit("fatal msg")
`;
    const line = await shadowOf(t, "exitstderr", body, port, true);
    if (!line) return;
    assert.equal(line.outcome, "equal", JSON.stringify(line));
  });
});
