// Static line and branch analysis of scripts/parity_cov.mjs: hand counts, calibration against real sys.monitoring BRANCH events, report classes, --corpus, not-followed list.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { runChildSync } from "./_childrun.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { needPython } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { STATIC_SNIPPET, buildReport, formatReport, installerSpawns, parityTestsOf, readCoverDir, runtimeNotFollowed, staticAnalysis } from "../../../scripts/parity_cov.mjs";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");
const COV = path.join(REPO, "scripts", "parity_cov.mjs");

// A fixture that drives every branch both ways: if/elif/else, ternary, and/or, while, for with and without break, comprehension, generator, try/except, match, assert, async for.
const FIXTURE = `import asyncio

def ifelse(x):
    if x == 1:
        return "one"
    elif x == 2:
        return "two"
    else:
        return "other"

def ternary(x):
    return "pos" if x > 0 else "neg"

def andor(a, b):
    r = a and b
    s = a or b
    return r, s, (a and b) or (not a)

def whiles(n):
    i = 0
    while i < n:
        i += 1
    return i

def while_cond(n, total):
    while n > 0 and total < 100:
        total += n
        n -= 1
    return total

def for_plain(items):
    t = 0
    for it in items:
        t += it
    return t

def for_break(items):
    for it in items:
        if it > 2:
            break
    else:
        return "nobreak"
    return "break"

def comp(items):
    return [i for i in items if i % 2], {i: i for i in items if i}, sum(i for i in items if i > 1)

def gen(items):
    for i in items:
        if i:
            yield i

def tryexc(x):
    try:
        if x == "k":
            raise KeyError(x)
        if x == "o":
            raise OverflowError(x)
        return 10 // x
    except ZeroDivisionError:
        return "zero"
    except (TypeError, ValueError):
        return "type"
    except OverflowError:
        return "overflow"

def matcher(x):
    match x:
        case 1:
            return "one"
        case [a, b]:
            return "pair"
        case {"k": v}:
            return "map"
        case str() if x:
            return "str"
        case _:
            return "other"

def asserter(x):
    assert x > 0, "bad"
    return x

async def agen(items):
    for i in items:
        yield i

async def asyncfor(items):
    out = []
    async for v in agen(items):
        if v:
            out.append(v)
    return out

def drive():
    for v in (1, 2, 3):
        ifelse(v)
    ternary(1); ternary(-1)
    for a in (0, 1):
        for b in (0, 1):
            andor(a, b)
    whiles(0); whiles(2)
    while_cond(0, 0); while_cond(3, 0); while_cond(1, 200); while_cond(3, 99)
    for_plain([]); for_plain([1, 2])
    for_break([1]); for_break([1, 5])
    comp([]); comp([0, 1, 2, 3])
    list(gen([])); list(gen([0, 1]))
    tryexc(1); tryexc(0); tryexc("a")
    tryexc("o")
    try:
        tryexc("k")
    except KeyError:
        pass
    for v in (1, [1, 2], [1, 2, 3], {"k": 1}, {}, {"j": 1}, "s", "", 3.5):
        matcher(v)
    asserter(1)
    try:
        asserter(0)
    except AssertionError:
        pass
    try:
        try:
            asserter(None)
        except AssertionError:
            pass
    except TypeError:
        pass
    asyncio.run(asyncfor([])); asyncio.run(asyncfor([0, 1]))
`;

// The test's own BRANCH tool (id 3), not the hook: prints every observed (qualname, firstlineno, offset, dest) of the fixture file.
const OBSERVE = `import sys, json, importlib.util
path = sys.argv[1]
mon = sys.monitoring
mon.use_tool_id(3, "cal")
seen = set()
def on_branch(code, off, dest):
    if code.co_filename == path:
        seen.add((code.co_qualname, code.co_firstlineno, off, dest))
mon.register_callback(3, mon.events.BRANCH, on_branch)
mon.set_events(3, mon.events.BRANCH)
spec = importlib.util.spec_from_file_location("fixture", path)
m = importlib.util.module_from_spec(spec)
sys.modules["fixture"] = m
spec.loader.exec_module(m)
m.drive()
mon.set_events(3, 0)
sys.stdout.write(json.dumps(sorted(seen)))
`;

interface Stat {
  python: string;
  lines: number[];
  branches: { q: string; f: number; o: number; line: number | null; outcomes: { kind: string; dests: number[] }[] }[];
}

function tmpDir(t: { after: (fn: () => void) => void }, prefix = "pf-cov-"): string {
  const d = mkTestTmp(prefix);
  t.after(() => rmTestTmp(d));
  return d;
}

test("static analysis of a small module matches a hand count", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const file = path.join(dir, "small.py");
  // lines: def f (1), if (2), return (3), return (4), for (6), body (7)
  fs.writeFileSync(file, "def f(x):\n    if x:\n        return 1\n    return 2\n\nfor i in range(2):\n    total = i\n");
  const stat = staticAnalysis(py.executable, file) as Stat;
  assert.deepEqual(stat.lines, [1, 2, 3, 4, 6, 7]);
  assert.equal(stat.python, `${py.version[0]}.${py.version[1]}`);
  assert.equal(stat.branches.length, 2, "one if and one for loop");
  assert.deepEqual(stat.branches.map((b) => `${b.q}:${b.line}`).sort((a, b) => a.localeCompare(b)), ["<module>:6", "f:2"]);
  for (const b of stat.branches) assert.deepEqual(b.outcomes.map((o) => o.kind), ["taken", "notTaken"]);
  assert.equal(stat.branches.reduce((n, b) => n + b.outcomes.length, 0), 4);
});

test("calibration: every real BRANCH event is in the static table and every fixture outcome is observed", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const file = fs.realpathSync(dir) + path.sep + "fixture.py";
  fs.writeFileSync(file, FIXTURE);
  const stat = staticAnalysis(py.executable, file) as Stat;
  const r = runChildSync(py.executable, ["-X", "utf8", "-I", "-c", OBSERVE, file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const observed = JSON.parse(r.stdout) as [string, number, number, number][];
  assert.ok(observed.length > 40, "the fixture raised BRANCH events");
  // static table: (qualname, firstlineno, offset, dest) -> outcome kinds
  const table = new Map<string, string[]>();
  for (const b of stat.branches) for (const o of b.outcomes) for (const d of o.dests) {
    const k = JSON.stringify([b.q, b.f, b.o, d]);
    table.set(k, [...(table.get(k) ?? []), o.kind]);
  }
  const unknown = observed.filter((e) => !table.has(JSON.stringify(e)));
  assert.deepEqual(unknown, [], "an observed branch event the static table does not know");
  for (const [k, kinds] of table) assert.equal(kinds.length, 1, `destination ${k} belongs to two outcomes`);
  const hit = new Set<string>();
  for (const [q, f, o, d] of observed) hit.add(`${q}|${f}|${o}|${table.get(JSON.stringify([q, f, o, d]))![0]}`);
  const missed: string[] = [];
  for (const b of stat.branches) {
    if (b.q === "drive") continue; // the driver is not part of what the inputs must cover
    for (const o of b.outcomes) if (!hit.has(`${b.q}|${b.f}|${b.o}|${o.kind}`)) missed.push(`${b.q} line ${b.line} ${o.kind}`);
  }
  assert.deepEqual(missed, [], "a fixture outcome no input drove");
  const quals = new Set(stat.branches.map((b) => b.q));
  for (const q of ["ifelse", "ternary", "andor", "whiles", "while_cond", "for_plain", "for_break", "comp", "gen", "tryexc", "matcher", "asserter", "asyncfor"]) assert.ok(quals.has(q) || q === "asyncfor", `${q} has branches`);
});

test("the static snippet is a plain python -I -c program", () => {
  assert.ok(STATIC_SNIPPET.includes("co_lines") && STATIC_SNIPPET.includes("POP_JUMP_IF_FALSE") && STATIC_SNIPPET.includes("NOT_TAKEN"));
});

// ---- report classes -------------------------------------------------------------------------------------------------------------------

const MODULE_SRC = "def f(x):\n    if x:\n        return 1\n    return 2\n\nfor i in range(2):\n    total = i\n";

function writeCover(dir: string, name: string, content: unknown): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(content));
}

function cli(args: string[]) {
  return spawnSync(process.execPath, [COV, ...args], { encoding: "utf8", env: { ...process.env, FOREMAN_TEST_LOCK: "0" }, timeout: 120_000 });
}

test("report classes from fixture cover dirs: parity, unit only, never; branches not recorded for list-only files", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const file = fs.realpathSync(dir) + path.sep + "small.py";
  fs.writeFileSync(file, MODULE_SRC);
  writeCover(path.join(dir, "unit"), "1-1.json", { [file]: [1, 2, 3, 6] });
  writeCover(path.join(dir, "parity"), "2-1.json", { [file]: [1, 2, 6, 7] });
  const r = cli([file, "--from", `${path.join(dir, "unit")},${path.join(dir, "parity")}`, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.deepEqual(rep.lines, { executable: 6, parity: 4, unitOnly: 1, never: 1, neverList: [4] });
  assert.equal(rep.branches.recorded, false);
  assert.equal(rep.branches.parity, null);
  assert.equal(rep.branches.outcomes, 4);
  const text = cli([file, "--from", `${path.join(dir, "unit")},${path.join(dir, "parity")}`]);
  assert.match(text.stdout, /lines: {4}executable 6, parity 4, unit tests only 1, never 1/);
  assert.match(text.stdout, /never reached: 4\n/);
  assert.match(text.stdout, /parity not recorded, unit tests only not recorded, never not recorded/);
});

test("the object form with branches gives branch classes; another python version is skipped, its lines still count", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const file = fs.realpathSync(dir) + path.sep + "small.py";
  fs.writeFileSync(file, MODULE_SRC);
  const stat = staticAnalysis(py.executable, file) as Stat;
  const f = stat.branches.find((b) => b.q === "f")!;
  const loop = stat.branches.find((b) => b.q === "<module>")!;
  const ev = (b: Stat["branches"][number], kind: string) => [b.q, b.f, b.o, b.outcomes.find((o) => o.kind === kind)!.dests.at(-1)];
  const version = stat.python;
  const unit = [{ path: "u", data: { [file]: { lines: [1, 2], branches: [ev(f, "taken"), ev(loop, "notTaken")], python: version } } }];
  const parity = [{ path: "p", data: { [file]: { lines: [3, 4], branches: [ev(f, "notTaken")], python: version } } }];
  const rep = buildReport({ module: "small.py", stat, unit, parity, modulePath: file });
  assert.equal(rep.branches.recorded, true);
  assert.deepEqual([rep.branches.outcomes, rep.branches.parity, rep.branches.unitOnly, rep.branches.never], [4, 1, 2, 1]);
  assert.deepEqual(rep.branches.neverList, [{ qualname: "<module>", line: 6, outcome: "taken" }]);
  assert.equal(rep.branchesSkipped, 0);
  // the same events from a file of another Python version: ignored and counted, lines kept
  const other = [{ path: "o", data: { [file]: { lines: [1, 2, 3], branches: [ev(f, "taken")], python: "2.7" } } }];
  const skipped = buildReport({ module: "small.py", stat, unit: other, parity: [], modulePath: file });
  assert.equal(skipped.branchesSkipped, 1);
  assert.equal(skipped.branches.recorded, false);
  assert.equal(skipped.lines.unitOnly, 3);
  assert.match(formatReport(skipped), /ignored: another Python version/);
});

test("--corpus moves a line from never to parity", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const file = fs.realpathSync(dir) + path.sep + "small.py";
  fs.writeFileSync(file, MODULE_SRC);
  writeCover(path.join(dir, "unit"), "1-1.json", { [file]: [1] });
  writeCover(path.join(dir, "parity"), "2-1.json", { [file]: [2] });
  writeCover(path.join(dir, "corpus", "sub"), "3-1.json", { [file]: [3, 4] });
  const from = `${path.join(dir, "unit")},${path.join(dir, "parity")}`;
  const without = JSON.parse(cli([file, "--from", from, "--json"]).stdout);
  const withCorpus = JSON.parse(cli([file, "--from", from, "--corpus", path.join(dir, "corpus"), "--json"]).stdout);
  assert.deepEqual([without.lines.parity, without.lines.never], [1, 4]);
  assert.deepEqual([withCorpus.lines.parity, withCorpus.lines.never], [3, 2]);
});

test("not followed: a note file child, a live-c entry and the installer -I lines are listed", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const file = fs.realpathSync(dir) + path.sep + "small.py";
  fs.writeFileSync(file, MODULE_SRC);
  fs.mkdirSync(path.join(dir, "unit"));
  fs.mkdirSync(path.join(dir, "parity"));
  const child = JSON.stringify({ argv: ["python", "-c", "pass"], caller: "tests/test_x.py:12" });
  fs.writeFileSync(path.join(dir, "unit", "not-followed-77.jsonl"), `${child}\n${child}\nnot json\n`);
  fs.writeFileSync(path.join(dir, "parity", "not-followed-live.jsonl"), `${JSON.stringify({ kind: "live-c", case: "print(1)\nprint(2)" })}\n`);
  const rep = JSON.parse(cli([file, "--from", `${path.join(dir, "unit")},${path.join(dir, "parity")}`, "--json"]).stdout);
  const nf = rep.notFollowed as { kind: string; where: string; argv?: string[] }[];
  assert.deepEqual(nf.filter((n) => n.kind === "child"), [{ kind: "child", where: "tests/test_x.py:12", argv: ["python", "-c", "pass"] }]);
  assert.deepEqual(nf.filter((n) => n.kind === "live-c"), [{ kind: "live-c", where: "runLive -c case: print(1)" }]);
  const installer = nf.filter((n) => n.kind === "installer");
  assert.equal(installer.length, installerSpawns().length);
  assert.ok(installer.length >= 9 && installer.every((n) => /^tests\/installer\/.+\.mjs:\d+$/.test(n.where)));
  assert.ok(installer.some((n) => n.where.startsWith("tests/installer/test-tmp-preload.test.mjs:")));
  assert.deepEqual(runtimeNotFollowed([path.join(dir, "missing")]), []);
});

test("parity tests of a module: exact stem, with or without a part", (t) => {
  const dir = tmpDir(t);
  const testDir = path.join(dir, "extensions", "core-adapter", "test");
  fs.mkdirSync(testDir, { recursive: true });
  for (const n of ["ledger.parity.test.ts", "ledger.gen.parity.test.ts", "ledger_x.parity.test.ts", "foreman.parity.test.ts", "foreman_config.gen.parity.test.ts", "ledger.test.ts", "xledger.parity.test.ts"]) fs.writeFileSync(path.join(testDir, n), "");
  assert.deepEqual(parityTestsOf("ledger", dir), ["extensions/core-adapter/test/ledger.gen.parity.test.ts", "extensions/core-adapter/test/ledger.parity.test.ts"]);
  assert.deepEqual(parityTestsOf("foreman", dir), ["extensions/core-adapter/test/foreman.parity.test.ts"]);
  assert.deepEqual(parityTestsOf("foreman_config", dir), ["extensions/core-adapter/test/foreman_config.gen.parity.test.ts"]);
  assert.deepEqual(parityTestsOf("none", dir), []);
});

test("readCoverDir reads nested cover JSON and skips what is not one", (t) => {
  const dir = tmpDir(t);
  writeCover(dir, "1-1.json", { "/x.py": [1] });
  writeCover(path.join(dir, "n"), "2-1.json", { "/y.py": { lines: [2] } });
  fs.writeFileSync(path.join(dir, "bad.json"), "{");
  fs.writeFileSync(path.join(dir, "list.json"), "[1]");
  assert.equal(readCoverDir(dir).length, 2);
  assert.equal(readCoverDir(dir, { onlyHook: true }).length, 1 + 1);
});

test("a pass that ran tests but wrote no cover file is exit 2, never 'never reached'", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const quiet = path.join(dir, "quiet.test.ts");
  fs.writeFileSync(quiet, 'import { test } from "node:test";\ntest("writes no cover file", () => {});\n');
  // pr_ops has no registered fuzz target. A module with one (safe_ops: norm) also runs it, which writes a cover file, so the parity pass is not empty and the unit pass starts.
  const r = cli(["pr_ops", "--tests", quiet]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /pass parity wrote no cover file/);
});

test("a pass whose runner ends with exit 75 is 'did not finish', not 'wrote no cover file'", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const runner = path.join(dir, "fake-runner.mjs");
  fs.writeFileSync(runner, 'console.log("waiting for the lock");\nprocess.exit(75);\n');
  const r = spawnSync(process.execPath, [COV, "safe_ops", "--tests", path.join(dir, "x.test.ts")], {
    encoding: "utf8",
    env: { ...process.env, FOREMAN_TEST_LOCK: "0", PI_FOREMAN_PARITY_COV_RUNNER: runner },
    timeout: 120_000,
  });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /pass parity did not finish \(exit 75\); run the same command again/);
  assert.doesNotMatch(r.stderr, /wrote no cover file/);
});

test("the parity pass runs on the targeted lane", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const dir = tmpDir(t);
  const runner = path.join(dir, "fake-runner.mjs");
  const seen = path.join(dir, "argv.json");
  fs.writeFileSync(runner, `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(75);\n`);
  spawnSync(process.execPath, [COV, "safe_ops", "--tests", path.join(dir, "x.test.ts")], {
    encoding: "utf8",
    env: { ...process.env, FOREMAN_TEST_LOCK: "0", PI_FOREMAN_PARITY_COV_RUNNER: runner },
    timeout: 120_000,
  });
  const argv = JSON.parse(fs.readFileSync(seen, "utf8"));
  assert.equal(argv[0], "--targeted");
  assert.ok(argv.includes("--import"));
});

test("usage errors are exit 2", () => {
  assert.equal(cli([]).status, 2);
  assert.equal(cli(["no_such_module"]).status, 2);
  assert.equal(cli(["safe_ops", "--from", "onlyone"]).status, 2);
  assert.equal(cli(["safe_ops", "--bogus"]).status, 2);
});
