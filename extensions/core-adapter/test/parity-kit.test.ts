// Self-tests of the replay kit (_parity.ts): io contract, sandbox builder, replay spawner, comparison, outcomes, live runner, no-direct-spawn check.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { PythonInfo } from "../python.ts";
import {
  Normaliser,
  buildSandbox,
  deriveSandboxRoots,
  mapRootText,
  compareObserved,
  createFileRoot,
  finalState,
  findDirectAccess,
  guardedIo,
  homeEnv,
  judge,
  needPython,
  observedOfRecord,
  replaySpawner,
  runLive,
  runPortOnRecord,
  type ExplainRule,
  type Observed,
  type ParityRecord,
  type PortMain,
  type VolatileField,
} from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const ROOTS = { home: "/HOME", agentDir: "/HOME/.pi/agent", cwd: "/REPO/work", repoTop: "/REPO", tmp: "/TMP" };

function rec(over: Partial<ParityRecord> = {}): ParityRecord {
  return {
    v: 1,
    module: "demo",
    scriptHash: "h1",
    entry: "adapter",
    flags: ["-X", "utf8", "-E", "-s"],
    argv: [],
    stdin: "",
    env: {},
    cwd: "/REPO/work",
    roots: ROOTS,
    clock: 1_700_000_000_000,
    reads: [],
    lists: [],
    children: [],
    effects: [],
    exit: 0,
    stdout: "",
    stderr: "",
    flags2: {},
    ...over,
  };
}

function obs(over: Partial<Observed> = {}): Observed {
  return { exit: 0, stdout: "", stderr: "", writes: new Map(), ops: [], children: [], ...over };
}

const norm = new Normaliser({ home: "/HOME", agentDir: "/HOME/.pi/agent", cwd: "/REPO/work", repoTop: "/REPO", tmp: "/TMP" });
const cmpOpts = { expectedNorm: norm, actualNorm: norm };

function withTmp<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkTestTmp("pf-parity-test-");
  return Promise.resolve(fn(dir)).finally(() => rmTestTmp(dir));
}

describe("io contract: a stub port under a throwing spawner and file root", () => {
  const stub: PortMain = async (argv, io) => {
    if (argv[0] === "spawn") await io.spawn("git", ["status"], { timeoutMs: 1000 });
    if (argv[0] === "outside") io.fs.readFile(path.join(path.dirname(io.fs.root), "outside.txt"));
    if (argv[0] === "dotdot") io.fs.readFile("../x");
    if (argv[0] === "fetch") await io.fetch("http://127.0.0.1:1/");
    io.fs.writeFile("out.txt", `hello ${io.now()}`);
    return { exit: 0, stdout: io.fs.readFile("out.txt").toString(), stderr: "" };
  };

  test("works inside the sandbox", () =>
    withTmp(async (dir) => {
      const r = await stub([], guardedIo(dir, { now: () => 5 }));
      assert.equal(r.stdout, "hello 5");
    }));

  for (const a of ["spawn", "outside", "dotdot", "fetch"]) {
    test(`throws on ${a}`, () =>
      withTmp(async (dir) => {
        await assert.rejects(() => stub([a], guardedIo(dir)), /outside (io|the sandbox)|spawn outside io|fetch outside io/);
      }));
  }

  test("a symlink out of the root is refused", () =>
    withTmp(async (dir) => {
      const root = path.join(dir, "root");
      const other = path.join(dir, "other");
      fs.mkdirSync(root);
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, "s.txt"), "secret");
      try {
        fs.symlinkSync(other, path.join(root, "link"), "dir");
      } catch {
        return; // no symlink right (Windows without developer mode)
      }
      assert.throws(() => createFileRoot(root).readFile("link/s.txt"), /outside the sandbox/);
    }));
});

describe("sandbox builder", () => {
  test("reads, lists and roots land in a throw-away dir; nested roots nest; absent stays absent", () => {
    const r = rec({
      reads: [
        { path: "/HOME/.pi/agent/cfg.json", blob: '{"dir":"/HOME/.pi/agent"}' },
        { path: "/REPO/work/missing.txt", absent: true },
        { path: "/ELSEWHERE/a.txt", blob: { b64: Buffer.from([0, 1, 2]).toString("base64") } },
      ],
      lists: [{ dir: "/REPO/work/sub", names: ["a", "b"] }],
    });
    const sb = buildSandbox(r);
    try {
      // One rule: a nested root is the outer sandbox root plus the record's own tail, so it equals mapIn of the record root text.
      assert.equal(sb.roots.agentDir, sb.mapIn("/HOME/.pi/agent"));
      assert.equal(sb.roots.agentDir, `${sb.roots.home}/.pi/agent`);
      assert.equal(sb.roots.cwd, sb.mapIn("/REPO/work"));
      assert.equal(sb.roots.cwd, `${sb.roots.repoTop}/work`);
      assert.equal(fs.statSync(sb.roots.cwd).isDirectory(), true);
      const cfg = fs.readFileSync(path.join(sb.roots.agentDir, "cfg.json"), "utf8");
      assert.equal(cfg, `{"dir":"${sb.roots.agentDir}"}`);
      assert.equal(fs.existsSync(path.join(sb.roots.cwd, "missing.txt")), false);
      assert.deepEqual(fs.readdirSync(path.join(sb.roots.cwd, "sub")).sort(), ["a", "b"]);
      assert.deepEqual([...fs.readFileSync(sb.mapPath("/ELSEWHERE/a.txt"))], [0, 1, 2]);
      assert.equal(sb.recordNorm.text("/HOME/.pi/agent/x"), "<agentDir>/x");
      assert.equal(sb.sandboxNorm.text(`${sb.roots.agentDir}/x`), "<agentDir>/x");
    } finally {
      sb.remove();
    }
    assert.equal(fs.existsSync(sb.dir), false);
  });

  test("roots with the same path share one directory", () => {
    const sb = buildSandbox(rec({ roots: { ...ROOTS, cwd: "/REPO", repoTop: "/REPO" } }));
    try {
      assert.equal(sb.roots.cwd, sb.roots.repoTop);
    } finally {
      sb.remove();
    }
  });
});

describe("replay spawner", () => {
  const child = (argv: string[], out = "ok\n") => ({ argv, cwd: "/REPO/work", stdin: "", env: {}, exit: 0, stdout: out, stderr: "" });
  const o = { recordNorm: norm, sandboxNorm: norm, baseEnv: {}, cwd: "/REPO/work" };

  test("answers in order and starts no process", async () => {
    const r = replaySpawner([child(["git", "status"], "A\n"), child(["git", "log"], "B\n")], o);
    assert.equal((await r.spawn("git", ["status"], { timeoutMs: 1 })).stdout, "A\n");
    assert.equal((await r.spawn("git", ["log"], { timeoutMs: 1 })).stdout, "B\n");
    assert.equal(r.finish(), undefined);
  });

  test("throws on a call the record does not hold", async () => {
    const r = replaySpawner([], o);
    await assert.rejects(() => r.spawn("git", ["status"], { timeoutMs: 1 }), /diverged at child 0/);
    assert.equal(r.diverged(), "diverged at child 0");
  });

  test("the first unequal call ends the replay as diverged at child k", async () => {
    const r = replaySpawner([child(["git", "status"]), child(["git", "log"]), child(["git", "diff"])], o);
    await r.spawn("git", ["status"], { timeoutMs: 1 });
    await assert.rejects(() => r.spawn("git", ["branch"], { timeoutMs: 1 }), /diverged at child 1/);
    // the replay is over: even the call the record holds next is refused
    await assert.rejects(() => r.spawn("git", ["diff"], { timeoutMs: 1 }), /diverged at child 1/);
  });

  test("stdin, cwd and env delta are part of the call", async () => {
    const r = replaySpawner([{ ...child(["x"]), stdin: "in", env: { A: "1" } }], { ...o, baseEnv: { B: "2" } });
    await assert.rejects(() => r.spawn("x", [], { timeoutMs: 1, input: "in", env: { B: "2" } }), /diverged at child 0/);
    const r2 = replaySpawner([{ ...child(["x"]), stdin: "in", env: { A: "1" } }], { ...o, baseEnv: { B: "2" } });
    await r2.spawn("x", [], { timeoutMs: 1, input: "in", env: { B: "2", A: "1" } });
    assert.equal(r2.finish(), undefined);
  });

  test("a record with more calls than the port made is reported by finish", async () => {
    const r = replaySpawner([child(["a"]), child(["b"])], o);
    await r.spawn("a", [], { timeoutMs: 1 });
    assert.equal(r.finish(), "diverged at child 1");
  });
});

describe("comparison", () => {
  test("equal", () => assert.equal(compareObserved(obs({ stdout: "x\n" }), obs({ stdout: "x\n" }), cmpOpts).equal, true));

  test("exit code is exact", () => {
    const c = compareObserved(obs({ exit: 1 }), obs({ exit: 2 }), cmpOpts);
    assert.deepEqual(c.diffs.map((d) => d.kind), ["exit"]);
  });

  test("CRLF stays distinct from LF", () => {
    const c = compareObserved(obs({ stdout: "a\r\nb\r\n" }), obs({ stdout: "a\nb\n" }), cmpOpts);
    assert.deepEqual(c.diffs.map((d) => d.kind), ["stdout"]);
    assert.equal(compareObserved(obs({ stderr: "a\r\n" }), obs({ stderr: "a\r\n" }), cmpOpts).equal, true);
  });

  test("root mapping: record roots and sandbox roots meet in placeholders", () => {
    const sbNorm = new Normaliser({ home: "/tmp/sb/home", agentDir: "/tmp/sb/home/.pi/agent", cwd: "/tmp/sb/cwd", repoTop: "/tmp/sb/cwd", tmp: "/tmp/sb/tmp" });
    const c = compareObserved(obs({ stdout: "/HOME/.pi/agent/x /REPO/work/y\n" }), obs({ stdout: "/tmp/sb/home/.pi/agent/x /tmp/sb/cwd/y\n" }), { expectedNorm: norm, actualNorm: sbNorm });
    assert.equal(c.equal, true, JSON.stringify(c.diffs));
  });

  test("a Windows backslash spelling of a root maps too", () => {
    const win = new Normaliser({ home: "C:\\Users\\u" });
    assert.equal(win.text("C:\\Users\\u\\a and C:/Users/u/b"), "<home>\\a and <home>/b");
  });

  test("volatile fields are replaced on both sides, nothing else", () => {
    const vol: VolatileField[] = [{ name: "ts", pattern: /\d{4}-\d\d-\d\dT[\d:]+Z/, reason: "run time" }];
    const a = obs({ stdout: "at 2026-01-01T10:00:00Z ok\n" });
    const b = obs({ stdout: "at 2026-02-02T11:11:11Z ok\n" });
    assert.equal(compareObserved(a, b, { ...cmpOpts, volatile: vol }).equal, true);
    assert.equal(compareObserved(a, b, cmpOpts).equal, false);
    assert.equal(compareObserved(a, obs({ stdout: "at 2026-02-02T11:11:11Z bad\n" }), { ...cmpOpts, volatile: vol }).equal, false);
  });

  test("traceback: exit code and last line only", () => {
    const tb = (body: string): string => `Traceback (most recent call last):\n  File "x", line ${body}\nValueError: bad\n`;
    const same = compareObserved(obs({ exit: 1, stderr: tb("1") }), obs({ exit: 1, stderr: tb("99") }), cmpOpts);
    assert.equal(same.equal, true);
    assert.equal(same.crash, true);
    const other = compareObserved(obs({ exit: 1, stderr: tb("1") }), obs({ exit: 1, stderr: "KeyError: x\n" }), cmpOpts);
    assert.deepEqual(other.diffs.map((d) => d.kind), ["traceback"]);
  });

  test("argparse errors: bytes, no normalisation", () => {
    const e = "usage: tool [-h]\ntool: error: bad /HOME\n";
    assert.equal(compareObserved(obs({ exit: 2, stderr: e }), obs({ exit: 2, stderr: e }), cmpOpts).equal, true);
    const sb = new Normaliser({ home: "/x/home" });
    const c = compareObserved(obs({ exit: 2, stderr: e }), obs({ exit: 2, stderr: e.replace("/HOME", "/x/home") }), { expectedNorm: norm, actualNorm: sb });
    assert.deepEqual(c.diffs.map((d) => d.kind), ["stderr"]);
  });

  test("argparse mode: stdout is normalised, only stderr is byte-exact", () => {
    const e = "usage: tool [-h]\ntool: error: bad\n";
    const sb = new Normaliser({ home: "/x/home" });
    const c = compareObserved(obs({ exit: 2, stdout: "see /HOME/x\n", stderr: e }), obs({ exit: 2, stdout: "see /x/home/x\n", stderr: e }), { expectedNorm: norm, actualNorm: sb });
    assert.equal(c.equal, true, JSON.stringify(c.diffs));
  });

  test("files written: same set, same bytes", () => {
    const w = (m: Record<string, string>): Map<string, Buffer> => new Map(Object.entries(m).map(([k, v]) => [k, Buffer.from(v)]));
    assert.equal(compareObserved(obs({ writes: w({ "/REPO/work/a": "1" }) }), obs({ writes: w({ "/REPO/work/a": "1" }) }), cmpOpts).equal, true);
    assert.equal(compareObserved(obs({ writes: w({ "/REPO/work/a": "1" }) }), obs({ writes: w({ "/REPO/work/a": "2" }) }), cmpOpts).diffs[0]?.kind, "files");
    const extra = compareObserved(obs({ writes: w({ "/REPO/work/a": "1" }) }), obs({ writes: w({ "/REPO/work/a": "1", "/REPO/work/b": "1" }) }), cmpOpts);
    assert.equal(extra.diffs[0]?.at, "<cwd>/b");
    assert.equal(compareObserved(obs({ writes: w({ "/REPO/work/a": "1\r\n" }) }), obs({ writes: w({ "/REPO/work/a": "1\n" }) }), cmpOpts).equal, false);
  });

  test("removes, renames, dirs: ordered", () => {
    const ops = (...o: Observed["ops"]): Observed => obs({ ops: o });
    const a = { op: "remove", path: "/REPO/work/a" } as const;
    const b = { op: "mkdir", path: "/REPO/work/b" } as const;
    const m = { op: "rename", from: "/REPO/work/a", to: "/REPO/work/c" } as const;
    assert.equal(compareObserved(ops(a, b, m), ops(a, b, m), cmpOpts).equal, true);
    assert.deepEqual(compareObserved(ops(a, b), ops(b, a), cmpOpts).diffs.map((d) => d.kind), ["ops"]);
  });

  test("child calls: ordered, first unequal is diverged at child k", () => {
    const call = (...argv: string[]) => ({ argv, cwd: "/REPO/work", stdin: "", env: {} });
    const same = compareObserved(obs({ children: [call("git", "a"), call("git", "b")] }), obs({ children: [call("git", "a"), call("git", "b")] }), cmpOpts);
    assert.equal(same.equal, true);
    const c = compareObserved(obs({ children: [call("git", "a"), call("git", "b")] }), obs({ children: [call("git", "a"), call("git", "c")] }), cmpOpts);
    assert.equal(c.diverged, "diverged at child 1");
    const envDiff = compareObserved(obs({ children: [{ ...call("x"), env: { A: "1" } }] }), obs({ children: [call("x")] }), cmpOpts);
    assert.equal(envDiff.diverged, "diverged at child 0");
  });

  test("guard verdict: stdout bytes, exit code, reason text with no normalisation", () => {
    const v = '{"decision":"block","reason":"no /HOME"}';
    const sb = new Normaliser({ home: "/x/home" });
    assert.equal(compareObserved(obs({ stdout: v }), obs({ stdout: v }), { ...cmpOpts, guard: true }).equal, true);
    const c = compareObserved(obs({ stdout: v }), obs({ stdout: v.replace("/HOME", "/x/home") }), { expectedNorm: norm, actualNorm: sb, guard: true });
    assert.deepEqual(c.diffs.map((d) => d.kind), ["guard"]);
    const spaced = compareObserved(obs({ stdout: v }), obs({ stdout: v.replace(":", ": ") }), { ...cmpOpts, guard: true });
    assert.equal(spaced.equal, false);
  });
});

describe("outcomes", () => {
  const echo: PortMain = async (argv) => ({ exit: 0, stdout: `${argv.join(" ")}\n`, stderr: "" });

  async function run(main: PortMain, r: ParityRecord, extra: Partial<Parameters<typeof judge>[0]> = {}) {
    const pr = await runPortOnRecord(main, r);
    try {
      return judge({ record: r, sandbox: pr.sandbox, actual: pr.observed, ...extra });
    } finally {
      pr.sandbox.remove();
    }
  }

  test("equal: roots in argv map into the sandbox and back", async () => {
    const j = await run(echo, rec({ argv: ["/REPO/work/a"], stdout: "/REPO/work/a\n" }));
    assert.equal(j.outcome, "equal", JSON.stringify(j.diffs));
  });

  test("equal: a port that reads the sandbox, writes a file and asks one child", async () => {
    const main: PortMain = async (_argv, io) => {
      const text = io.fs.readFile(`${io.cwd}/in.txt`).toString();
      const r = await io.spawn("git", ["rev-parse", "HEAD"], { timeoutMs: 1000, cwd: io.cwd });
      io.fs.writeFile("out.txt", text.toUpperCase());
      return { exit: 0, stdout: r.stdout, stderr: "" };
    };
    const r = rec({
      reads: [{ path: "/REPO/work/in.txt", blob: "abc" }],
      children: [{ argv: ["git", "rev-parse", "HEAD"], cwd: "/REPO/work", stdin: "", env: {}, exit: 0, stdout: "deadbeef\n", stderr: "" }],
      effects: [{ op: "write", path: path.join(ROOTS.cwd, "out.txt"), blob: "ABC" }],
      stdout: "deadbeef\n",
    });
    assert.equal((await run(main, r)).outcome, "equal");
  });

  test("unexplained: a difference no rule covers", async () => {
    const j = await run(echo, rec({ argv: ["a"], stdout: "A\n" }));
    assert.equal(j.outcome, "unexplained");
    assert.equal(j.diffs[0]?.kind, "stdout");
  });

  test("explained: a committed rule covers the difference", async () => {
    const rules: ExplainRule[] = [{ id: "r1", reason: "newline style", kind: "stdout" }];
    const j = await run(echo, rec({ argv: ["a"], stdout: "A\n" }), { rules });
    assert.equal(j.outcome, "explained");
    assert.deepEqual(j.rules, ["r1"]);
    const narrow: ExplainRule[] = [{ id: "r2", reason: "x", kind: "stdout", match: () => false }];
    assert.equal((await run(echo, rec({ argv: ["a"], stdout: "A\n" }), { rules: narrow })).outcome, "unexplained");
  });

  test("unexplained when one of two differences has no rule", async () => {
    const rules: ExplainRule[] = [{ id: "r1", reason: "x", kind: "stdout" }];
    const j = await run(echo, rec({ argv: ["a"], stdout: "A\n", exit: 3 }), { rules });
    assert.equal(j.outcome, "unexplained");
  });

  test("unfaithful: the Python replay differs from the record", async () => {
    const r = rec({ argv: ["a"], stdout: "a\n" });
    const j = await run(echo, r, { pythonReplay: obs({ stdout: "different\n" }) });
    assert.equal(j.outcome, "unfaithful");
    assert.equal((await run(echo, r, { pythonReplay: obs({ stdout: "a\n" }) })).outcome, "equal");
  });

  test("masked and skipped records are not compared", async () => {
    assert.equal((await run(echo, rec({ argv: ["a"], stdout: "zzz", flags2: { masked: true } }))).outcome, "masked");
    for (const f of ["interactive", "detached", "capped", "network"] as const) {
      const j = await run(echo, rec({ argv: ["a"], stdout: "zzz", flags2: { [f]: true } }));
      assert.equal(j.outcome, "skipped");
      assert.equal(j.reason, f);
    }
  });

  test("a port that spawns a child the record lacks: diverged, unexplained", async () => {
    const main: PortMain = async (_a, io) => {
      try {
        await io.spawn("git", ["x"], { timeoutMs: 1 });
      } catch {
        return { exit: 0, stdout: "", stderr: "" };
      }
      return { exit: 0, stdout: "", stderr: "" };
    };
    const r = rec();
    const pr = await runPortOnRecord(main, r);
    try {
      assert.equal(pr.diverged, "diverged at child 0");
      const j = judge({ record: r, sandbox: pr.sandbox, actual: pr.observed });
      assert.equal(j.outcome, "unexplained");
      assert.equal(j.diverged, "diverged at child 0");
    } finally {
      pr.sandbox.remove();
    }
  });

  test("the recorded clock reaches the port", async () => {
    const main: PortMain = async (_a, io) => ({ exit: 0, stdout: `${io.now()}\n`, stderr: "" });
    assert.equal((await run(main, rec({ stdout: "1700000000000\n" }))).outcome, "equal");
  });
});

describe("live differential runner", () => {
  const FLAGS = [["-X", "utf8", "-E", "-s"], ["-X", "utf8"]];

  test("equal on a snippet and a matching TS main, under each flag set", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const code = [
      "import sys,os",
      // Bytes in and out: CPython on Windows would turn \r\n of stdin into \n and write \r\n for print.
      "data=sys.stdin.buffer.read().decode()",
      "open('out.txt','w',newline='').write(data.upper())",
      "os.remove('gone.txt')",
      "sys.stdout.buffer.write(('args ' + ' '.join(sys.argv[1:]) + '\\n').encode())",
      "sys.stdout.buffer.write((os.environ['PI_CODING_AGENT_DIR'] + '\\n').encode())",
    ].join("\n");
    const main: PortMain = async (argv, io) => {
      io.fs.writeFile("out.txt", io.stdin.toUpperCase());
      io.fs.remove("gone.txt");
      return { exit: 0, stdout: `args ${argv.join(" ")}\n${io.env.PI_CODING_AGENT_DIR}\n`, stderr: "" };
    };
    const res = await runLive(py, { python: { code }, main, argv: ["a", "b"], stdin: "hi\r\nthere\n", files: { "gone.txt": "x" }, flagSets: FLAGS });
    assert.equal(res.length, 2);
    for (const r of res) assert.equal(r.comparison.equal, true, JSON.stringify(r.comparison.diffs));
  });

  test("a TS main that differs is reported with its difference", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const main: PortMain = async () => ({ exit: 1, stdout: "no\n", stderr: "" });
    const [r] = await runLive(py, { python: { code: "import sys;sys.stdout.buffer.write(b'yes\\n')" }, main });
    assert.equal(r!.comparison.equal, false);
    assert.deepEqual(r!.comparison.diffs.map((d) => d.kind).sort(), ["exit", "stdout"]);
  });

  test("a Python traceback compares on exit code and last line", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const main: PortMain = async () => ({ exit: 1, stdout: "", stderr: "Traceback (most recent call last):\nValueError: bad\n" });
    const [r] = await runLive(py, { python: { code: "raise ValueError('bad')" }, main });
    assert.equal(r!.comparison.equal, true, JSON.stringify(r!.comparison.diffs));
    assert.equal(r!.comparison.crash, true);
  });
});

describe("no-direct-spawn check", () => {
  test("flags child_process, fs and global fetch", () => {
    const src = [
      'import { spawn } from "node:child_process";',
      'import * as fs from "fs";',
      'import { readFile } from "node:fs/promises";',
      'const cp = require("child_process");',
      "const m = await import('node:fs');",
      "export async function main() { return fetch('http://x'); }",
      "const g = globalThis.fetch;",
    ].join("\n");
    const found = findDirectAccess(src);
    assert.deepEqual(found.map((f) => [f.line, f.what]), [
      [1, "child_process"],
      [2, "fs"],
      [3, "fs"],
      [4, "child_process"],
      [5, "fs"],
      [6, "fetch"],
      [7, "fetch"],
    ]);
  });

  test("a port that goes through io is clean; comments and io.fetch do not count", () => {
    const src = [
      "// import { spawn } from 'node:child_process'; fetch('x')",
      "/* const fs = require('fs'); */",
      'import { join } from "node:path";',
      "export async function main(argv, io) {",
      "  const r = await io.spawn('git', ['status'], { timeoutMs: 1 });",
      "  const text = io.fs.readFile('a').toString();",
      "  const res = await io.fetch('http://x');",
      "  return { exit: 0, stdout: 'see node:fs and fetch(x)', stderr: '' };",
      "}",
    ].join("\n");
    assert.deepEqual(findDirectAccess(src), []);
  });

  test("a port calls io.fetch(; a destructured bare fetch( is flagged (round 2)", () => {
    assert.deepEqual(findDirectAccess("export async function main(a, io) { return io.fetch('u'); }"), []);
    assert.equal(findDirectAccess("export async function main(a, io) { const { fetch } = io; return fetch('u'); }").length, 1);
  });

  test("findDirectAccess sees the fs import of the kit file itself", () => {
    const own = fs.readFileSync(new URL("../paritykit.ts", import.meta.url), "utf8");
    assert.ok(findDirectAccess(own).some((f) => f.what === "fs"), "the check sees fs imports in a real file");
  });
});

describe("revision: traceback, atomic writes, hermetic live runner, root boundary", () => {
  const tb = "Traceback (most recent call last):\n  File x\nValueError: bad\n";

  test("a traceback relaxes stderr only: stdout is still compared", () => {
    const c = compareObserved(obs({ exit: 1, stdout: "printed A\n", stderr: tb }), obs({ exit: 1, stdout: "printed B\n", stderr: "ValueError: bad\n" }), cmpOpts);
    assert.deepEqual(c.diffs.map((d) => d.kind), ["stdout"]);
    assert.equal(compareObserved(obs({ exit: 1, stdout: "A\n", stderr: tb }), obs({ exit: 1, stdout: "A\n", stderr: "ValueError: bad\n" }), cmpOpts).equal, true);
  });

  test("a traceback's last line gets root mapping", () => {
    const last = (root: string): string => `${tb.split("\n")[0]}\nOSError: no ${root}/x\n`;
    const sb = new Normaliser({ home: "/x/home", cwd: "/x/cwd", repoTop: "/x/repo", tmp: "/x/tmp", agentDir: "/x/home/.pi/agent" });
    const c = compareObserved(obs({ exit: 1, stderr: last("/REPO") }), obs({ exit: 1, stderr: last("/x/repo") }), { expectedNorm: norm, actualNorm: sb });
    assert.equal(c.equal, true, JSON.stringify(c.diffs));
  });

  const atomic: PortMain = async (_a, io) => {
    io.fs.writeFile("L.md.tmp", "final");
    io.fs.rename("L.md.tmp", "L.md");
    return { exit: 0, stdout: "", stderr: "" };
  };

  test("atomic write: a record that mirrors write + rename is equal; final bytes are checked", async () => {
    const mirror = rec({ effects: [{ op: "write", path: path.join(ROOTS.cwd, "L.md.tmp"), blob: "final" }, { op: "rename", from: path.join(ROOTS.cwd, "L.md.tmp"), to: path.join(ROOTS.cwd, "L.md") }] });
    const pr = await runPortOnRecord(atomic, mirror);
    try {
      assert.deepEqual([...pr.observed.writes.keys()].map((p) => path.basename(p)), ["L.md"]);
      assert.equal(pr.observed.writes.get(path.join(pr.sandbox.roots.cwd, "L.md"))?.toString(), "final");
      assert.equal(judge({ record: mirror, sandbox: pr.sandbox, actual: pr.observed }).outcome, "equal");
    } finally {
      pr.sandbox.remove();
    }
    const wrong = rec({ effects: [{ op: "write", path: path.join(ROOTS.cwd, "L.md.tmp"), blob: "other" }, { op: "rename", from: path.join(ROOTS.cwd, "L.md.tmp"), to: path.join(ROOTS.cwd, "L.md") }] });
    const pw = await runPortOnRecord(atomic, wrong);
    try {
      const j = judge({ record: wrong, sandbox: pw.sandbox, actual: pw.observed });
      assert.equal(j.outcome, "unexplained");
      assert.deepEqual(j.diffs.map((d) => d.kind), ["files"]);
    } finally {
      pw.sandbox.remove();
    }
  });

  test("a written file that is removed again is not a final file", () => {
    const r = rec({ effects: [{ op: "write", path: "/REPO/work/t", blob: "x" }, { op: "remove", path: "/REPO/work/t" }] });
    const st = finalState(r.effects);
    assert.equal(st.writes.size, 0);
    assert.deepEqual(st.ops.map((o) => o.op), ["remove"]);
  });

  describe("live runner", () => {
    test("HOME and USERPROFILE point into the sandbox home for both sides", async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const code = "import os,sys;sys.stdout.buffer.write((os.path.expanduser('~') + '\\n').encode())";
      const main: PortMain = async (_a, io) => ({ exit: 0, stdout: `${io.env.HOME}\n`, stderr: "" });
      const [r] = await runLive(py, { python: { code }, main });
      assert.equal(r!.comparison.equal, true, JSON.stringify(r!.comparison.diffs));
      const printed = r!.python.stdout.trim();
      assert.notEqual(printed, os.homedir());
      assert.equal(path.basename(printed), "home");
      assert.equal(path.basename(path.dirname(printed)).startsWith("pf-live-"), true);
    });

    test("homeEnv sets HOME and USERPROFILE", () => {
      const e = homeEnv(path.resolve("/sb/home"));
      assert.equal(e.HOME, path.resolve("/sb/home"));
      assert.equal(e.USERPROFILE, path.resolve("/sb/home"));
    });
  });

  describe("needPython", () => {
    const info = { executable: "python3" } as unknown as PythonInfo;
    const mkT = (): { skipped: string[]; t: Pick<TestContext, "skip"> } => {
      const skipped: string[] = [];
      return { skipped, t: { skip: (m?: string) => void skipped.push(m ?? "") } };
    };
    test("returns Python when found", async () => {
      const { t, skipped } = mkT();
      assert.equal(await needPython(t, async () => info, {}), info);
      assert.deepEqual(skipped, []);
    });
    test("skips when none is found and CI is not set", async () => {
      const { t, skipped } = mkT();
      assert.equal(await needPython(t, async () => null, {}), undefined);
      assert.equal(skipped.length, 1);
    });
    test("fails when none is found and CI is set", async () => {
      const { t, skipped } = mkT();
      await assert.rejects(() => needPython(t, async () => null, { CI: "true" }), /need Python/);
      assert.deepEqual(skipped, []);
    });
  });

  describe("root mapping boundary", () => {
    test("/REPO does not map inside /REPOSITORY or /REPO.bak, but at a separator, end or punctuation", () => {
      assert.equal(norm.text("/REPOSITORY/x"), "/REPOSITORY/x");
      assert.equal(norm.text("/REPO.bak/x"), "/REPO.bak/x");
      assert.equal(norm.text("/REPO/x /REPO. (/REPO) '/REPO' /REPO"), "<repoTop>/x <repoTop>. (<repoTop>) '<repoTop>' <repoTop>");
      assert.equal(norm.text("/HOMEWORK /HOME"), "/HOMEWORK <home>");
    });

    test("the sandbox maps record text with the same boundary", () => {
      const sb = buildSandbox(rec());
      try {
        assert.equal(sb.mapIn("/REPOSITORY"), "/REPOSITORY");
        assert.equal(sb.mapIn("/REPO/work"), sb.roots.cwd);
      } finally {
        sb.remove();
      }
    });

    test("a root with non-ASCII letters maps in file bytes; invalid UTF-8 stays exact", () => {
      const n = new Normaliser({ home: "/h\u00e4user/m\u00fcller" });
      const w = (b: Buffer): Observed => obs({ writes: new Map([["/f", b]]) });
      const o = { expectedNorm: n, actualNorm: new Normaliser({ home: "/tmp/sb/home" }) };
      assert.equal(compareObserved(w(Buffer.from("at /h\u00e4user/m\u00fcller/x")), w(Buffer.from("at /tmp/sb/home/x")), o).equal, true);
      assert.equal(compareObserved(w(Buffer.from([0xff, 0x41])), w(Buffer.from([0xff, 0x42])), o).equal, false);
      assert.equal(compareObserved(w(Buffer.from([0xff, 0x41])), w(Buffer.from([0xff, 0x41])), o).equal, true);
    });
  });

  describe("no-direct-spawn bypasses", () => {
    const kinds = (src: string): string[] => findDirectAccess(src).map((f) => f.what);
    test("repo spawn.ts import, getBuiltinModule, createRequire", () => {
      assert.deepEqual(kinds('import { defaultSpawner } from "../spawn.ts";'), ["spawn"]);
      assert.deepEqual(kinds('import { defaultSpawner } from "./spawn";'), ["spawn"]);
      assert.deepEqual(kinds('const fs = process.getBuiltinModule("node:fs");'), ["builtin"]);
      assert.deepEqual(kinds('import { createRequire } from "node:module";\nconst r = createRequire(import.meta.url);'), ["builtin", "builtin"]);
    });
    for (const m of ["http", "https", "net", "dgram", "tls"]) {
      test(`${m} with and without node:`, () => {
        assert.deepEqual(kinds(`import * as x from "node:${m}";`), ["net"]);
        assert.deepEqual(kinds(`const x = require("${m}");`), ["net"]);
      });
    }
    test("a regex literal that looks like a comment start does not hide an import", () => {
      assert.deepEqual(kinds('const re = /\\/*/;\nimport { spawn } from "node:child_process";\nconst z = 1; /* end */'), ["child_process"]);
      assert.deepEqual(kinds("const a = 4 / 2; const b = x /* c */ / 3;\nimport 'fs';"), ["fs"]);
    });
    test("a function parameter or block named fetch does not disable the global-fetch check", () => {
      assert.deepEqual(kinds('if (io.fetch) { }\nawait fetch("http://y");'), ["fetch"]);
      assert.deepEqual(kinds('function h(fetch) { return fetch; }\nawait fetch("http://y");'), ["fetch"]);
    });
    test("fetch inside a template expression is found", () => {
      assert.deepEqual(kinds("const s = `a ${await fetch('http://x')} b`;"), ["fetch"]);
      assert.deepEqual(kinds("const s = `a fetch('x') ${io.fetch('x')}`;"), []);
    });
    test("globalThis.fetch and fetch( are flagged; io.fetch is allowed", () => {
      assert.deepEqual(kinds("await globalThis.fetch('u');"), ["fetch"]);
      assert.deepEqual(kinds("await fetch('u');"), ["fetch"]);
      assert.deepEqual(kinds("await io.fetch('u');"), []);
      assert.deepEqual(kinds("const { fetch } = io; await fetch('u');"), ["fetch"]);
    });
  });
});

describe("write ordering, argparse output, outside roots and drive roots", () => {
  async function run(main: PortMain, r: ParityRecord) {
    const pr = await runPortOnRecord(main, r);
    try {
      return { j: judge({ record: r, sandbox: pr.sandbox, actual: pr.observed }), roots: pr.sandbox.roots };
    } finally {
      pr.sandbox.remove();
    }
  }
  const printEnv =
    (keys: string[]): PortMain =>
    async (_a, io) => ({ exit: 0, stdout: keys.map((k) => `${k}=${io.env[k]}\n`).join(""), stderr: "" });

  test("a replayed port sees the sandbox home and temp redirects", async () => {
    const keys = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "TMPDIR", "TEMP", "TMP", "FOREMAN_TEST_TMP_ROOT", "PI_FOREMAN_TEST_TMP", "PI_FOREMAN_TEST_AGENT_DIR"];
    const seen: Record<string, string | undefined> = {};
    const main: PortMain = async (a, io) => {
      for (const k of keys) seen[k] = io.env[k];
      return printEnv(keys)(a, io);
    };
    const { roots } = await run(main, rec());
    assert.equal(seen.HOME, roots.home);
    assert.equal(seen.USERPROFILE, roots.home);
    assert.equal(seen.PI_CODING_AGENT_DIR, roots.agentDir);
    assert.equal(seen.PI_FOREMAN_TEST_AGENT_DIR, roots.agentDir);
    for (const k of ["TMPDIR", "TEMP", "TMP", "FOREMAN_TEST_TMP_ROOT", "PI_FOREMAN_TEST_TMP"]) assert.equal(seen[k], roots.tmp, k);
  });

  test("the recorded env wins on the same key, with roots mapped; other keys stay", async () => {
    let seen: Record<string, string> = {};
    const main: PortMain = async (_a, io) => {
      seen = { ...io.env };
      return { exit: 0, stdout: "", stderr: "" };
    };
    const { roots } = await run(main, rec({ env: { HOME: "/HOME/alt", NO_COLOR: "1" } }));
    assert.equal(seen.HOME, `${roots.home}/alt`);
    assert.equal(seen.NO_COLOR, "1");
    assert.equal(seen.USERPROFILE, roots.home);
  });

  describe("no-direct-spawn, wider module list", () => {
    const kinds = (src: string): string[] => findDirectAccess(src).map((f) => f.what);
    test("a destructured io fetch does not hide a global fetch elsewhere", () => {
      assert.deepEqual(kinds("const { fetch } = io;\nawait globalThis.fetch('u');"), ["fetch"]);
      assert.deepEqual(kinds("const { fetch } = io;\nawait fetch('u');"), ["fetch"]);
      assert.deepEqual(kinds("await io.fetch('u');"), []);
    });
    test("template-literal module names", () => {
      assert.deepEqual(kinds("const m = await import(`node:fs`);"), ["fs"]);
      assert.deepEqual(kinds("const c = require(`child_process`);"), ["child_process"]);
      assert.deepEqual(kinds("const s = `node:fs ${x}`;"), []);
    });
    for (const m of ["worker_threads", "vm", "inspector", "inspector/promises", "node:sqlite"]) {
      test(`${m} is flagged`, () => {
        const name = m.startsWith("node:") ? m : `node:${m}`;
        assert.deepEqual(kinds(`import * as x from "${name}";`), ["module"]);
      });
    }
    test("bare sqlite is another package; process.binding is flagged", () => {
      assert.deepEqual(kinds('import x from "sqlite";'), []);
      assert.deepEqual(kinds("process.binding('fs');"), ["builtin"]);
    });
    test("an absolute path import of spawn.ts", () => {
      assert.deepEqual(kinds('import { defaultSpawner } from "/abs/repo/extensions/core-adapter/spawn.ts";'), ["spawn"]);
      assert.deepEqual(kinds('import { s } from "C:\\\\repo\\\\spawn.ts";'), ["spawn"]);
      assert.deepEqual(kinds('import { s } from "file:///repo/spawn.ts";'), ["spawn"]);
      assert.deepEqual(kinds('import { s } from "/abs/spawner.ts";'), []);
    });
  });

  describe("Windows drive roots", () => {
    const win = new Normaliser({ home: "C:\\src\\repo" });
    test("a drive letter compares case-insensitively", () => {
      assert.equal(win.text("c:\\src\\repo\\b"), "<home>\\b");
      assert.equal(win.text("c:/SRC/repo/b"), "<home>/b");
      assert.equal(win.text("C:\\src\\repo"), "<home>");
    });
    test("the boundary rule still holds", () => {
      assert.equal(win.text("c:\\src\\repository\\b"), "c:\\src\\repository\\b");
      assert.equal(win.text("c:\\src\\repo.bak"), "c:\\src\\repo.bak");
    });
    test("a POSIX root stays case-sensitive off win32", { skip: process.platform === "win32" }, () => {
      assert.equal(new Normaliser({ home: "/Home" }).text("/home/x"), "/home/x");
    });
  });

  test("a record read outside the five roots is unfaithful, not unexplained", async () => {
    const r = rec({ reads: [{ path: "/etc/elsewhere/conf", blob: "x" }], stdout: "x\n" });
    const main: PortMain = async () => ({ exit: 0, stdout: "other\n", stderr: "" });
    const { j } = await run(main, r);
    assert.equal(j.outcome, "unfaithful");
    assert.match(j.reason ?? "", /\/etc\/elsewhere\/conf/);
    const same = await run(async () => ({ exit: 0, stdout: "x\n", stderr: "" }), r);
    assert.equal(same.j.outcome, "equal");
  });
});

describe("one-pass mapping, traceback needs a crash, `..name`, raw bytes", () => {
  test("a sandbox below a record root: mapIn maps once and a correct echo port is equal", async () => {
    const fakeHome = fs.realpathSync.native(mkTestTmp("pf-fakehome-"));
    const base = path.join(fakeHome, ".cache", "pi-foreman-tests");
    fs.mkdirSync(base, { recursive: true });
    const prev = process.env.PI_FOREMAN_TEST_TMP;
    process.env.PI_FOREMAN_TEST_TMP = base;
    try {
      const roots = {
        home: fakeHome,
        agentDir: path.join(fakeHome, ".pi", "agent"),
        cwd: path.join(fakeHome, "git", "repo"),
        repoTop: path.join(fakeHome, "git", "repo"),
        tmp: path.join(path.dirname(fakeHome), "xtmp-not-there"),
      };
      const ledger = path.join(roots.agentDir, "ledger.md");
      const r = rec({ cwd: roots.cwd, roots, argv: [ledger], stdout: `${ledger}\n` });
      const sb = buildSandbox(r);
      try {
        assert.equal(sb.mapIn(ledger), path.join(sb.roots.agentDir, "ledger.md"));
        const echo: PortMain = async (argv) => ({ exit: 0, stdout: `${argv.join(" ")}\n`, stderr: "" });
        const pr = await runPortOnRecord(echo, r);
        try {
          assert.equal(judge({ record: r, sandbox: pr.sandbox, actual: pr.observed }).outcome, "equal");
        } finally {
          pr.sandbox.remove();
        }
      } finally {
        sb.remove();
      }
    } finally {
      if (prev === undefined) delete process.env.PI_FOREMAN_TEST_TMP;
      else process.env.PI_FOREMAN_TEST_TMP = prev;
      rmTestTmp(fakeHome);
    }
  });

  test("normalisation maps in one pass: a placeholder is not mapped again", () => {
    const n = new Normaliser({ home: "/h", agentDir: "/h/a" });
    assert.equal(n.text("/h/a/x /h/y"), "<agentDir>/x <home>/y");
    const n2 = new Normaliser({ home: "/h", other: "/<home>" });
    assert.equal(n2.text("/h/x"), "<home>/x");
  });

  test("a traceback printed with exit 0 is ordinary stderr", () => {
    const tb = "child said:\nTraceback (most recent call last):\n  File x\nValueError: a\n";
    const c = compareObserved(obs({ exit: 0, stderr: tb }), obs({ exit: 0, stderr: "something else\n" }), cmpOpts);
    assert.equal(c.crash, false);
    assert.deepEqual(c.diffs.map((d) => d.kind), ["stderr"]);
    assert.equal(compareObserved(obs({ exit: 0, stderr: tb }), obs({ exit: 0, stderr: tb }), cmpOpts).equal, true);
    assert.equal(compareObserved(obs({ exit: 1, stderr: tb }), obs({ exit: 1, stderr: "ValueError: a\n" }), cmpOpts).crash, true);
  });

  test("`..name` directly under the root is inside; a real `..` segment escapes", async () => {
    await withTmp((dir) => {
      const fr = createFileRoot(dir);
      fr.writeFile("..cache", "x");
      assert.equal(fr.readFile("..cache").toString(), "x");
      assert.throws(() => fr.readFile("../x"));
    });
  });

  test("output that is not valid UTF-8 compares as exact bytes", () => {
    const a = rec({ stdout: { b64: Buffer.from([0x61, 0xff, 0x0a]).toString("base64") } });
    const b = rec({ stdout: { b64: Buffer.from([0x61, 0xfe, 0x0a]).toString("base64") } });
    const oa = observedOfRecord(a);
    const ob = observedOfRecord(b);
    assert.deepEqual(compareObserved(oa, ob, cmpOpts).diffs.map((d) => d.kind), ["stdout"]);
    assert.equal(compareObserved(oa, observedOfRecord(a), cmpOpts).equal, true);
    // A port can only emit text: U+FFFD text never equals the invalid bytes.
    assert.equal(compareObserved(oa, obs({ stdout: "a�\n" }), cmpOpts).equal, false);
    const e = rec({ stderr: { b64: Buffer.from([0xff]).toString("base64") } });
    const f = rec({ stderr: { b64: Buffer.from([0xfe]).toString("base64") } });
    assert.deepEqual(compareObserved(observedOfRecord(e), observedOfRecord(f), cmpOpts).diffs.map((d) => d.kind), ["stderr"]);
  });
});

describe("Node 22 regex syntax, left boundary, outside reads, wider spawn check", () => {
  test("a Windows drive root builds its pattern without inline modifiers (Node 22 safe)", () => {
    const n = new Normaliser({ home: "C:\\src\\repo", tmp: "c:/Tmp" });
    assert.equal(n.text("C:\\SRC\\repo\\a and C:/tmp/b"), "<home>\\a and <tmp>/b");
  });

  const posix = { home: "/home/u", agentDir: "/home/u/.pi/agent", cwd: "/home/u/repo", repoTop: "/home/u/repo", tmp: "/tmp" };
  test("a root does not match behind a name or inside a longer name", () => {
    const n = new Normaliser({ repoTop: "/REPO" });
    for (const s of ["/REPO..x", "/REPO-old", "x/REPO/y", "a.b/REPO", "/REPO~1"]) assert.equal(n.text(s), s, s);
    assert.equal(n.text("see /REPO. and (/REPO/y)"), "see <repoTop>. and (<repoTop>/y)");
    const sb = buildSandbox(rec({ cwd: "/REPO", roots: { ...ROOTS, cwd: "/REPO" } }));
    try {
      for (const s of ["/REPO..x", "/REPO-old", "x/REPO/y"]) assert.equal(sb.mapIn(s), s, s);
    } finally {
      sb.remove();
    }
  });

  test("a second root name inside the first root's path is not mapped", () => {
    assert.equal(new Normaliser(posix).text("/home/u/repo/tmp/x"), "<cwd>/tmp/x");
    const sb = buildSandbox(rec({ cwd: posix.cwd, roots: posix }));
    try {
      assert.equal(sb.mapIn("/home/u/repo/tmp/x"), `${sb.roots.cwd}/tmp/x`);
    } finally {
      sb.remove();
    }
  });

  test("a port echoing argv[0] under a root that contains another root's name is equal", async () => {
    const r = rec({ cwd: posix.cwd, roots: posix, argv: ["/home/u/repo/tmp/x"], stdout: "/home/u/repo/tmp/x\n" });
    const pr = await runPortOnRecord(async (argv) => ({ exit: 0, stdout: `${argv[0]}\n`, stderr: "" }), r);
    try {
      assert.equal(judge({ record: r, sandbox: pr.sandbox, actual: pr.observed }).outcome, "equal");
    } finally {
      pr.sandbox.remove();
    }
  });

  describe("a read outside the roots", () => {
    const r = rec({ reads: [{ path: "/etc/elsewhere/conf", blob: "x" }], stdout: "x\n" });
    const differ: PortMain = async () => ({ exit: 0, stdout: "other\n", stderr: "" });
    const go = async (extra: Partial<Parameters<typeof judge>[0]>) => {
      const pr = await runPortOnRecord(differ, r);
      try {
        return judge({ record: r, sandbox: pr.sandbox, actual: pr.observed, ...extra });
      } finally {
        pr.sandbox.remove();
      }
    };
    test("without a faithful Python replay the difference is unfaithful", async () => {
      assert.equal((await go({})).outcome, "unfaithful");
    });
    test("with a Python replay equal to the record the difference is judged normally", async () => {
      assert.equal((await go({ pythonReplay: observedOfRecord(r) })).outcome, "unexplained");
      const rule: ExplainRule = { id: "R", reason: "known", kind: "stdout" };
      const j = await go({ pythonReplay: observedOfRecord(r), rules: [rule] });
      assert.equal(j.outcome, "explained");
      assert.deepEqual(j.rules, ["R"]);
    });
    test("a Python replay that differs from the record is unfaithful", async () => {
      assert.equal((await go({ pythonReplay: obs({ stdout: "zzz\n" }) })).outcome, "unfaithful");
    });
  });

  describe("no-direct-spawn, wider spawn check", () => {
    const kinds = (src: string): string[] => findDirectAccess(src).map((f) => f.what);
    test("a tagged-template fetch call", () => {
      assert.deepEqual(kinds("await fetch`http://u`;"), ["fetch"]);
      assert.deepEqual(kinds("await io.fetch`u`;"), []);
    });
    test("process.dlopen", () => {
      assert.deepEqual(kinds("process.dlopen(m, 'x.node');"), ["builtin"]);
    });
    test("a regex after `)` cannot hide an import", () => {
      assert.deepEqual(kinds("if (x) /a\\//.test(y); import fs from \"node:fs\";"), ["fs"]);
      assert.deepEqual(kinds("if (x) /'/.test(y);\nfetch(\"u\");"), ["fetch"]);
      assert.deepEqual(kinds(`const r = (a) / 2;\nimport fs from "node:fs";`), ["fs"]);
    });
    test("a spawn.ts import in other letter case", () => {
      assert.deepEqual(kinds('import { s } from "../Spawn.ts";'), ["spawn"]);
      assert.deepEqual(kinds('import { s } from "../SPAWN";'), ["spawn"]);
    });
  });
});

describe("JSON-escaped roots (a Windows root inside JSON text)", () => {
  const win = { home: "C:\\Users\\m", agentDir: "C:\\Users\\m\\.pi\\agent", cwd: "C:\\src\\repo", repoTop: "C:\\src\\repo", tmp: "C:\\Tmp" };
  test("Normaliser.text replaces the doubled-backslash spelling in one pass", () => {
    const n = new Normaliser(win);
    assert.equal(n.text(JSON.stringify({ a: "C:\\src\\repo\\x", b: "C:\\Users\\m\\.pi\\agent\\c" })), '{"a":"<cwd>\\\\x","b":"<agentDir>\\\\c"}');
    assert.equal(n.text("C:\\src\\repo\\x"), "<cwd>\\x");
  });
  // win32 shape on every OS: a backslash outer sandbox root and a POSIX-spelled record.
  const outerOf = (name: string): string => `C:\\sb\\${name}`;
  const posixRec = { home: "/HOME", agentDir: "/HOME/.pi/agent", cwd: "/REPO/work", repoTop: "/REPO", tmp: "/TMP" };
  const derived = (): { roots: Record<string, string>; mapIn: (t: string) => string; rec: Normaliser; sb: Normaliser } => {
    const { target, placed } = deriveSandboxRoots(posixRec, outerOf);
    return {
      roots: target,
      mapIn: (t) => mapRootText(t, placed),
      rec: new Normaliser(posixRec),
      sb: new Normaliser(target),
    };
  };

  test("win32 shape, every OS: a nested sandbox root is mapIn(record root): outer root plus the recorded tail", () => {
    const d = derived();
    assert.equal(d.roots.repoTop, "C:\\sb\\repoTop");
    assert.equal(d.roots.cwd, "C:\\sb\\repoTop/work");
    assert.equal(d.roots.agentDir, "C:\\sb\\home/.pi/agent");
    for (const n of ["home", "agentDir", "cwd", "repoTop", "tmp"] as const) assert.equal(d.mapIn(posixRec[n]), d.roots[n], n);
    assert.equal(d.mapIn("/HOME/alt"), "C:\\sb\\home/alt");
    assert.equal(d.mapIn("/REPOSITORY/x"), "/REPOSITORY/x");
    assert.equal(d.mapIn("at /REPO/work/a.txt\nhome /HOME/alt\n"), "at C:\\sb\\repoTop/work/a.txt\nhome C:\\sb\\home/alt\n");
  });

  test("win32 shape, every OS: a port echoing a mapped nested path compares equal (Normaliser, judge, canonCall)", async () => {
    const d = derived();
    for (const t of ["/REPO/work/a", "/REPO/work", "/HOME/.pi/agent/ledger.md", "/HOME/.pi/agent", "/REPO/x", "/HOME/alt", "/REPO/work/sub/b"]) {
      assert.equal(d.sb.text(d.mapIn(t)), d.rec.text(t), t);
    }
    const argv = ["/REPO/work/a", "/HOME/.pi/agent/l.md", "/REPO/x", "/HOME/alt"];
    // compareObserved: the record side's text against the sandbox spelling of the same text
    const j = compareObserved(obs({ stdout: `${argv.join(" ")}\n` }), obs({ stdout: `${argv.map(d.mapIn).join(" ")}\n` }), {
      expectedNorm: d.rec,
      actualNorm: d.sb,
    });
    assert.equal(j.equal, true, JSON.stringify(j.diffs));
    // the replay spawner: a child called with a mapped nested path is the recorded child, not "diverged at child k"
    const recorded = { argv: ["git", "-C", "/REPO/work", "--git-dir=/HOME/.pi/agent/g"], cwd: "/REPO/work", stdin: "", env: {}, exit: 0, stdout: "", stderr: "" };
    const rs = replaySpawner([recorded], { recordNorm: d.rec, sandboxNorm: d.sb, baseEnv: {}, cwd: d.roots.cwd! });
    const res = await rs.spawn("git", ["-C", d.mapIn("/REPO/work"), `--git-dir=${d.mapIn("/HOME/.pi/agent/g")}`], { timeoutMs: 1000, cwd: d.roots.cwd });
    assert.equal(res.code, 0);
    assert.equal(rs.finish(), undefined);
  });

  test("on every OS the real sandbox gives the same comparison for a nested cwd and agentDir", async () => {
    const r = rec({ argv: ["/REPO/work/a", "/HOME/.pi/agent/l", "/REPO/x", "/HOME/alt"], stdout: "/REPO/work/a /HOME/.pi/agent/l /REPO/x /HOME/alt\n" });
    const pr = await runPortOnRecord(async (argv) => ({ exit: 0, stdout: `${argv.join(" ")}\n`, stderr: "" }), r);
    try {
      const j = judge({ record: r, sandbox: pr.sandbox, actual: pr.observed });
      assert.equal(j.outcome, "equal", JSON.stringify(j.diffs));
    } finally {
      pr.sandbox.remove();
    }
  });

  test("posix sandbox: argv, env and file text map a nested tail the same way and the file holds it", () => {
    const sb = buildSandbox(rec({ reads: [{ path: "/REPO/work/in.txt", blob: "see /REPO/work/x and /HOME/alt" }] }));
    try {
      assert.equal(sb.mapIn("/REPO/work/x"), `${sb.roots.cwd}/x`);
      assert.equal(sb.mapIn("/HOME/alt"), `${sb.roots.home}/alt`);
      assert.equal(fs.readFileSync(path.join(sb.roots.cwd, "in.txt"), "utf8"), `see ${sb.roots.cwd}/x and ${sb.roots.home}/alt`);
    } finally {
      sb.remove();
    }
  });

  test("mapIn maps the doubled spelling to an equally escaped sandbox path", () => {
    const sb = buildSandbox(rec({ cwd: win.cwd, roots: win }));
    try {
      const esc = sb.roots.cwd.replace(/\\/g, "\\\\");
      assert.equal(sb.mapIn(JSON.stringify({ p: "C:\\src\\repo\\x" })), `{"p":"${esc}\\\\x"}`);
      assert.equal(JSON.parse(sb.mapIn(JSON.stringify({ p: "C:\\src\\repo" }))).p, sb.roots.cwd);
    } finally {
      sb.remove();
    }
  });
});

describe("child answers map into the sandbox, `..` record paths resolve lexically", () => {
  const gitTop = { argv: ["git", "rev-parse", "--show-toplevel"], cwd: "/REPO/work", stdin: "", env: {}, exit: 0, stdout: "/REPO\n", stderr: "" };
  test("a child answer holding a record root reaches the port as the sandbox path", async () => {
    const main: PortMain = async (_a, io) => {
      const r = await io.spawn("git", ["rev-parse", "--show-toplevel"], { timeoutMs: 1, cwd: io.cwd });
      return { exit: 0, stdout: `repo: ${r.stdout}`, stderr: "" };
    };
    const r = rec({ children: [gitTop], stdout: "repo: /REPO\n" });
    const pr = await runPortOnRecord(main, r);
    try {
      assert.equal(judge({ record: r, sandbox: pr.sandbox, actual: pr.observed }).outcome, "equal");
    } finally {
      pr.sandbox.remove();
    }
  });
  test("a port reads a file under the root a child answered with", async () => {
    const main: PortMain = async (_a, io) => {
      const r = await io.spawn("git", ["rev-parse", "--show-toplevel"], { timeoutMs: 1, cwd: io.cwd });
      return { exit: 0, stdout: io.fs.readFile(`${r.stdout.trim()}/f.txt`).toString(), stderr: "" };
    };
    const r = rec({ reads: [{ path: "/REPO/f.txt", blob: "x" }], children: [gitTop], stdout: "x" });
    const pr = await runPortOnRecord(main, r);
    try {
      assert.equal(judge({ record: r, sandbox: pr.sandbox, actual: pr.observed }).outcome, "equal");
    } finally {
      pr.sandbox.remove();
    }
  });
  test("replaySpawner without mapOut returns the answer as recorded; a binary answer stays bytes", async () => {
    const sb = buildSandbox(rec());
    try {
      const bin = { b64: Buffer.from([0xff, 0xfe, 0x2f]).toString("base64") };
      const o = { recordNorm: sb.recordNorm, sandboxNorm: sb.sandboxNorm, baseEnv: {}, cwd: sb.roots.cwd };
      const raw = replaySpawner([{ ...gitTop, stdout: bin }], o);
      const a = await raw.spawn("git", ["rev-parse", "--show-toplevel"], { timeoutMs: 1, cwd: sb.roots.cwd });
      const mapped = replaySpawner([gitTop], { ...o, mapOut: (t) => sb.mapIn(t) });
      const b = await mapped.spawn("git", ["rev-parse", "--show-toplevel"], { timeoutMs: 1, cwd: sb.roots.cwd });
      assert.equal(Buffer.from(a.stdout, "latin1").toString("hex"), "fffe2f");
      assert.equal(b.stdout, `${sb.roots.repoTop}\n`);
      const bm = replaySpawner([{ ...gitTop, stdout: bin }], { ...o, mapOut: (t) => sb.mapIn(t) });
      assert.equal(Buffer.from((await bm.spawn("git", ["rev-parse", "--show-toplevel"], { timeoutMs: 1, cwd: sb.roots.cwd })).stdout, "latin1").toString("hex"), "fffe2f");
    } finally {
      sb.remove();
    }
  });
  test("a record path with `..` resolves before it is placed", () => {
    const sb = buildSandbox(rec({ reads: [{ path: "/REPO/../etc/x", blob: "e" }, { path: "/REPO/work/a/../b", blob: "b" }] }));
    try {
      assert.deepEqual(sb.outside, ["/REPO/../etc/x"]);
      assert.equal(sb.mapPath("/REPO/../etc/x"), path.join(sb.dir, "other", "etc", "x"));
      assert.equal(fs.readFileSync(path.join(sb.dir, "other", "etc", "x"), "utf8"), "e");
      assert.equal(sb.mapPath("/REPO/work/a/../b"), path.join(sb.roots.cwd, "b"));
      assert.equal(fs.readFileSync(path.join(sb.roots.cwd, "b"), "utf8"), "b");
    } finally {
      sb.remove();
    }
  });
  test("a listed name that is a directory only through a `..` read path builds", () => {
    const sb = buildSandbox(rec({ lists: [{ dir: "/REPO", names: ["sub"] }], reads: [{ path: "/REPO/x/../sub/f", blob: "y" }] }));
    try {
      assert.equal(fs.readFileSync(path.join(sb.roots.repoTop, "sub", "f"), "utf8"), "y");
    } finally {
      sb.remove();
    }
  });
  test("a listed directory spelled with `..` is a directory for reads below it", () => {
    const sb = buildSandbox(rec({ lists: [{ dir: "/REPO/a/../sub", names: ["f"] }], reads: [{ path: "/REPO/sub/f/g", blob: "y" }] }));
    try {
      assert.equal(fs.readFileSync(path.join(sb.roots.repoTop, "sub", "f", "g"), "utf8"), "y");
    } finally {
      sb.remove();
    }
  });
  test("a record effect path with `..` equals the port's resolved path", async () => {
    const main: PortMain = async (_a, io) => {
      io.fs.writeFile(path.join(io.cwd, "b.txt"), "z");
      return { exit: 0, stdout: "", stderr: "" };
    };
    const r = rec({ effects: [{ op: "write", path: [ROOTS.cwd, "a", "..", "b.txt"].join(path.sep), blob: "z" }] });
    const pr = await runPortOnRecord(main, r);
    try {
      assert.equal(judge({ record: r, sandbox: pr.sandbox, actual: pr.observed }).outcome, "equal");
    } finally {
      pr.sandbox.remove();
    }
  });
});
