// Live comparison of a Python library module (no `main` of its own) with its port: one driver script, written to the test's temp folder, makes a list of calls
// and prints one JSON line per call; the TypeScript side makes the same calls. The driver is passed to runLive as a script, never as `-c`, so the cover mode of the
// parity hook follows it into the module. Calls that start with `@` change or show the folder on both sides alike.
import assert from "node:assert/strict";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import type { TestContext } from "node:test";
import type { PortIo, PortOutput } from "../paritykit.ts";
import { pyJsonDumps, pyJsonParse, ValueError, type PyDict, type PyValue } from "../pyjson.ts";
import { PyOSError, PyUncaught, PyUnicodeDecodeError } from "../pytext.ts";
import { applyVolatile, needPython, runLive, type LiveCase, type LiveResult, type Observed, type VolatileField } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

export const SCRIPTS = path.resolve(import.meta.dirname, "..", "..", "..", "scripts");
/** `foreman_session.py` has a launcher route without `-X utf8`, so its library functions are compared under both. */
export const FLAG_SETS = [["-X", "utf8", "-E", "-s"], ["-E", "-s"]];

export type Call = [fn: string, ...args: unknown[]];
/** The port's functions by their Python name; the arguments come in the value model of pyjson.ts. */
export type Table = Record<string, (io: PortIo, ...args: PyValue[]) => unknown>;

const DRIVER = String.raw`import contextlib, importlib, json, os, re, stat, sys, time
sys.path.insert(0, sys.argv[1])
module = importlib.import_module(sys.argv[2])

# Windows has only the read-only mark; the other bits are made up, and Python (777 for a folder) and Node (666) make up different ones.
MODE = 0o222 if os.name == "nt" else 0o777


def tree(top):
    out = []
    for name in sorted(os.listdir(top)):
        p = os.path.normpath(os.path.join(top, name))
        st = os.lstat(p)
        kind = "link" if stat.S_ISLNK(st.st_mode) else "dir" if stat.S_ISDIR(st.st_mode) else "file"
        out.append("%s %s %o" % (p.replace(os.sep, "/"), kind, 0 if kind == "link" else st.st_mode & MODE))
        if kind == "dir":
            out.extend(tree(p))
    return out


def age(p, seconds):
    then = time.time() - seconds
    os.utime(p, (then, then))


def show(p):
    with open(p, "rb") as f:
        return f.read().decode("latin-1")


def env(name, value=None):
    os.environ.pop(name, None)
    if value is not None:
        os.environ[name] = value


REAL = {}


def fail(*ops):
    def full(*args, **kw):
        raise OSError(28, "No space left on device", args[0], None, *args[1:2])
    def create(name, *args, **kw):
        raise OSError(28, "No space left on device", name)
    def fdopen(step):
        def nameless(*args):
            raise OSError(28, "No space left on device")
        def opened(*args, **kw):
            f = REAL["fdopen"](*args, **kw)
            close = f.close
            setattr(f, step, nameless if step == "write" else lambda: (close(), nameless()))
            return f
        return opened
    steps = {"create": ("open", create), "write": ("fdopen", fdopen("write")), "close": ("fdopen", fdopen("close"))}
    for op in ops:
        name, fn = steps.get(op, (op, full))
        REAL.setdefault(name, getattr(os, name))
        setattr(os, name, fn)


class Shown:  # an entry of a listing that is made up
    def __init__(self, folder, name):
        self.name, self.path = name, os.path.join(folder, name)
    def is_symlink(self):
        return False
    def is_dir(self, follow_symlinks=True):
        return False


def crowd(folder, n):  # from here on the folder lists n files that are not there
    REAL.setdefault("scandir", os.scandir)
    here = os.path.abspath(folder)
    def scandir(p="."):
        return contextlib.nullcontext(Shown(p, str(i)) for i in range(n)) if os.path.abspath(p) == here else REAL["scandir"](p)
    os.scandir = scandir


ACTIONS = {"@crowd": crowd, "@env": env, "@fail": fail, "@tree": tree, "@age": age, "@chmod": lambda p, bits: os.chmod(p, bits), "@mkdir": lambda p: os.makedirs(p),
           "@rmdir": lambda p: os.rmdir(p), "@show": show}
MASK = re.compile(r"(\.(?:sessions|trust)-)[a-z0-9_]{8}(\.json)")


def leftovers(top):
    names = [n for n in os.listdir(top) if MASK.search(n)]
    for n in names:
        os.remove(os.path.join(top, n))
    return [MASK.sub(r"\1<random>\2", n) for n in names]


ACTIONS["@leftovers"] = leftovers
for name, *args in json.loads(sys.stdin.read()):
    fn = ACTIONS.get(name) or getattr(module, name)
    try:
        value = fn(*args)
        answer = {"value": str(value) if isinstance(value, os.PathLike) else value}
    except OSError as e:
        answer = {"oserror": MASK.sub(r"\1<random>\2", str(e))}
    except Exception as e:
        answer = {"exception": type(e).__name__}
    print(json.dumps(answer))
for op, real in REAL.items():  # the cover mode writes its file with os.replace after this
    setattr(os, op, real)
`;

const MODE = process.platform === "win32" ? 0o222 : 0o777; // as in the driver
function tree(top: string): string[] {
  return fs.readdirSync(top).sort().flatMap((name) => {
    const p = path.join(top, name);
    const st = fs.lstatSync(p);
    const kind = st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "file";
    return [`${p.split(path.sep).join("/")} ${kind} ${(kind === "link" ? 0 : st.mode & MODE).toString(8)}`, ...(kind === "dir" ? tree(p) : [])];
  });
}

const TEMP_NAME = /(\.(?:sessions|trust)-)[a-z0-9_]{8}(\.json)/;
/** The steps of a new temp file: mkstemp's `os.open`, then the write and the close of its content. */
const TEMP_STEPS = { create: "openSync", write: "writeSync", close: "closeSync" } as const;
/** Runs `f` while one of Node's calls fails with a full disk. As the real errors, only the one of the open has a path. */
function withFailing<T>(step: keyof typeof TEMP_STEPS, f: () => T): T {
  const name = TEMP_STEPS[step];
  const { [name]: real, closeSync } = nodeFs;
  const full = (first: unknown): never => {
    if (step === "close") closeSync(first as number);
    throw Object.assign(new Error("no space"), { code: "ENOSPC", errno: -28, syscall: step }, step === "create" ? { path: String(first) } : {});
  };
  Object.assign(nodeFs, { [name]: full });
  syncBuiltinESMExports();
  try {
    return f();
  } finally {
    Object.assign(nodeFs, { [name]: real });
    syncBuiltinESMExports();
  }
}

const ACTIONS: Table = {
  // From here on these calls of Python's `os` fail with a full disk, on this side the members of the file root that stand for them; `create`, `write` and
  // `close` are the steps of a new temp file.
  "@fail": (io, ...ops) => {
    for (const op of ops as string[]) {
      if (Object.hasOwn(TEMP_STEPS, op)) {
        const real = io.fs.writeTempExclusive!.bind(io.fs);
        Object.assign(io.fs, { writeTempExclusive: (...args: Parameters<typeof real>) => withFailing(op as keyof typeof TEMP_STEPS, () => real(...args)) });
        continue;
      }
      const member = { replace: "rename", unlink: "unlink", rmdir: "rmdirEntry" }[op];
      if (!member) throw new Error(`no member for os.${op}`);
      const full = (p: string): never => { throw Object.assign(new Error("no space"), { code: "ENOSPC", errno: -28, path: p }); };
      Object.assign(io.fs, { [member]: full });
    }
  },
  // Not LiveCase.env: runLive puts the sandbox's own PI_CODING_AGENT_DIR, HOME and temp folders over it.
  "@env": (io, name, value) => {
    delete io.env[name as string];
    if (typeof value === "string") io.env[name as string] = value;
  },
  // Lists the temp files that stayed and removes them: their random names would differ in the file comparison.
  "@leftovers": (io, top) => {
    const dir = path.join(io.cwd, top as string);
    const names = fs.readdirSync(dir).filter((n) => TEMP_NAME.test(n));
    for (const n of names) fs.rmSync(path.join(dir, n));
    return names.map((n) => n.replace(TEMP_NAME, "$1<random>$2"));
  },
  "@tree": (io, top) => {
    const strip = `${io.cwd.split(path.sep).join("/")}/`;
    return tree(path.join(io.cwd, top as string)).map((line) => (line.startsWith(strip) ? line.slice(strip.length) : line));
  },
  "@age": (io, p, seconds) => {
    const then = Date.now() / 1000 - Number(seconds);
    fs.utimesSync(path.join(io.cwd, p as string), then, then);
  },
  "@chmod": (io, p, bits) => fs.chmodSync(path.join(io.cwd, p as string), Number(bits)),
  "@mkdir": (io, p) => void fs.mkdirSync(path.join(io.cwd, p as string), { recursive: true }),
  "@rmdir": (io, p) => fs.rmdirSync(path.join(io.cwd, p as string)),
  "@show": (io, p) => fs.readFileSync(path.join(io.cwd, p as string), "latin1"),
};

function answerOf(e: unknown): PyDict {
  if (e instanceof PyOSError) return new Map([["oserror", e.message.replace(/(\.(?:sessions|trust)-)[a-z0-9_]{8}(\.json)/g, "$1<random>$2")]]);
  if (e instanceof PyUncaught) return new Map([["exception", e.type]]);
  if (e instanceof ValueError || e instanceof PyUnicodeDecodeError) return new Map([["exception", "ValueError"]]);
  throw e;
}

/** The port's side of the driver: the calls come from stdin, as in Python. */
export function libMain(table: Table): (argv: string[], io: PortIo) => Promise<PortOutput> {
  return async (_argv, io) => {
    let stdout = "";
    for (const call of pyJsonParse(io.stdin) as PyValue[][]) {
      const [name, ...args] = call as [string, ...PyValue[]];
      let answer: PyDict;
      try {
        const fn = ACTIONS[name] ?? table[name];
        if (!fn) throw new Error(`no function ${name}`);
        answer = new Map([["value", ((await fn(io, ...args)) ?? null) as PyValue]]);
      } catch (e) {
        answer = answerOf(e);
      }
      stdout += `${pyJsonDumps(answer)}${process.platform === "win32" ? "\r\n" : "\n"}`;
    }
    return { exit: 0, stdout, stderr: "" };
  };
}

/**
 * The random name of each side's sandbox. runLive replaces the roots in plain and in JSON text; the message of a Python OSError holds the `repr` of a path, and in
 * a JSON line its Windows backslashes are escaped twice.
 */
export const SANDBOX: VolatileField = { name: "sandbox", pattern: /pf-live-[A-Za-z0-9]{6}/, reason: "mkdtemp name" };

/** The first difference of each output and file with the text around it: the comparison cuts its texts at 300 characters. */
function firstDifferences({ python, ts }: LiveResult): string {
  const texts = (o: Observed): Map<string, string> =>
    new Map([["stdout", o.stdout], ["stderr", o.stderr], ...[...o.writes].map(([p, b]) => [p, b.toString("latin1")] as const)].map(([k, v]) => [applyVolatile(k, [SANDBOX]), applyVolatile(v, [SANDBOX])]));
  const [a, b] = [texts(python), texts(ts)];
  return [...a].flatMap(([name, x]) => {
    const y = b.get(name);
    if (y === undefined || x === y) return [];
    let at = 0;
    while (x[at] === y[at]) at++;
    const around = (s: string): string => JSON.stringify(s.slice(Math.max(0, at - 80), at + 120));
    return [`${name} differs first at character ${at}\n python: ${around(x)}\n port:   ${around(y)}`];
  }).join("\n");
}

/** The case of these calls. The driver is written to `folder`, which the caller removes: `bun test` runs several files in one process, so no hook of one file may own it. */
export function libCase(folder: string, module: string, table: Table, calls: readonly Call[], more: Partial<LiveCase> = {}): LiveCase {
  // Escaped to ASCII: without `-X utf8` Python reads stdin in the code page of the system.
  const stdin = JSON.stringify(calls).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const script = path.join(folder, "driver.py");
  fs.writeFileSync(script, DRIVER);
  return { python: { script }, main: libMain(table), argv: [SCRIPTS, module], stdin, flagSets: FLAG_SETS, volatile: [SANDBOX], ...more };
}

export interface LibRun {
  /** One parsed line per call, as Python printed it. */
  answers: { value?: unknown; oserror?: string; exception?: string }[];
  result: LiveResult;
}

/** Runs the calls on both sides under each flag set; fails on any difference in the answers or the files. Null when no Python is there. */
export async function sameCalls(t: TestContext, module: string, table: Table, calls: readonly Call[], more?: Partial<LiveCase>): Promise<LibRun[] | null> {
  const py = await needPython(t);
  if (!py) return null;
  const folder = mkTestTmp("pf-pylib-");
  let results: LiveResult[];
  try {
    results = await runLive(py, libCase(folder, module, table, calls, more));
  } finally {
    rmTestTmp(folder);
  }
  assert.deepEqual(results.map((r) => r.flags), FLAG_SETS);
  return results.map((result) => {
    assert.equal(result.python.exit, 0, result.python.stderr);
    assert.equal(result.comparison.equal, true, `${result.flags.join(" ")}: ${JSON.stringify(result.comparison.diffs, null, 1)}\n${firstDifferences(result)}`);
    const answers = result.python.stdout.split(/\r?\n/).filter((l) => l !== "").map((l) => JSON.parse(l) as LibRun["answers"][number]);
    assert.equal(answers.length, calls.length);
    return { answers, result };
  });
}
