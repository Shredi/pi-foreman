#!/usr/bin/env node
// Parity coverage report for one Python module: which lines (and branches) the comparison tests reach, which only the Python unit tests reach, which nothing reaches.
// Usage: node scripts/parity_cov.mjs <module.py | name> [--from <unitDir>,<parityDir>] [--corpus <dir>] [--tests <file,...>] [--json]
//   <name> without a slash is scripts/<name>.py. Without --from, two passes run through scripts/foreman_test_run.mjs (so they wait behind its machine-wide lock; this script takes none)
//   with the parity hook in cover mode and PI_FOREMAN_PARITY_COVER=<tmp>/<pass>:
//     unit pass:   the Python unit tests (`test:parity-cover` of package.json, out dir replaced)
//     parity pass: the module's parity tests (extensions/core-adapter/test/<stem>.parity.test.ts and <stem>.<part>.parity.test.ts; --tests replaces the list), then
//                  scripts/parity_fuzz.mjs for the registry targets whose file is the module (default seeds 1-3)
//   --from reads existing cover dirs instead (the tests use it). --corpus merges every cover JSON (hook format) under <dir> into the parity hits.
// Lines: the executable lines come from the module's code objects (co_lines over nested code objects). Branches: the conditional jumps that raise sys.monitoring BRANCH
// events, two outcomes each (taken, not taken). Branch hits are read from a cover file in the object form {"lines": [...], "branches": [[qualname, firstlineno, offset, dest], ...],
// "python": "3.13"}; a plain list holds lines only. Today's hook writes lists only, so branches print "not recorded" until the hook records them. A file written by another
// Python version than the static snippet's has its branches ignored (counted in branchesSkipped); its lines count. Both the static snippet and the passes use the interpreter
// python.ts finds. A code object is keyed (co_qualname, co_firstlineno): two lambdas on one line merge (stated limit).
// Exit: 0 report printed; 2 usage error, no Python, or a pass that ran but wrote no cover file. A failing test run is a warning (its cover file still counts).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findPythonInfo } from "../extensions/core-adapter/test/_parity-fuzz.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COVER_KEY = "PI_FOREMAN_PARITY_COVER";
// The runner of a pass; PI_FOREMAN_PARITY_COV_RUNNER replaces it (the tests use a fake runner script, no real lock).
const RUNNER = process.env.PI_FOREMAN_PARITY_COV_RUNNER || path.join(root, "scripts", "foreman_test_run.mjs");
const HOOK = path.join(root, "scripts", "parity_hook.py");
const REGISTRY = path.join(root, "extensions", "core-adapter", "test", "parity-fuzz-targets.ts");

/** Static analysis, run as `python -X utf8 -I -c <snippet> <module>`: executable lines and the branch table of the module's code objects. */
export const STATIC_SNIPPET = String.raw`import sys, json, dis, types
JUMPS = ("POP_JUMP_IF_FALSE", "POP_JUMP_IF_TRUE", "POP_JUMP_IF_NONE", "POP_JUMP_IF_NOT_NONE", "FOR_ITER")
MARKERS = ("NOT_TAKEN", "END_FOR", "POP_ITER")
def walk(code):
    yield code
    for c in code.co_consts:
        if isinstance(c, types.CodeType):
            yield from walk(c)
def analyse(path):
    with open(path, "rb") as fh:
        src = fh.read()
    top = compile(src, path, "exec", dont_inherit=True)
    lines = set()
    branches = []
    for code in walk(top):
        for start, end, line in code.co_lines():
            if line:
                lines.add(line)
        ins = list(dis.get_instructions(code))
        at = {i.offset: k for k, i in enumerate(ins)}
        def dests(off):
            out = [off]
            k = at.get(off)
            while k is not None and k + 1 < len(ins):
                prev = ins[k - 1].opname if k else ""
                if ins[k].opname in MARKERS or (ins[k].opname == "POP_TOP" and prev == "END_FOR"):
                    k += 1
                    out.append(ins[k].offset)
                else:
                    break
            return out
        for k, i in enumerate(ins):
            if i.opname in JUMPS and k + 1 < len(ins):
                line = i.positions.lineno if i.positions else None
                branches.append({"q": code.co_qualname, "f": code.co_firstlineno, "o": i.offset, "line": line,
                                 "outcomes": [{"kind": "taken", "dests": dests(i.argval)}, {"kind": "notTaken", "dests": dests(ins[k + 1].offset)}]})
    return {"python": "%d.%d" % sys.version_info[:2], "lines": sorted(lines), "branches": branches}
sys.stdout.write(json.dumps(analyse(sys.argv[1])))
`;

/** The static facts of one module with the given interpreter (throws when it cannot be read or compiled). */
export function staticAnalysis(pythonExe, file) {
  const r = spawnSync(pythonExe, ["-X", "utf8", "-I", "-c", STATIC_SNIPPET, file], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`static analysis of ${file} failed: ${r.error?.message ?? r.stderr}`);
  return JSON.parse(r.stdout);
}

const realCache = new Map();
const realOf = (p) => {
  let r = realCache.get(p);
  if (r === undefined) {
    try {
      r = fs.realpathSync.native(p);
    } catch {
      r = path.resolve(p);
    }
    realCache.set(p, r);
  }
  return r;
};

/** Every `.json` under `dir` (recursive) as cover entries: {file -> {lines, branches|null, python|null}} per cover file. Unreadable files are skipped. */
export function readCoverDir(dir, { onlyHook = false } = {}) {
  const out = [];
  const walk = (d) => {
    let names = [];
    try {
      names = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".json") && (!onlyHook || /^\d+-\d+\.json$/.test(e.name))) {
        try {
          const data = JSON.parse(fs.readFileSync(p, "utf8"));
          if (data && typeof data === "object" && !Array.isArray(data)) out.push({ path: p, data });
        } catch {
          // not a cover file
        }
      }
    }
  };
  walk(dir);
  return out;
}

/** The part of the cover files that concerns `modulePath`: line set, branch events kept per cover file. */
function hitsOf(coverFiles, modulePath, pythonVersion) {
  const lines = new Set();
  const events = [];
  let withBranches = 0;
  let skipped = 0;
  for (const { data } of coverFiles) {
    for (const [file, value] of Object.entries(data)) {
      if (realOf(file) !== modulePath) continue;
      const obj = Array.isArray(value) ? { lines: value } : value;
      for (const l of obj.lines ?? []) lines.add(l);
      if (Array.isArray(obj.branches)) {
        if (obj.python && String(obj.python) !== pythonVersion) skipped++;
        else {
          withBranches++;
          for (const e of obj.branches) events.push(e);
        }
      }
    }
  }
  return { lines, events, withBranches, skipped };
}

/** Counts, never list and class of every executable line and branch outcome. */
export function buildReport({ module, stat, unit, parity, corpus = [], notFollowed = [], modulePath }) {
  const abs = modulePath;
  const U = hitsOf(unit, abs, stat.python);
  const P = hitsOf([...parity, ...corpus], abs, stat.python);
  const exec = stat.lines;
  const neverLines = exec.filter((l) => !P.lines.has(l) && !U.lines.has(l));
  const lines = {
    executable: exec.length,
    parity: exec.filter((l) => P.lines.has(l)).length,
    unitOnly: exec.filter((l) => !P.lines.has(l) && U.lines.has(l)).length,
    never: neverLines.length,
    neverList: neverLines,
  };
  const outcomes = [];
  const byDest = new Map();
  for (const b of stat.branches) {
    for (const oc of b.outcomes) {
      const o = { qualname: b.q, firstlineno: b.f, offset: b.o, line: b.line, outcome: oc.kind };
      outcomes.push(o);
      for (const d of oc.dests) {
        const k = `${b.q}\u0000${b.f}\u0000${b.o}\u0000${d}`;
        if (!byDest.has(k)) byDest.set(k, []);
        byDest.get(k).push(o);
      }
    }
  }
  const reach = (events) => {
    const hit = new Set();
    for (const [q, f, o, d] of events) for (const oc of byDest.get(`${q}\u0000${f}\u0000${o}\u0000${d}`) ?? []) hit.add(oc);
    return hit;
  };
  const recorded = U.withBranches + P.withBranches > 0;
  /** @type {{recorded: boolean, outcomes: number, parity: number | null, unitOnly: number | null, never: number | null, neverList?: {qualname: string, line: number | null, outcome: string}[]}} */
  const branches = { recorded, outcomes: outcomes.length, parity: null, unitOnly: null, never: null };
  if (recorded) {
    const bp = reach(P.events);
    const bu = reach(U.events);
    const neverB = outcomes.filter((o) => !bp.has(o) && !bu.has(o));
    branches.parity = outcomes.filter((o) => bp.has(o)).length;
    branches.unitOnly = outcomes.filter((o) => !bp.has(o) && bu.has(o)).length;
    branches.never = neverB.length;
    branches.neverList = neverB.map((o) => ({ qualname: o.qualname, line: o.line, outcome: o.outcome }));
  }
  return {
    module,
    python: stat.python,
    lines,
    branches,
    branchesSkipped: U.skipped + P.skipped,
    notFollowed,
  };
}

/** `[1,2,3,7]` -> `1-3, 7`. */
const ranges = (ls) => {
  const out = [];
  for (let i = 0; i < ls.length; ) {
    let j = i;
    while (j + 1 < ls.length && ls[j + 1] === ls[j] + 1) j++;
    out.push(j > i ? `${ls[i]}-${ls[j]}` : String(ls[i]));
    i = j + 1;
  }
  return out.join(", ");
};

export function formatReport(rep, { parityNone = false } = {}) {
  const out = [];
  out.push(`module ${rep.module} (python ${rep.python})`);
  const l = rep.lines;
  out.push(`lines:    executable ${l.executable}, parity ${l.parity}, unit tests only ${l.unitOnly}, never ${l.never}`);
  if (l.neverList.length) out.push(`  never reached: ${ranges(l.neverList)}`);
  const b = rep.branches;
  if (b.recorded) {
    out.push(`branches: outcomes ${b.outcomes}, parity ${b.parity}, unit tests only ${b.unitOnly}, never ${b.never}`);
    for (const n of b.neverList ?? []) out.push(`  never reached: line ${n.line} ${n.qualname} (${n.outcome})`);
  } else {
    out.push(`branches: outcomes ${b.outcomes}, parity not recorded, unit tests only not recorded, never not recorded`);
  }
  if (rep.branchesSkipped) out.push(`  branch data of ${rep.branchesSkipped} cover file(s) ignored: another Python version than ${rep.python}`);
  if (parityNone) out.push("parity inputs: none");
  out.push(`not followed (${rep.notFollowed.length}):`);
  for (const n of rep.notFollowed) out.push(`  ${n.kind}  ${n.where}${n.argv ? `  ${n.argv.join(" ")}` : ""}`);
  return out.join("\n");
}

/** Runtime notes of the passes: `not-followed-*.jsonl` lines ({argv, caller} of a Python child, {kind: "live-c", case} of a -c live case), deduplicated. */
export function runtimeNotFollowed(dirs) {
  const seen = new Set();
  const out = [];
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => /^not-followed-.*\.jsonl$/.test(n)).sort();
    } catch {
      continue;
    }
    for (const n of names) {
      for (const line of fs.readFileSync(path.join(dir, n), "utf8").split("\n")) {
        if (!line.trim()) continue;
        let note;
        try {
          note = JSON.parse(line);
        } catch {
          continue;
        }
        const entry =
          note.kind === "live-c"
            ? { kind: "live-c", where: `runLive -c case: ${String(note.case ?? "").split("\n")[0].slice(0, 80)}` }
            : { kind: "child", where: note.caller ?? "unknown caller", argv: Array.isArray(note.argv) ? note.argv : undefined };
        const key = JSON.stringify(entry);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(entry);
        }
      }
    }
  }
  return out;
}

/** The installer tests start Python with `-I` outside the Python suite: one entry per `spawnSync ... "-I"` line of tests/installer/*.mjs. */
export function installerSpawns(rootDir = root) {
  const dir = path.join(rootDir, "tests", "installer");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".mjs")).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    fs.readFileSync(path.join(dir, n), "utf8").split("\n").forEach((line, i) => {
      if (line.includes("spawnSync") && line.includes('"-I"')) out.push({ kind: "installer", where: `tests/installer/${n}:${i + 1}` });
    });
  }
  return out;
}

/** Parity test files of a module stem: `<stem>.parity.test.ts` and `<stem>.<part>.parity.test.ts` (exact stem). */
export function parityTestsOf(stem, rootDir = root) {
  const dir = path.join(rootDir, "extensions", "core-adapter", "test");
  const rx = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(?:[^.]+\\.)?parity\\.test\\.ts$`);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => rx.test(n)).sort();
  } catch {
    return [];
  }
  return names.map((n) => `extensions/core-adapter/test/${n}`);
}

function usage(msg) {
  process.stderr.write(`parity_cov: ${msg}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { module: "", from: null, corpus: null, tests: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => (i + 1 < argv.length ? argv[++i] : usage(`${a} needs a value`));
    if (a === "--from") {
      const parts = val().split(",");
      if (parts.length !== 2 || !parts[0] || !parts[1]) usage("--from needs <unitDir>,<parityDir>");
      o.from = parts.map((p) => path.resolve(p));
    } else if (a === "--corpus") o.corpus = path.resolve(val());
    else if (a === "--tests") o.tests = val().split(",").filter(Boolean);
    else if (a === "--json") o.json = true;
    else if (a.startsWith("--")) usage(`unknown argument ${a}`);
    else if (o.module) usage("one module only");
    else o.module = a;
  }
  if (!o.module) usage("usage: parity_cov.mjs <module.py | name> [--from <unitDir>,<parityDir>] [--corpus <dir>] [--tests <file,...>] [--json]");
  return o;
}

function resolveModule(arg) {
  const candidates = [path.resolve(arg)];
  if (!arg.includes("/") && !arg.includes("\\")) candidates.push(path.join(root, "scripts", arg.endsWith(".py") ? arg : `${arg}.py`));
  const found = candidates.find((c) => c.endsWith(".py") && fs.existsSync(c));
  if (!found) usage(`no such Python module: ${arg}`);
  return realOf(found);
}

/** One pass through foreman_test_run.mjs with the cover key; a failing run only warns. */
function runPass(name, dir, args) {
  fs.mkdirSync(dir, { recursive: true });
  const r = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 512 * 1024 * 1024,
    env: { ...process.env, [COVER_KEY]: dir, FOREMAN_TEST_REUSE: "0" },
  });
  if (r.error) usage(`pass ${name} did not run: ${r.error.message}`);
  // 75 lock wait ended, 124 time limit, 125 caller gone, 130 stopped, 128+n signal: the pass did not run to its end, so a missing cover file is not "never reached"
  if (r.status === null || [75, 124, 125, 130].includes(r.status) || r.status > 130) usage(`pass ${name} did not finish (exit ${r.status ?? r.signal}); run the same command again\n${`${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").slice(-3).join("\n")}`);
  if (r.status !== 0) {
    const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").slice(-15).join("\n");
    process.stderr.write(`parity_cov: pass ${name} exited ${r.status} (its cover file still counts)\n${tail}\n`);
  }
}

/** A pass that ran and left no cover file is an error, never "never reached". */
function requireCoverFile(name, dir) {
  if (readCoverDir(dir, { onlyHook: true }).length === 0) usage(`pass ${name} wrote no cover file`);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const python = await findPythonInfo();
  if (!python) usage("no Python 3.13+ found");
  const modulePath = resolveModule(o.module);
  const module = path.relative(root, modulePath).split(path.sep).join("/");
  const stem = path.basename(modulePath, ".py");
  const stat = staticAnalysis(python.executable, modulePath);
  let unitDir;
  let parityDir;
  let tmp = null;
  let parityNone = false;
  if (o.from) [unitDir, parityDir] = o.from;
  else {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-parity-cov-"));
    process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true })); // also on the exit 2 of usage()
    unitDir = path.join(tmp, "unit");
    parityDir = path.join(tmp, "parity");
    const tests = o.tests ?? parityTestsOf(stem);
    const { TARGETS } = await import(pathToFileURL(REGISTRY).href);
    const targets = TARGETS.filter((t) => realOf(path.resolve(root, t.file)) === modulePath);
    if (tests.length === 0 && targets.length === 0) parityNone = true;
    else {
      if (tests.length > 0) runPass("parity", parityDir, ["--targeted", "--import", "./extensions/core-adapter/test/_hermetic-env.mjs", ...tests]);
      for (const t of targets) {
        fs.mkdirSync(parityDir, { recursive: true });
        const r = spawnSync(process.execPath, [path.join(root, "scripts", "parity_fuzz.mjs"), "--target", t.name], {
          cwd: root,
          encoding: "utf8",
          windowsHide: true,
          env: { ...process.env, [COVER_KEY]: parityDir, FOREMAN_TEST_REUSE: "0" },
        });
        if (r.status !== 0) process.stderr.write(`parity_cov: fuzz target ${t.name} exited ${r.status}\n${r.stdout}${r.stderr}`);
      }
      requireCoverFile("parity", parityDir);
    }
    // the parity pass goes first: it is short, so a pass without a cover file fails before the long unit run
    runPass("unit", unitDir, ["--exec", "--", python.executable, "-X", "utf8", "-E", "-s", HOOK, "cover", "--out", unitDir, "-m", "unittest", "discover", "-s", "tests"]);
    requireCoverFile("unit", unitDir);
  }
  const unit = readCoverDir(unitDir);
  const parity = readCoverDir(parityDir);
  const corpus = o.corpus ? readCoverDir(o.corpus) : [];
  const notFollowed = [...runtimeNotFollowed([unitDir, parityDir]), ...installerSpawns()];
  const rep = buildReport({ module, stat, unit, parity, corpus, notFollowed, modulePath });
  process.stdout.write(o.json ? `${JSON.stringify(rep, null, 2)}\n` : `${formatReport(rep, { parityNone: parityNone || (o.from !== null && parity.length === 0 && corpus.length === 0) })}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
