// Live comparison of scripts/safe_ops.py with its port: both sides answer the same request in their own copy of a real repository. The Python side runs through a wrapper
// script (written to the test's temp folder), the TypeScript side with a spy around the spawner: each git call is recorded where it starts, with its arguments, folder,
// environment and the tree at that moment. Compared are the answer, the exit code, the files, the ordered git calls and the tree at the end.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { boardIo } from "../board.ts";
import { cmpCodePoints } from "../configvalue.ts";
import { createFileRoot, encodeSurrogateEscapes, type FileRoot, fsdecode, hostPathEnv, type PortIo, type PortMain, type RecordRoots } from "../paritykit.ts";
import { main as safeOps } from "../safe-ops.ts";
import { IGNORED_WALK_CAP, type WorktreeCheck } from "../safeops-archive.ts";
import { opsConfig, type OpsConfig, Precondition, withGitContext } from "../safeops-core.ts";
import { type CheckOptions, checkWorktree, removeWorktree } from "../safeops-worktree.ts";
import { defaultSpawner, type Spawner } from "../spawn.ts";
import { gitTemplate } from "./_git-template.ts";
import { needPython, runLive, type LiveCase, type LiveResult, type VolatileField } from "./_parity.ts";
import { SANDBOX, SCRIPTS } from "./_pylib.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

export const SAFE_OPS_PY = path.join(SCRIPTS, "safe_ops.py");
const win = process.platform === "win32";

/** The variables `_git_env` sets or removes. */
const ENV_KEYS = ["GIT_LITERAL_PATHSPECS", "GIT_TERMINAL_PROMPT", "LC_ALL", "GIT_CONFIG_NOSYSTEM", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"];

/** Modification times below this count (2010, seconds): a setup gave them. Later ones are of the run. */
const OLD = 1_262_304_000;

// argv: the scripts folder, safe_ops.py, the record file. `{cwd}` in the request is the folder of that side. The patch of a case replaces the line `# patch`.
const WRAPPER = String.raw`import atexit, contextlib, io, json, os, runpy, stat, subprocess, sys, traceback
scripts, script, record = sys.argv[1:4]
sys.path.insert(0, scripts)
here = os.getcwd()
top = os.path.dirname(here)
MODE = 0o222 if os.name == "nt" else 0o7777
KEYS = ${JSON.stringify(ENV_KEYS)}
INDEX = "index" in sys.argv[4:]


def tree(folder, rel=""):
    out = []
    try:
        names = sorted(os.listdir(folder))
    except PermissionError:
        return [[rel, "closed", ""]]
    for name in names:
        p, r = os.path.join(folder, name), rel + name
        try:
            st = os.lstat(p)
        except PermissionError:
            out.append([r, "closed", ""])
            continue
        # CPython reports a directory junction as a directory with a mount-point tag; Node reports a link.
        junction = os.name == "nt" and st.st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT
        kind = "link" if stat.S_ISLNK(st.st_mode) or junction else "dir" if stat.S_ISDIR(st.st_mode) else "file"
        target = os.readlink(p) if kind == "link" else "%o" % (st.st_mode & MODE)
        if os.name == "nt" and kind == "link" and target.startswith("\\\\?\\") and os.path.splitdrive(target[4:])[0].endswith(":"):
            target = target[4:]
        out.append([r, kind, target] + ([str(st.st_mtime_ns)] if st.st_mtime < ${OLD} else []))
        if kind == "dir" and name != ".git":
            out.extend(tree(p, r + "/"))
    return out


def note(entry):
    with open(record, "a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


@contextlib.contextmanager
def hook():  # around a change of a patch: the operation may answer or swallow its error, so it is noted
    try:
        yield
    except Exception as e:
        note({"hookError": f"Python patch hook failed: {type(e).__name__}: {e}"})
        raise


real = subprocess.run


def run(args, **kw):
    env = kw["env"]
    if any("\0" in a for a in args):  # no process starts
        return real(args, **kw)
    note({"argv": args[1:], "cwd": os.path.abspath(kw["cwd"]), "env": {k: env.get(k) for k in KEYS}, "limit": kw["timeout"],
          "emptyStdin": kw["stdin"] == subprocess.DEVNULL, "tree": tree(top)})
    return real(args, **kw)



def index():  # the entries in place of the bytes, which hold inode numbers and times
    linked = os.path.join(here, ".git", "worktrees")
    dirs = [os.path.join(here, ".git")] + [os.path.join(linked, n) for n in (os.listdir(linked) if os.path.isdir(linked) else [])]
    for d in dirs if INDEX else []:
        p = os.path.join(d, "index")
        if os.path.exists(p):
            text = real(["git", "--git-dir=" + d, "ls-files", "--stage"], cwd=here, stdout=subprocess.PIPE).stdout
            with open(p, "wb") as f:
                f.write(text)


subprocess.run = run
sys.stdin = io.TextIOWrapper(io.BytesIO(sys.stdin.buffer.read().replace(b"{cwd}", json.dumps(here)[1:-1].encode())), encoding="utf-8")
sys.argv = [script]
atexit.register(lambda: (note({"end": tree(top)}), index()))  # before the script's own, so it runs after them
# patch
try:
    runpy.run_path(script, run_name="__main__")
except Exception as e:  # only the last line of a traceback has a twin
    sys.stderr.write("".join(traceback.format_exception_only(e)))
    sys.exit(1)
`;

/** `closed`: a folder nobody may list, or an entry nobody may look at. */
type Entry = [rel: string, kind: "link" | "dir" | "file" | "closed", modeOrTarget: string, mtimeNs?: string];
export interface GitCall {
  argv: string[];
  cwd: string;
  env: Record<string, string | null>;
  /** Seconds. */
  limit: number;
  emptyStdin: boolean;
  tree: Entry[];
}

/** Every entry below `folder`, a `.git` folder as one entry. */
export function treeOf(folder: string, rel = ""): Entry[] {
  const raw = (p: string): string | Buffer => (win ? p : encodeSurrogateEscapes(p));
  const seen = <T>(look: () => T): T | null => {
    try {
      return look();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EACCES") return null;
      throw e;
    }
  };
  const names = seen(() => fs.readdirSync(raw(folder), { encoding: "buffer" }));
  if (!names) return [[rel, "closed", ""]];
  return names.map((n) => fsdecode(n as Buffer)).sort(cmpCodePoints).flatMap((name): Entry[] => {
    const p = `${folder}${path.sep}${name}`;
    const st = seen(() => fs.lstatSync(raw(p), { bigint: true }));
    if (!st) return [[rel + name, "closed", ""]];
    const time: [string?] = Number(st.mtimeMs) < OLD * 1000 ? [String(st.mtimeNs)] : [];
    if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(raw(p));
      return [[rel + name, "link", win ? target.replace(/^\\\\\?\\(?=[a-z]:)/i, "") : target, ...time]];
    }
    const bits = (Number(st.mode) & (win ? 0o222 : 0o7777)).toString(8);
    if (!st.isDirectory()) return [[rel + name, "file", bits, ...time]];
    return [[rel + name, "dir", bits, ...time], ...(name === ".git" ? [] : treeOf(p, `${rel}${name}/`))];
  });
}

/** A spawner that notes each call in `calls` before it starts; `top` is the folder whose tree is noted. */
export function spyOn(spawn: Spawner, calls: GitCall[], top: string): Spawner {
  return (command, args, opts) => {
    calls.push({
      argv: [...args], cwd: path.resolve(String(opts?.cwd)), env: Object.fromEntries(ENV_KEYS.map((k) => [k, opts?.env?.[k] ?? null])),
      limit: (opts?.timeoutMs ?? 0) / 1000, emptyStdin: opts?.input === "", tree: treeOf(top),
    });
    return spawn(command, args, opts);
  };
}

/** The real `io` of a run: git is found and started, and the file root is the root of the drive, as `boardIo` sets it. */
export const realIo = (io: PortIo, spawn: Spawner = defaultSpawner): PortIo => ({ ...io, spawn, fs: createFileRoot(path.parse(io.cwd).root, { cwd: io.cwd }) });

/** A plain Git control must see the fixture's repository settings, not an inherited command-scope override. */
export function gitControlEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/.test(key)) delete env[key];
  }
  return env;
}

/** git for the setup of a case: no config but the given one, fixed names and dates, so both sides get equal ids. */
export function git(cwd: string, ...args: string[]): string {
  const id = { NAME: "t", EMAIL: "t@example.invalid", DATE: "2026-01-02T03:04:05+00:00" };
  const fixed = Object.fromEntries(Object.entries(id).flatMap(([k, v]) => [[`GIT_AUTHOR_${k}`, v], [`GIT_COMMITTER_${k}`, v]]));
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(cwd, ".no-such-config"), ...fixed },
  });
}

export function write(root: string, rel: string, text: string): void {
  const p = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

const repoTemplate = gitTemplate(tmpdir, (cwd) => {
  git(cwd, "init", "-q", "-b", "main");
  write(cwd, "tracked.txt", "one\n");
  write(cwd, ".gitignore", "*.log\nnode_modules/\n");
  git(cwd, "add", "tracked.txt", ".gitignore");
  git(cwd, "commit", "-q", "-m", "init");
});

/** The repository `SafeOpsCase` starts from, in `cwd`. Its index holds the template's file stamps until Git refreshes it; cases comparing index bytes refresh it in setup. */
export function initRepo(cwd: string): void {
  repoTemplate.into(cwd);
}

const worktreeTemplate = gitTemplate(tmpdir, (root, variant) => {
  const [ignore, detach] = JSON.parse(variant) as [string | null, boolean];
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  initRepo(repo);
  if (ignore !== null) {
    write(repo, ".gitignore", ignore);
    git(repo, "commit", "-q", "-a", "-m", "ignore");
  }
  git(repo, "worktree", "add", "-q", ...(detach ? ["--detach"] : ["-b", "feat"]), path.join(root, "wt"));
});

/** Copy a repository `<top>/repo` with its linked worktree `<top>/wt`. */
export function initWorktree(top: string, { ignore, detach = false }: { ignore?: string; detach?: boolean } = {}): { repo: string; wt: string } {
  worktreeTemplate.into(top, JSON.stringify([ignore ?? null, detach]));
  return { repo: path.join(top, "repo"), wt: path.join(top, "wt") };
}

/** Runs a change of a patch. An error in it fails the test, whatever the operation makes of it; a fault the case injects on purpose stays outside. */
export type Hook = <T>(change: () => T) => T;

/** What changes the folder, or lets a file call fail, at the same point on both sides. */
export interface Patch {
  /** Runs in the wrapper before the script; `here` is the working folder, `with hook():` is the twin of `Hook`. */
  python: string;
  /** Members in place of those of the file root. */
  port: (root: FileRoot, cwd: string, hook: Hook) => Partial<FileRoot>;
  /** Runs after the port, before anything is compared. */
  portEnd?: (cwd: string) => void;
}

export interface OpCase {
  /** The request; `{cwd}` in it is the folder the process starts in. A string is given as it is. */
  request: Record<string, unknown> | string;
  /** Builds the tree; default `initRepo`. */
  setup?: (cwd: string, roots: RecordRoots) => void;
  env?: Record<string, string>;
  /** Runs the script itself, without the wrapper: no git calls are compared. */
  unwrapped?: boolean;
  patch?: Patch;
  /** Runs on the port's side before a git call is noted and starts; `args` are those of the call, `state` lives as long as the run. The patch does it in Python. */
  atGit?: (args: readonly string[], top: string, state: { n: number }) => void;
  /** Runs on the port's side after a successful git call, before the port sees its result. */
  afterGit?: (args: readonly string[], top: string) => void;
  /** Git may write an index (that of a linked worktree included): its entries are compared, not its bytes. */
  index?: boolean;
  /** The message of the exception is the interpreter's and changes with its version: only the type is compared (exit code and stdout as ever). */
  interpreterText?: boolean;
  main?: PortMain;
}

export interface OpRun {
  answer: Record<string, any>;
  calls: GitCall[];
  end: Entry[];
  exit: number;
  stderr: string;
}

/** The random name of the hooks folder and the folder of the sandbox. */
const masked = <T>(value: T, top: string): T => {
  const forms = [...new Set([top, top.replaceAll("\\", "/")])];
  const text = (s: string): string => forms.reduce((x, f) => x.replaceAll(f, "<top>"), s).replace(/pf-nohooks-[a-z0-9_]{8}/g, "pf-nohooks-<random>");
  return JSON.parse(JSON.stringify(value), (_k, v) => (typeof v === "string" ? text(v) : v)) as T;
};

const INTERPRETER_TEXT: VolatileField = { name: "text", pattern: /(?<=^[A-Za-z]+Error: ).+/gm, reason: "worded differently by Python 3.13 and later versions" };

/** The live case of one request and the records of both sides; `folder` holds the wrapper and is the caller's to remove. */
export function opCase(folder: string, c: OpCase): { live: LiveCase; records: () => { python: GitCall[]; ts: GitCall[]; ends: [Entry[], Entry[]] } } {
  const script = path.join(folder, "wrapper.py");
  const record = path.join(folder, "calls.jsonl");
  fs.writeFileSync(script, WRAPPER.replace("# patch", () => c.patch?.python ?? ""));
  const tops: string[] = [];
  const ts: GitCall[] = [];
  const tsHookErrors: string[] = [];
  let tsEnd: Entry[] = [];
  const setup = c.setup ?? initRepo;
  const main: PortMain = async (argv, io) => {
    const top = path.dirname(io.cwd);
    const stdin = io.stdin.replaceAll("{cwd}", JSON.stringify(io.cwd).slice(1, -1));
    const state = { n: 0 };
    const hook: Hook = (change) => {
      try {
        return change();
      } catch (e) {
        tsHookErrors.push(`TypeScript patch hook failed: ${String(e)}`);
        throw e;
      }
    };
    const spy = spyOn(defaultSpawner, ts, top);
    const real = realIo(io, async (command, args, opts) => {
      try {
        c.atGit?.(args, top, state);
      } catch (e) {
        tsHookErrors.push(`TypeScript git ${args[6]} hook #${state.n} failed: ${String(e)}`);
        throw e;
      }
      const out = await spy(command, args, opts);
      if (c.afterGit && out.code === 0) {
        try {
          c.afterGit(args, top);
        } catch (e) {
          tsHookErrors.push(`TypeScript git ${args[6]} after hook failed: ${String(e)}`);
          throw e;
        }
      }
      return out;
    });
    try {
      return await (c.main ?? safeOps)(argv, { ...real, fs: { ...real.fs, ...c.patch?.port(real.fs, io.cwd, hook) }, stdin });
    } finally {
      c.patch?.portEnd?.(io.cwd);
      tsEnd = treeOf(top);
      const linked = path.join(io.cwd, ".git", "worktrees");
      for (const dir of c.index ? [path.join(io.cwd, ".git"), ...(fs.existsSync(linked) ? fs.readdirSync(linked).map((n) => path.join(linked, n)) : [])] : []) {
        const index = path.join(dir, "index");
        if (fs.existsSync(index)) fs.writeFileSync(index, execFileSync("git", [`--git-dir=${dir}`, "ls-files", "--stage"], { cwd: io.cwd }));
      }
    }
  };
  const live: LiveCase = {
    python: { script: c.unwrapped ? SAFE_OPS_PY : script }, main, argv: c.unwrapped ? [] : [SCRIPTS, SAFE_OPS_PY, record, ...(c.index ? ["index"] : [])],
    stdin: typeof c.request === "string" ? c.request : JSON.stringify(c.request), env: { ...hostPathEnv(), ...c.env }, flagSets: [["-X", "utf8", "-E", "-s"]],
    volatile: [SANDBOX, ...(c.interpreterText ? [INTERPRETER_TEXT] : [])], // SANDBOX: the message of an OSError holds a path as `repr`
    setup: (roots) => {
      tops.push(path.dirname(roots.cwd));
      setup(roots.cwd, roots);
    },
  };
  const records = () => {
    const lines = fs.readFileSync(record, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as GitCall | { end: Entry[] } | { hookError: string });
    const pyHookErrors = lines.flatMap((l) => ("hookError" in l ? [l.hookError] : []));
    const hookErrors = [...masked(pyHookErrors, tops[0]!), ...masked(tsHookErrors, tops[1]!)];
    if (hookErrors.length > 0) throw new Error(hookErrors.join("\n"));
    const end = lines.pop() as { end: Entry[] };
    return { python: masked(lines as GitCall[], tops[0]!), ts: masked(ts, tops[1]!), ends: [masked(end.end, tops[0]!), masked(tsEnd, tops[1]!)] as [Entry[], Entry[]] };
  };
  return { live, records };
}

/** Runs the request on both sides and fails on any difference. Null when no Python is there. */
export async function sameOp(t: TestContext, c: OpCase): Promise<OpRun | null> {
  const py = await needPython(t);
  if (!py) return null;
  const folder = mkTestTmp("pf-safeops-");
  try {
    const { live, records } = opCase(folder, c);
    const [result] = (await runLive(py, live)) as [LiveResult];
    const { python } = result;
    // An operation can turn a thrown hook into a result or swallow it entirely.
    const hooked = c.atGit || c.afterGit || c.patch ? records() : undefined;
    assert.equal(result.comparison.equal, true, `${JSON.stringify(result.comparison.diffs, null, 1)}\npython: ${python.stdout}${python.stderr}\nport: ${result.ts.stdout}${result.ts.stderr}`);
    const run: OpRun = { answer: python.stdout ? JSON.parse(python.stdout) : {}, calls: [], end: [], exit: python.exit, stderr: python.stderr };
    if (c.unwrapped) return run;
    const { python: a, ts: b, ends } = hooked ?? records();
    assert.deepEqual(b, a, "the git calls");
    assert.deepEqual(ends[1], ends[0], "the tree at the end");
    return { ...run, calls: a, end: ends[0] };
  } finally {
    rmTestTmp(folder);
  }
}

// ------------------------------------------------------------------ the twins of the worktree and archive cases

/** No global git config, as in the Python cases: that of a CI machine can switch git's own checks off (`safe.directory = *`). */
export const noConfig = (tmp: string): Record<string, string> => ({ GIT_CONFIG_GLOBAL: path.join(tmp, ".no-such-config"), GIT_CONFIG_NOSYSTEM: "1" });

export interface WorktreeRig {
  tmp: string;
  repo: string;
  /** The linked worktree `<tmp>/wt` of `repo`, on the branch `feat`. */
  wt: string;
  /** The `io` of a real run; a case may put other file members in it. */
  io: PortIo;
  cfg: OpsConfig;
  put: (rel: string, text?: string) => void;
  /** Adds `rels` (with force) and commits them in the worktree. */
  commit: (...rels: string[]) => void;
  branches: () => string[];
  /** `check_worktree`, from the worktree itself unless `cwd` and `raw` say otherwise. */
  check: (opts?: CheckOptions, cwd?: string, raw?: string) => Promise<WorktreeCheck>;
  /** `check` has to refuse with `name`; the worktree and the branches stay as they are. */
  refused: (name: string, opts?: CheckOptions, cwd?: string, raw?: string) => Promise<Precondition>;
  remove: (chk: WorktreeCheck) => Promise<Map<string, unknown>>;
  /** The answer of `worktree_remove`, asked from `repo`; `more` goes to the top level of the request. */
  op: (more?: object) => Promise<Record<string, any>>;
  /** The same, which has to refuse with `name`; the worktree and the branches stay as they are. Returns the message. */
  opRefused: (name: string, more?: object) => Promise<string>;
  /** The operation has to succeed: the worktree is gone. */
  opRemoved: (more?: object) => Promise<Record<string, any>>;
}

export async function precondition(p: Promise<unknown>, name: string): Promise<Precondition> {
  const e: unknown = await p.then(() => assert.fail(`not refused, expected ${name}`), (x: unknown) => x);
  assert.ok(e instanceof Precondition, String(e));
  assert.equal(e.name, name, e.detail);
  return e;
}

/** `ignore` replaces the `.gitignore` of `initRepo`; `detach`: a worktree without a branch. */
export function worktreeRig(t: TestContext, options?: { ignore?: string; detach?: boolean }): WorktreeRig {
  const tmp = fs.realpathSync.native(mkTestTmp("pf-safeops-wt-"));
  t.after(() => rmTestTmp(tmp));
  const { repo, wt } = initWorktree(tmp, options);
  const agent = path.join(tmp, "agent");
  fs.mkdirSync(agent);
  const branches = (): string[] => git(repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);
  const kept = async <T>(run: () => Promise<T>): Promise<T> => {
    const state = (): unknown => [treeOf(wt), git(repo, "for-each-ref")];
    const before = state();
    const out = await run();
    assert.deepEqual(state(), before, "a refusal changes nothing");
    return out;
  };
  const r: WorktreeRig = {
    tmp, repo, wt, branches, cfg: opsConfig(undefined),
    io: boardIo({ cwd: tmp, env: { ...process.env, ...noConfig(tmp), PI_CODING_AGENT_DIR: agent } }),
    put: (rel, text = "x\n") => write(wt, rel, text),
    commit: (...rels) => {
      git(wt, "add", "-f", "--", ...rels);
      git(wt, "commit", "-q", "-m", "work");
    },
    check: (opts = {}, cwd = wt, raw = wt) => withGitContext(r.io, {}, (ctx) => checkWorktree(ctx, cwd, raw, r.cfg, opts)),
    refused: (name, ...args) => kept(() => precondition(r.check(...args), name)),
    remove: (chk) => withGitContext(r.io, {}, (ctx) => removeWorktree(ctx, chk)),
    op: async (more = {}) => {
      const out = await safeOps([], { ...r.io, stdin: JSON.stringify({ op: "worktree_remove", cwd: repo, args: { path: wt }, config: {}, ...more }) });
      assert.ok("stdout" in out);
      return JSON.parse(out.stdout) as Record<string, any>;
    },
    opRefused: (name, more) => kept(async () => {
      const res = await r.op(more);
      assert.deepEqual([res.ok, res.precondition], [false, name], JSON.stringify(res));
      assert.ok(res.message.startsWith(`precondition failed: ${name}`));
      return res.message as string;
    }),
    opRemoved: async (more) => {
      const res = await r.op(more);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(fs.existsSync(wt), false);
      return res;
    },
  };
  return r;
}

export const withFs = (io: PortIo, over: Partial<FileRoot>): PortIo => ({ ...io, fs: { ...io.fs, ...over } });
/** `dir` lists one file more than the walk allows, in place of the lowered IGNORED_WALK_CAP of the Python cases. */
export const crowded = (io: PortIo, dir: string): PortIo => withFs(io, {
  scanNames: (p) => (path.resolve(p) !== dir ? io.fs.scanNames!(p) : Array.from({ length: IGNORED_WALK_CAP + 1 }, (_, n) => ({ name: `f${n}.pyc`, dir: false, file: true }))),
});
/** `dir` cannot be listed. */
export const unreadable = (io: PortIo, dir: string): PortIo => {
  const deny = (p: string): void => {
    if (path.resolve(p) === dir) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", path: p });
  };
  return withFs(io, { scandir: (p) => (deny(p), io.fs.scandir!(p)), scanNames: (p) => (deny(p), io.fs.scanNames!(p)) });
};
