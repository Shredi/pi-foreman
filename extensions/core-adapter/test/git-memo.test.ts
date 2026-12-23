// The git memory of the test preload (_git-memo.mjs): a repeated read-only question on an unchanged repository is answered from memory, any other
// call starts git. Every answer is compared with a real git run that the memory lets through (`truth`: a call with `input` is never remembered).
import "./_hermetic-env.mjs";
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync, type ExecFileOptions } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { gitMemoOff } from "./_git-memo.mjs";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

const base = fs.realpathSync.native(mkTestTmp("pf-git-memo-"));
const slots = globalThis as unknown as Record<symbol, unknown>;
const HIT = Symbol.for("pi-foreman.git-memo-hit");
const OFF = Symbol.for("pi-foreman.git-memo-off");
let hits = 0;
slots[HIT] = () => {
  hits++;
};
after(() => {
  delete slots[HIT];
  rmTestTmp(base);
});
afterEach(() => {
  delete slots[OFF];
});

// A folder of the runner's own setup must not decide these tests: no relative or empty PATH entry, an own home without a git config.
process.env.PATH = (process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d)).map((d) => path.resolve(d)).join(path.delimiter);
// Clear inherited HOME spellings before setting HOME, so later env spreads cannot introduce a duplicate on Windows.
for (const k of Object.keys(process.env)) if (/^(GIT_(?!CONFIG_(COUNT|KEY_|VALUE_))|HOME$|XDG_CONFIG_HOME$)/i.test(k)) delete process.env[k];
const home = path.join(base, "home");
fs.mkdirSync(home);
process.env.HOME = home;

type Env = NodeJS.ProcessEnv;
function withEnv(changes: Env): Env {
  const name = (k: string) => process.platform === "win32" ? k.toUpperCase() : k;
  const keys = new Set(Object.keys(changes).map(name));
  return Object.fromEntries([...Object.entries(process.env).filter(([k]) => !keys.has(name(k))), ...Object.entries(changes).filter(([, v]) => v !== undefined)]);
}
interface Answer { status: number | null; stdout: string; stderr: string }
let made = 0;

const plain = (r: { status: number | null; stdout: Buffer; stderr: Buffer }): Answer => ({ status: r.status, stdout: String(r.stdout), stderr: String(r.stderr) });
/** Real git, past the memory. */
const truth = (cwd: string, args: string[], env?: Env): Answer => plain(spawnSync("git", args, { cwd, env, input: "" }));
/** A git call that must work (setup and changes; writes are never remembered). */
function git(cwd: string, ...args: string[]): string {
  const r = truth(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
/** Asks through the memory, compares with real git, and checks whether the answer came from memory. */
function ask(from: "memory" | "git", cwd: string, args: string[], env?: Env): Answer {
  const before = hits;
  const got = plain(spawnSync("git", args, { cwd, env }));
  const label = `git ${args.join(" ")} in ${cwd}`;
  assert.equal(hits > before ? "memory" : "git", from, label);
  const n = hits;
  assert.deepEqual(got, truth(cwd, args, env), label);
  assert.equal(hits, n, "the comparison itself must start git");
  return got;
}
/** Two asks that must both start git. */
function never(cwd: string, args: string[], env?: Env): void {
  ask("git", cwd, args, env);
  ask("git", cwd, args, env);
}
function folder(name = "plain"): string {
  const d = path.join(base, `${name}-${++made}`);
  fs.mkdirSync(d);
  return d;
}
/** A repository on `main` with one commit. */
function repo(): string {
  const d = folder("repo");
  git(d, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(d, "a.txt"), "a\n");
  git(d, "add", "a.txt");
  git(d, "commit", "-q", "-m", "one");
  return d;
}
const commit = (d: string, m = "next"): string => git(d, "commit", "-q", "--allow-empty", "-m", m);
/** A question no other test asks, for a folder outside a repository: those answers are shared by all folders. */
const fresh = (): string[] => ["rev-parse", "--verify", `never-there-${++made}`];

test("F1: a revision range reaches git before and after update-ref", () => {
  const d = repo(), old = git(d, "rev-parse", "HEAD");
  commit(d);
  const q = ["rev-parse", "HEAD..demo"];
  assert.equal(ask("git", d, q).status, 128);
  git(d, "update-ref", "demo", old);
  assert.equal(truth(d, q).status, 0);
  assert.equal(ask("git", d, q).status, 0);
});

for (const variable of ["HOME", "PATH", "core.worktree"] as const) test(`path: ${variable} through a link is left to git (F2 for HOME and PATH)`, (t) => {
  const d = repo(), top = folder(), link = path.join(top, "link"), actual = path.join(top, "actual"), sub = path.join(actual, "sub");
  const win = process.platform === "win32", type = win ? "junction" : "dir";
  fs.mkdirSync(sub, { recursive: true });
  try { fs.symlinkSync(sub, link, type); } catch (e) {
    if (!win || !["EPERM", "EACCES", "ENOTSUP"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    return t.skip("cannot create a directory link on this Windows host");
  }
  const through = `${link}${path.sep}..`;
  if (variable === "core.worktree") {
    const q = ["rev-parse", "--show-toplevel"];
    git(d, "config", variable, link);
    const before = ask("git", d, q);
    fs.rmSync(link);
    fs.symlinkSync(actual, link, type);
    const after = ask("git", d, q);
    if (!win) assert.notDeepEqual(after, before);
  } else if (variable === "HOME") {
    const env = withEnv({ HOME: through });
    const q = ["config", "--get", "pf.linked"], write = (dir: string, value: string) => fs.writeFileSync(path.join(dir, ".gitconfig"), `[pf]\nlinked = ${value}\n`);
    for (const dir of [top, actual]) write(dir, "A");
    assert.equal(ask("git", d, q, env).stdout, "A\n");
    write(actual, "B");
    if (!win) assert.equal(truth(d, q, env).stdout, "B\n");
    ask("git", d, q, env);
  } else {
    const env = withEnv({ PATH: `${through}${path.delimiter}${process.env.PATH}` });
    if (win) {
      // Win32 can collapse the parent component before opening the executable.
      for (const dir of [top, actual]) fs.copyFileSync(process.execPath, path.join(dir, "git.exe"));
      fs.writeFileSync(path.join(d, "rev-parse"), 'console.log("stub")');
    } else fs.writeFileSync(path.join(actual, "git"), "#!/bin/sh\necho stub\n", { mode: 0o755 });
    const q = ["rev-parse", "--show-toplevel"];
    assert.equal(truth(d, q, env).stdout.trim(), "stub");
    never(d, q, env);
  }
});

test("positive list: refused shapes each start real git twice", () => {
  const d = repo(), outside = folder(), countDir = folder(), script = path.join(outside, "shapes.mjs");
  fs.mkdirSync(path.join(d, "sub"));
  const preload = new URL("./_hermetic-env.mjs", import.meta.url).href;
  fs.writeFileSync(script, `
    import assert from "node:assert/strict";
    import { spawnSync } from "node:child_process";
    import path from "node:path";
    import { pathToFileURL } from "node:url";
    const withEnv = ${withEnv.toString()};
    const [cwd, outside] = process.argv.slice(2), opts = { cwd };
    const normal = ["rev-parse", "--verify", "HEAD"];
    const up = cwd + path.sep + "sub" + path.sep + "..";
    const cases = [
      ...["a..b", "a...b", "^a", "a^", "a~1", "a@{1}", "a@{u}", ":path", "a:path", ":/text", "a^{commit}", "a^{tree}", "deadbe", "a-0-gdeadbe", "a//b", "a/.b", "a/b.lock"].map((name) => [["rev-parse", "--verify", name], opts]),
      ...[["merge-base", "--fork-point", "a", "b"], ["rev-parse", "--since=yesterday"], ["rev-parse", "--unknown-test-flag", "HEAD"], ["foreman-no-such-topic"],
        ["-C", cwd, "-C", cwd, ...normal], ["-C", ".", ...normal], ["-c", "core.abbrev=7", ...normal]].map((args) => [args, opts]),
      ...[["remote", "-v"], ["status", "--short"], ["worktree", "list", "--verbose"]].map((args) => [args, { cwd: outside }]),
      ...[Buffer.from(cwd), pathToFileURL(cwd), path.basename(cwd), up, cwd + path.sep + ".", cwd + path.sep + path.sep + "sub"].map((cwd) => [normal, { cwd }]),
      ...[{ HOME: up }, { HOME: "relative" }, { XDG_CONFIG_HOME: up }, { USERPROFILE: "relative" }, { HOMEDRIVE: "relative", HOMEPATH: "home" },
        { GIT_CONFIG_GLOBAL: "relative" }, { GIT_NO_REPLACE_OBJECTS: "1" }, ...[up, "."].map((dir) => ({ PATH: dir + path.delimiter + process.env.PATH }))]
        .map((changes) => [normal, { cwd, env: withEnv(changes) }]),
      ...[{ timeout: 1 }, { encoding: "latin1" }, { shell: true }].map((options) => [normal, { cwd, ...options }]),
      [["config", "--get", "pf.unset"], { cwd, stdio: "inherit" }], [normal, { get cwd() { return cwd; } }],
    ];
    let hits = 0;
    globalThis[Symbol.for("pi-foreman.git-memo-hit")] = () => hits++;
    for (const [args, options] of cases) {
      const first = spawnSync("git", args, options), second = spawnSync("git", args, options);
      assert.equal(hits, 0, args.join(" "));
      assert.ok(first.pid > 0 && second.pid > 0 && first.pid !== second.pid, args.join(" "));
    }
    spawnSync("git", normal, opts);
    spawnSync("git", normal, opts);
    assert.equal(hits, 1, "the fixture itself must allow a hit");
    console.log(cases.length * 2 + 1);
  `);
  const env = withEnv({ FOREMAN_SPAWN_COUNT_DIR: countDir, FOREMAN_SPAWN_GUARD_EXEMPT: undefined, NODE_OPTIONS: undefined, NODE_TEST_CONTEXT: undefined });
  // The child preload adds its own git config pairs; do not make a second copy of the parent's pairs.
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k];
  env.GIT_CONFIG_NOSYSTEM = "1";
  const run = spawnSync(process.execPath, ["--import", preload, script, d, outside], { cwd: base, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const counted = JSON.parse(fs.readFileSync(path.join(countDir, `${run.pid}.json`), "utf8"));
  assert.equal(counted.git, Number(run.stdout));
});

test("positive list: known outside refusals hit and an init invalidates them", () => {
  const out = folder(), env = withEnv({ GIT_CONFIG_NOSYSTEM: "1" });
  const cases = [
    ["rev-parse", "--show-toplevel"], ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"],
    ["worktree", "list", "--porcelain"], ["ls-files", "--error-unmatch", "--", ".workflow/permissions.json"],
    ["check-ignore", "-q", "--", ".workflow/permissions.json"],
  ];
  for (const args of cases) for (const source of ["git", "memory"] as const) assert.equal(ask(source, out, args, env).status, 128);
  git(out, "init", "-q");
  for (const args of cases) assert.notEqual(ask("git", out, args, env).status, 128);
});

test("positive list: layout, ref, remote and config shapes hit and re-read after changes", () => {
  const d = repo(), start = folder();
  git(d, "branch", "demo");
  git(d, "remote", "add", "origin", "https://example.invalid/a.git");
  git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(d, "config", "pf.list", "A");
  const cases: [string[], boolean][] = [
    [["rev-parse", "--show-toplevel"], false], [["rev-parse", "--git-common-dir"], false], [["rev-parse", "--show-superproject-working-tree"], false],
    [["rev-parse", "HEAD"], true], [["rev-parse", "-q", "--verify", "refs/heads/demo"], true], [["rev-parse", "--verify", "demo"], true],
    [["--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"], true], [["rev-parse", "--symbolic-full-name", "HEAD"], true],
    [["symbolic-ref", "--short", "-q", "HEAD"], true], [["-c", "core.quotepath=off", "symbolic-ref", "--quiet", "--short", "HEAD"], true],
    [["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], true],
    [["remote"], true], [["remote", "get-url", "origin"], true], [["config", "--get", "pf.list"], true],
    [["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "rev-parse", "HEAD"], true],
  ];
  const qs = cases.map(([args]) => ["-C", d, ...args]);
  const before = qs.map((args) => { ask("git", start, args); return ask("memory", start, args); });
  commit(d);
  git(d, "update-ref", "refs/heads/demo", "HEAD");
  git(d, "switch", "-q", "-c", "next");
  git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/next");
  git(d, "config", "pf.list", "B");
  git(d, "remote", "set-url", "origin", "https://example.invalid/b.git");
  git(d, "remote", "add", "another", "https://example.invalid/c.git");
  for (const [i, args] of qs.entries()) {
    const now = ask("git", start, args);
    if (cases[i][1]) assert.notDeepEqual(now, before[i], args.join(" "));
    else assert.deepEqual(now, before[i], args.join(" "));
    ask("memory", start, args);
  }
});

test("positive list: a changing system config override always reaches real git", () => {
  const d = repo(), system = path.join(folder(), "gitconfig"), q = ["config", "--get", "pf.system"];
  const env = withEnv({ GIT_CONFIG_SYSTEM: system, GIT_CONFIG_NOSYSTEM: undefined });
  fs.writeFileSync(system, "[pf]\nsystem = A\n");
  assert.equal(ask("git", d, q, env).stdout, "A\n");
  assert.equal(ask("git", d, q, env).stdout, "A\n");
  fs.writeFileSync(system, "[pf]\nsystem = B\n");
  assert.equal(ask("git", d, q, env).stdout, "B\n");
  const disabled = { ...env, GIT_CONFIG_NOSYSTEM: "1" };
  assert.equal(ask("git", d, q, disabled).status, 1);
});

test("1: a repeated layout or ref question in a repository starts git once", () => {
  const d = repo();
  for (const q of [
    ["rev-parse", "--show-toplevel"], ["rev-parse", "--git-common-dir"], ["rev-parse", "--show-superproject-working-tree"], ["rev-parse", "HEAD"],
    ["rev-parse", "--abbrev-ref", "HEAD"], ["symbolic-ref", "--short", "-q", "HEAD"], ["remote"], ["config", "--get", "core.bare"],
    ["-c", "core.quotepath=off", "--no-optional-locks", "rev-parse", "--verify", "main"],
  ]) { ask("git", d, q); ask("memory", d, q); }
  for (const q of [
    ["rev-parse", "--git-dir"], ["rev-parse", "--absolute-git-dir"], ["rev-parse", "--is-inside-work-tree"], ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"],
    ["merge-base", "HEAD", "main"], ["config", "--local", "-z", "--get-regexp", "^core\\."],
  ]) never(d, q);
});

test("1: outside a repository a repeated question starts git once, also from another folder", () => {
  const a = folder(), b = folder();
  never(a, ["merge-base", "a", "b"]); // fatal, not an ordinary exit 1
  assert.equal(ask("git", b, ["merge-base", "a", "b"]).status, 128);
  for (const q of [fresh(), ["remote"]]) { ask("git", a, q); ask("memory", a, q); ask("memory", b, q); }
  for (const q of [["status", "--porcelain"], ["ls-files"], ["worktree", "list"], ["symbolic-ref", "HEAD"], ["check-ignore", "x"]]) { never(a, q); ask("git", b, q); }
});

test("1: a Node error names the folder of its own call, not the one of the remembered call", () => {
  const a = folder(), b = folder(), q = fresh();
  const failure = (dir: string, input?: string): string => {
    try {
      execFileSync("git", ["-C", dir, ...q], { stdio: "pipe", ...(input === undefined ? {} : { input }) });
    } catch (e) {
      return (e as Error).message;
    }
    return "no error";
  };
  failure(a);
  const before = hits;
  const got = failure(b);
  assert.equal(hits, before + 1);
  assert.equal(got, failure(b, ""));
  assert.ok(got.includes(b), got);
});

test("2: after each change of a repository the next ask starts git and gives the new answer", () => {
  const d = repo();
  git(d, "remote", "add", "origin", "https://example.invalid/a.git");
  const linked = path.join(base, `linked-${++made}`);
  git(d, "worktree", "add", "-q", "-b", "side", linked);
  const step = (label: string, cwd: string, q: string[], change: () => unknown, sameAnswer = false, reuse: "memory" | "git" = "memory"): void => {
    ask("git", cwd, q);
    const old = ask(reuse, cwd, q);
    change();
    const now = ask("git", cwd, q);
    if (sameAnswer) assert.deepEqual(now, old, label);
    else assert.notDeepEqual(now, old, label);
    ask(reuse, cwd, q);
  };
  step("commit", d, ["rev-parse", "HEAD"], () => commit(d));
  step("branch switch", d, ["symbolic-ref", "--short", "HEAD"], () => git(d, "switch", "-q", "-c", "other"), false, "git");
  step("new tag", d, ["rev-parse", "--verify", "--quiet", "v1"], () => git(d, "tag", "v1"), false, "git");
  step("pack-refs", d, ["rev-parse", "--verify", "v1"], () => git(d, "pack-refs", "--all"), true);
  step("remote set-url", d, ["remote", "get-url", "origin"], () => git(d, "remote", "set-url", "origin", "https://example.invalid/b.git"));
  step("config", d, ["config", "--get", "pf.key"], () => git(d, "config", "pf.key", "v"));
  step("commit in a linked worktree", linked, ["rev-parse", "HEAD"], () => commit(linked));
  step("linked worktree seen from the main one", d, ["rev-parse", "side"], () => commit(linked));
  step("detach in a linked worktree", linked, ["rev-parse", "--abbrev-ref", "HEAD"], () => git(linked, "switch", "-q", "--detach"));
  step("global config file", d, ["config", "--get", "pf.global"], () => fs.writeFileSync(path.join(home, ".gitconfig"), "[pf]\n\tglobal = 1\n"));
  step("xdg config file", d, ["config", "--get", "pf.xdg"], () => {
    fs.mkdirSync(path.join(home, ".config", "git"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "git", "config"), "[pf]\n\txdg = 1\n");
  });
  step("detach", d, ["symbolic-ref", "-q", "--short", "HEAD"], () => git(d, "switch", "-q", "--detach"), false, "git");

  git(d, "switch", "-q", "-c", "left", "main");
  fs.writeFileSync(path.join(d, "a.txt"), "left\n");
  git(d, "commit", "-qam", "left");
  git(d, "switch", "-q", "-c", "right", "main");
  fs.writeFileSync(path.join(d, "a.txt"), "right\n");
  git(d, "commit", "-qam", "right");
  step("merge with a conflict", d, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], () => assert.equal(truth(d, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "merge", "left"]).status, 1));
  git(d, "merge", "--abort");
  step("cherry-pick with a conflict", d, ["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"], () => assert.equal(truth(d, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "cherry-pick", "left"]).status, 1));
});

test("3: git init in a folder that was no repository gives the repository answer next", () => {
  const d = folder();
  const q = ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], layout = ["rev-parse", "--show-toplevel"];
  never(d, q);
  ask("git", d, layout);
  ask("memory", d, layout);
  git(d, "init", "-q");
  assert.equal(ask("git", d, q).status, 0);
  ask("git", d, q);
  assert.equal(ask("git", d, layout).status, 0);
  ask("memory", d, layout);
});

test("4: status, ls-files and diff in a repository always start git", () => {
  const d = repo();
  for (const q of [["status", "--porcelain"], ["ls-files"], ["diff"], ["log", "-1", "--format=%s"], ["worktree", "list"]]) never(d, q);
  fs.writeFileSync(path.join(d, "a.txt"), "changed\n");
  assert.match(ask("git", d, ["status", "--porcelain"]).stdout, /a\.txt/);
});

type Call = "spawnSync" | "execFileSync" | "execFile";
type Shape = Record<string, unknown>;
const anyPid = (o: object): Shape => ({ ...o, ...("pid" in o ? { pid: typeof o.pid } : {}) });
const errorShape = (e: Error): Shape => ({ name: e.name, message: e.message, isError: e instanceof Error, own: anyPid(e) });
/** Everything a caller can see of one call; `bypass` adds the option that keeps the call out of the memory. */
async function shapeOf(call: Call, cwd: string, args: string[], options: Record<string, unknown>, bypass: boolean): Promise<Shape> {
  if (call === "spawnSync") return anyPid(spawnSync("git", args, { cwd, ...options, ...(bypass ? { input: "" } : {}) }));
  if (call === "execFile") {
    const opts = { cwd, ...options, ...(bypass ? { signal: new AbortController().signal } : {}) } as ExecFileOptions;
    return new Promise((resolve) => execFile("git", args, opts, (error, stdout, stderr) => resolve({ error: error && errorShape(error), stdout, stderr })));
  }
  // without a `stdio` option Node also prints the child's stderr
  const printed: string[] = [];
  const write = Object.getOwnPropertyDescriptor(process.stderr, "write");
  process.stderr.write = ((chunk: unknown) => (printed.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    return { value: execFileSync("git", args, { cwd, ...options, ...(bypass ? { input: "" } : {}) }), printed: printed.join("") };
  } catch (e) {
    return { error: errorShape(e as Error), printed: printed.join("") };
  } finally {
    if (write) Object.defineProperty(process.stderr, "write", write);
    else delete (process.stderr as { write?: unknown }).write;
  }
}

test("5: a remembered answer has the shape of the original for all three functions", async () => {
  const d = repo(), out = folder();
  const cases: [string, string, string[]][] = [
    ["success", d, ["rev-parse", "HEAD"]],
    ["exit 1", d, ["config", "--get", "pf.none"]],
    ["exit 128", d, ["rev-parse", "--verify", "no-such-name"]],
    ["exit 128 outside", out, fresh()],
  ];
  const optionSets: Record<string, unknown>[] = [
    {}, { encoding: "utf8" }, { encoding: "buffer" }, { encoding: "utf8", stdio: "pipe" }, { stdio: ["ignore", "pipe", "ignore"] }, { encoding: "utf8", stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
  ];
  for (const call of ["spawnSync", "execFileSync", "execFile"] as const) {
    for (const [name, cwd, args] of cases) {
      for (const options of optionSets) {
        const label = `${call}, ${name}, ${JSON.stringify(options)}`;
        const original = await shapeOf(call, cwd, args, options, true);
        const before = hits;
        const first = () => shapeOf(call, cwd, args, options, false);
        assert.deepEqual(await (call === "execFile" ? primeAsync(first) : first()), original, `first ask: ${label}`);
        assert.equal(hits, before, `first ask starts git: ${label}`);
        assert.deepEqual(await shapeOf(call, cwd, args, options, false), original, `memory: ${label}`);
        assert.equal(hits, before + 1, `second ask from memory: ${label}`);
      }
    }
  }
});

test("5: a caller that changes a returned buffer or error does not change the remembered one", () => {
  const d = repo();
  const head = truth(d, ["rev-parse", "HEAD"]).stdout;
  const before = hits;
  for (let i = 0; i < 3; i++) {
    const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: d });
    assert.equal(String(r.stdout), head);
    assert.equal(r.output[1], r.stdout, "one buffer under both names, as in the original");
    r.stdout.fill(0);
    r.output.length = 0;
    const b = execFileSync("git", ["rev-parse", "HEAD"], { cwd: d });
    assert.equal(String(b), head);
    b.fill(0);
    try {
      execFileSync("git", ["rev-parse", "--verify", "nope"], { cwd: d, stdio: "pipe" });
      assert.fail("no error");
    } catch (e) {
      const err = e as Error & { status: number; stderr: Buffer };
      assert.equal(err.status, 128);
      assert.match(String(err.stderr), /single revision/);
      err.status = 0;
      err.stderr.fill(0);
    }
  }
  assert.equal(hits, before + 6);
});

test("5: util.promisify(execFile) still gives { stdout, stderr }", async () => {
  const { promisify } = await import("node:util");
  const d = repo();
  const r = await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd: d });
  assert.deepEqual(r, { stdout: truth(d, ["rev-parse", "HEAD"]).stdout, stderr: "" });
});

test("5: a file URL as cwd gives the same answer but reaches real git", () => {
  const d = repo();
  ask("git", d, ["rev-parse", "HEAD"]);
  const before = hits;
  assert.equal(String(spawnSync("git", ["rev-parse", "HEAD"], { cwd: pathToFileURL(d) }).stdout), truth(d, ["rev-parse", "HEAD"]).stdout);
  assert.equal(hits, before);
});

test("6: a stub git on PATH sees every call", { skip: posixOnly }, () => {
  const d = repo(), bin = folder("bin");
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho x >> "${bin}/calls"\necho stub\n`, { mode: 0o755 });
  ask("git", d, ["rev-parse", "HEAD"]);
  ask("memory", d, ["rev-parse", "HEAD"]);
  const env = withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  const before = hits;
  for (let i = 0; i < 3; i++) assert.equal(String(spawnSync("git", ["rev-parse", "HEAD"], { cwd: d, env }).stdout), "stub\n");
  assert.equal(hits, before);
  assert.equal(fs.readFileSync(path.join(bin, "calls"), "utf8"), "x\nx\nx\n");
});

test("6: variables that move the repository, the index or the config pass through", () => {
  const d = repo(), other = repo();
  commit(other, "elsewhere");
  const q = ["rev-parse", "HEAD"];
  ask("git", d, q);
  ask("memory", d, q);
  const file = path.join(folder(), "cfg");
  fs.writeFileSync(file, "[pf]\n\tkey = 1\n");
  const settings: Env[] = [
    { GIT_DIR: path.join(other, ".git") }, { GIT_INDEX_FILE: path.join(d, "idx") }, { GIT_CONFIG_SYSTEM: file }, { GIT_WORK_TREE: d }, { GIT_CEILING_DIRECTORIES: base },
    { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "Include.path", GIT_CONFIG_VALUE_0: file },
    { PATH: `bin${path.delimiter}${process.env.PATH}` }, { PATH: `${process.env.PATH}${path.delimiter}` },
  ];
  for (const s of settings) never(d, q, withEnv(s));
});

test("6: an include in a config, on the command line or in the global file passes through, in any case", () => {
  const d = repo();
  const extra = path.join(folder(), "extra");
  fs.writeFileSync(extra, "[pf]\n\tinc = 1\n");
  const q = ["config", "--get", "pf.inc"];
  never(d, ["-c", `include.path=${extra}`, ...q]);
  never(d, ["-c", `InClude.path=${extra}`, ...q]);
  const config = path.join(d, ".git", "config");
  const text = fs.readFileSync(config, "utf8");
  for (const section of ["[include]", "[INCLUDE]", '[includeIf "gitdir:**"]']) {
    fs.writeFileSync(config, `${text}${section}\n\tpath = ${JSON.stringify(extra)}\n`);
    never(d, q);
    fs.writeFileSync(extra, `[pf]\n\tinc = ${++made}\n`);
    assert.equal(ask("git", d, q).stdout, `${made}\n`);
  }
  fs.writeFileSync(config, text);
  const own = path.join(folder(), "global");
  fs.writeFileSync(own, `[include]\n\tpath = ${JSON.stringify(extra)}\n`);
  never(d, q, { ...process.env, GIT_CONFIG_GLOBAL: own });
});

test("6: calls with signal, input, an inherited stream or an unusual option pass through", async () => {
  const d = repo();
  const q = ["rev-parse", "HEAD"];
  ask("git", d, q);
  const before = hits;
  for (let i = 0; i < 2; i++) {
    spawnSync("git", q, { cwd: d, input: "" });
    spawnSync("git", q, { cwd: d, argv0: "git" });
    spawnSync("git", q, { cwd: d, stdio: ["pipe", "pipe", "inherit"] });
    await new Promise((r) => execFile("git", q, { cwd: d, signal: new AbortController().signal }, r));
  }
  assert.equal(hits, before);
});

test("6: questions about files, the index, a tree or the reflog pass through", () => {
  const d = repo();
  commit(d);
  const file = path.join(folder(), "cfg");
  fs.writeFileSync(file, "[pf]\n\tkey = 1\n");
  for (const q of [
    ["config", "--file", file, "--get", "pf.key"], ["config", "-f", file, "--get", "pf.key"], ["config", "--global", "--get", "pf.key"], ["config", "--list"],
    ["config", "--type=expiry-date", "--get", "pf.key"], ["rev-parse", ":a.txt"], ["rev-parse", "HEAD:a.txt"], ["rev-parse", "HEAD@{1}"], ["rev-parse", "--short", "HEAD"],
    ["rev-parse", "main-worktree/HEAD"], ["rev-parse", "--git-path", "index"], ["--git-dir", path.join(d, ".git"), "rev-parse", "HEAD"], ["remote", "-v"],
  ]) never(d, q);
});

test("6: a name that is a file in the folder passes through, since rev-parse without --verify then prints the file name", () => {
  const d = repo();
  const q = ["rev-parse", "later.txt"];
  ask("git", d, q);
  assert.equal(ask("memory", d, q).status, 128);
  fs.writeFileSync(path.join(d, "later.txt"), "");
  assert.equal(ask("git", d, q).status, 0);
  fs.rmSync(path.join(d, "later.txt"));
  assert.equal(ask("memory", d, q).status, 128);
});

test("6: the superproject question passes through below another repository", () => {
  const outer = repo();
  const inner = path.join(outer, "inner");
  fs.mkdirSync(inner);
  git(inner, "init", "-q");
  never(inner, ["rev-parse", "--show-superproject-working-tree"]);
});

test("6a: a .git folder without objects that is completed later gives the repository answer", () => {
  const d = repo();
  const objects = path.join(d, ".git", "objects"), away = path.join(d, ".git", "away");
  fs.renameSync(objects, away);
  const q = ["rev-parse", "--show-toplevel"];
  assert.equal(ask("git", d, q).status, 128);
  fs.renameSync(away, objects);
  assert.equal(ask("git", d, q).status, 0);
});

test("6a: a half-built .git below a repository gives the outer repository's answer after each change there", () => {
  const outer = repo();
  const inner = path.join(outer, "inner");
  fs.mkdirSync(path.join(inner, ".git"), { recursive: true });
  const first = ask("git", inner, ["rev-parse", "HEAD"]);
  commit(outer);
  assert.notEqual(ask("git", inner, ["rev-parse", "HEAD"]).stdout, first.stdout);
});

test("6b: -C to a missing folder gives git's own error; two -C in a row decide the repository", () => {
  const top = folder();
  const d = path.join(top, "in");
  fs.mkdirSync(d);
  git(d, "init", "-q", "-b", "main");
  const gone = path.join(top, "gone");
  assert.ok(ask("git", top, ["-C", gone, "rev-parse", "--show-toplevel"]).stderr.includes("gone"));
  never(top, ["-C", gone, "rev-parse", "--show-toplevel"]);
  const q = ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-dir"];
  assert.equal(ask("git", top, q).status, 128);
  assert.equal(ask("git", base, ["-C", top, "-C", "in", ...q]).status, 0);
  assert.equal(ask("git", base, ["-C", top, "-C", "in", ...q]).status, 0);
  assert.equal(ask("git", d, ["-C", top, ...q]).status, 128);
});

test("6b: a folder with .. passes through (the system follows a link before it goes up)", { skip: posixOnly }, () => {
  const top = folder(), d = repo();
  fs.mkdirSync(path.join(d, "sub"));
  fs.symlinkSync(path.join(d, "sub"), path.join(top, "link"));
  const q = ["rev-parse", "--show-toplevel"];
  assert.equal(ask("git", base, ["-C", `${top}/link/..`, ...q]).stdout, `${d}\n`);
  never(base, ["-C", `${top}/link`, "-C", "..", ...q]);
});

test("6c: a ref moved twice with its old file times restored gives the new value", () => {
  const d = repo();
  const one = git(d, "rev-parse", "HEAD");
  commit(d);
  const two = git(d, "rev-parse", "HEAD");
  const ref = path.join(d, ".git", "refs", "heads", "moved");
  git(d, "update-ref", "refs/heads/moved", one);
  fs.utimesSync(ref, 1_700_000_000, 1_700_000_000);
  assert.equal(ask("git", d, ["rev-parse", "moved"]).stdout.trim(), one);
  git(d, "update-ref", "refs/heads/moved", two);
  fs.utimesSync(ref, 1_700_000_000, 1_700_000_000);
  assert.equal(ask("git", d, ["rev-parse", "moved"]).stdout.trim(), two);
});

test("6d: HOME of the call's env decides the global config; an empty GIT_CONFIG_GLOBAL means none; no home at all passes through", () => {
  const d = repo();
  const homes = ["one", "two"].map((v) => {
    const h = folder("home");
    fs.writeFileSync(path.join(h, ".gitconfig"), `[pf]\n\twho = ${v}\n`);
    return { ...process.env, HOME: h };
  });
  const q = ["config", "--get", "pf.who"];
  assert.equal(ask("git", d, q, homes[0]).stdout, "one\n");
  assert.equal(ask("git", d, q, homes[1]).stdout, "two\n");
  assert.equal(ask("memory", d, q, homes[0]).stdout, "one\n");
  fs.writeFileSync(path.join(homes[0]!.HOME, ".gitconfig"), "[pf]\n\twho = three\n");
  assert.equal(ask("git", d, q, homes[0]).stdout, "three\n");
  const none = { ...homes[1], GIT_CONFIG_GLOBAL: "" };
  assert.equal(ask("git", d, q, none).status, 1);
  assert.equal(ask("git", d, q, none).status, 1);
  const homeless: Env = { ...process.env };
  for (const k of Object.keys(homeless)) if (/^(HOME|USERPROFILE|HOMEDRIVE|HOMEPATH)$/i.test(k)) delete homeless[k];
  never(d, q, homeless);
});

test("6e: a maxBuffer smaller than the remembered answer fails as with real git", () => {
  const d = repo();
  ask("git", d, ["rev-parse", "HEAD"]);
  ask("memory", d, ["rev-parse", "HEAD"]);
  const before = hits;
  for (let i = 0; i < 2; i++) assert.equal((spawnSync("git", ["rev-parse", "HEAD"], { cwd: d, maxBuffer: 5 }).error as NodeJS.ErrnoException | undefined)?.code, "ENOBUFS");
  assert.equal(hits, before);
});

const SHM = "/dev/shm";
const twoDevices = process.platform === "linux" && fs.existsSync(SHM) && fs.statSync(SHM).dev !== fs.statSync("/tmp").dev;
test("6f: a folder on another mount gets the error text of its own mount", { skip: twoDevices ? false : "needs Linux with /dev/shm on another device than /tmp" }, () => {
  const a = fs.mkdtempSync(path.join(SHM, "pf-git-memo-")), b = fs.mkdtempSync("/tmp/pf-git-memo-");
  try {
    const q = fresh();
    ask("git", a, q);
    ask("git", b, q);
    ask("memory", a, q);
    ask("memory", b, q);
  } finally {
    fs.rmSync(a, { recursive: true });
    fs.rmSync(b, { recursive: true });
  }
});

test("7: a failed question about a hex id is asked again once the object exists", () => {
  const d = repo(), copy = path.join(base, `copy-${++made}`);
  fs.cpSync(d, copy, { recursive: true });
  commit(copy, "only there");
  const id = git(copy, "rev-parse", "HEAD");
  const q = ["rev-parse", "--verify", "--quiet", `${id}^{commit}`];
  assert.equal(ask("git", d, q).status, 1);
  fs.cpSync(path.join(copy, ".git", "objects"), path.join(d, ".git", "objects"), { recursive: true, force: false });
  assert.equal(ask("git", d, q).stdout.trim(), id);
  ask("git", d, q);
});

test("8: gitMemoOff() starts git each time", () => {
  const d = repo();
  ask("git", d, ["rev-parse", "HEAD"]);
  ask("memory", d, ["rev-parse", "HEAD"]);
  gitMemoOff();
  never(d, ["rev-parse", "HEAD"]);
});

/** Starts an async ask, runs `change` while it is on its way, and waits for its callback. */
const during = (cwd: string, args: string[], change: () => unknown): Promise<void> =>
  new Promise((resolve) => {
    execFile("git", args, { cwd }, () => resolve());
    change();
  });
const viaExecFile = (cwd: string, args: string[]): Promise<string> => new Promise((resolve) => execFile("git", args, { cwd }, (_e, stdout) => resolve(stdout)));

/** A sibling test can create or remove a fixture in the shared run root mid-call. Prime on a quiet interval, without retrying an unexplained miss. */
async function primeAsync<T>(ask: () => Promise<T>): Promise<T> {
  const root = process.env.FOREMAN_TEST_TMP_ROOT;
  if (!root) return ask();
  const version = () => [root, path.dirname(root)].map((dir) => fs.statSync(dir, { bigint: true }).ctimeNs).join(":");
  const first = hits;
  for (let i = 0; ; i++) {
    const before = version();
    const answer = await ask();
    if (hits !== first || before === version() || i === 9) return answer;
  }
}

test("9: a ref change during a running async ask: that answer is not remembered", async () => {
  const d = repo();
  const old = git(d, "rev-parse", "HEAD");
  commit(d);
  const next = git(d, "rev-parse", "HEAD");
  git(d, "update-ref", "refs/heads/main", old);
  await during(d, ["rev-parse", "main"], () => git(d, "update-ref", "refs/heads/main", next));
  git(d, "update-ref", "refs/heads/main", old); // the state the ask started in
  const before = hits;
  assert.equal((await primeAsync(() => viaExecFile(d, ["rev-parse", "main"]))).trim(), old);
  assert.equal(hits, before, "asked again");
  await viaExecFile(d, ["rev-parse", "main"]);
  assert.equal(hits, before + 1, "an undisturbed ask is remembered");
});

test("ruling 1: merge-base --fork-point passes through", () => {
  const d = repo();
  never(d, ["merge-base", "main", "HEAD"]);
  never(d, ["merge-base", "--fork-point", "main", "HEAD"]);
});

test("ruling 2: git init during a running async ask outside a repository: that answer is not remembered", async () => {
  const d = folder(), q = fresh();
  await during(d, q, () => git(d, "init", "-q"));
  fs.rmSync(path.join(d, ".git"), { recursive: true, force: true });
  const before = hits;
  await primeAsync(() => viaExecFile(d, q));
  assert.equal(hits, before, "asked again");
  await viaExecFile(d, q);
  assert.equal(hits, before + 1);
});

test("revision 1: a config write and restore during execFile prevents storing", async () => {
  const d = repo(), q = ["config", "--get", "pf.race"];
  git(d, "config", "pf.race", "A");
  const cfg = path.join(d, ".git", "config");
  const original = fs.readFileSync(cfg, "utf8");
  await during(d, q, () => {
    fs.writeFileSync(cfg, original.replace(/= A\b/, "= B"));
    fs.writeFileSync(cfg, original);
  });
  const before = hits;
  assert.equal(await primeAsync(() => viaExecFile(d, q)), "A\n");
  assert.equal(hits, before, "a restored config must be read again");
  assert.equal(await viaExecFile(d, q), "A\n");
  assert.equal(hits, before + 1);
});

test("revision 1: a ref created and deleted during execFile prevents storing", async () => {
  const d = repo(), q = ["rev-parse", "--verify", "race"];
  await during(d, q, () => {
    git(d, "update-ref", "refs/heads/race", "HEAD");
    git(d, "update-ref", "-d", "refs/heads/race");
  });
  const before = hits;
  assert.equal(await primeAsync(() => viaExecFile(d, q)), truth(d, q).stdout);
  assert.equal(hits, before);
  await viaExecFile(d, q);
  assert.equal(hits, before + 1);
});

test("revision 1: a .git created and removed during execFile prevents storing", async () => {
  const d = folder(), q = fresh();
  await during(d, q, () => {
    git(d, "init", "-q");
    fs.rmSync(path.join(d, ".git"), { recursive: true });
  });
  const before = hits;
  assert.equal(await primeAsync(() => viaExecFile(d, q)), truth(d, q).stdout);
  assert.equal(hits, before);
  await viaExecFile(d, q);
  assert.equal(hits, before + 1);
});

for (const suffix of ["", "^{commit}"]) {
  test(`revision 2: git update-ref demo invalidates a name${suffix}`, () => {
    const d = repo(), q = ["rev-parse", "--verify", `demo${suffix}`];
    assert.notEqual(ask("git", d, q).status, 0);
    git(d, "update-ref", "demo", "HEAD");
    assert.equal(ask("git", d, q).stdout.trim(), git(d, "rev-parse", "HEAD"));
    ask(suffix ? "git" : "memory", d, q);
    fs.rmSync(path.join(d, ".git", "demo"));
    assert.notEqual(ask(suffix ? "git" : "memory", d, q).status, 0);
  });
}

for (const [dir, data] of [["remotes", "URL: ../demo\n"], ["branches", "../demo#main\n"]] as const) {
  test(`revision 2: a populated .git/${dir} passes through`, () => {
    const d = repo(), q = ["remote", "get-url", "demo"];
    assert.notEqual(ask("git", d, q).status, 0);
    const legacy = path.join(d, ".git", dir);
    fs.mkdirSync(legacy, { recursive: true });
    ask("memory", d, q); // an empty folder is ordinary
    const f = path.join(legacy, "demo");
    fs.writeFileSync(f, data);
    never(d, q);
    assert.equal(truth(d, q).stdout.trim(), "../demo");
    fs.rmSync(f);
    assert.notEqual(ask("memory", d, q).status, 0);
  });
}

test("revision 3: a missing first -C, appearing or disappearing, always reaches git", () => {
  const cwd = folder(), d = repo(), first = path.join(cwd, "first");
  const q = ["-C", first, "-C", d, "rev-parse", "--show-toplevel"];
  assert.notEqual(ask("git", cwd, q).status, 0);
  fs.mkdirSync(first);
  assert.equal(ask("git", cwd, q).status, 0);
  never(cwd, q);
  fs.rmSync(first, { recursive: true });
  assert.notEqual(ask("git", cwd, q).status, 0);
});

test("revision 3: an absolute -C still needs an existing cwd", () => {
  const d = repo(), cwd = path.join(folder(), "cwd");
  const q = ["-C", d, "rev-parse", "--show-toplevel"];
  const absent = () => {
    const before = hits;
    assert.equal((spawnSync("git", q, { cwd }).error as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
    assert.equal(hits, before);
  };
  absent();
  fs.mkdirSync(cwd);
  assert.equal(ask("git", cwd, q).status, 0);
  ask("memory", cwd, q);
  fs.rmSync(cwd, { recursive: true });
  absent();
});

test("revision 3: an empty -C passes through", () => never(repo(), ["-C", "", "rev-parse", "HEAD"]));

test("revision 3: an absolute -C cannot hide an unenterable cwd", { skip: posixOnly || process.getuid?.() === 0 }, () => {
  const d = repo(), cwd = folder();
  const q = ["-C", d, "rev-parse", "--show-toplevel"];
  ask("git", cwd, q);
  ask("memory", cwd, q);
  fs.chmodSync(cwd, 0o600);
  try {
    const before = hits;
    const inaccessible = (input?: string) => (spawnSync("git", q, { cwd, input }).error as NodeJS.ErrnoException | undefined)?.code;
    assert.equal(inaccessible(""), "EACCES");
    assert.equal(inaccessible(), "EACCES");
    assert.equal(hits, before);
  } finally {
    fs.chmodSync(cwd, 0o700);
  }
});

for (const format of ["sha1", "sha256"]) {
  test(`revision 4: abbreviated ${format} IDs pass through before and after the object appears`, () => {
    const d = folder();
    git(d, "init", "-q", `--object-format=${format}`);
    const hash = (write: boolean) => {
      const r = spawnSync("git", ["hash-object", ...(write ? ["-w"] : []), "--stdin"], { cwd: d, input: "not yet stored", encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const id = hash(false);
    const names = [id.slice(0, 6), `demo-0-g${id.slice(0, 6)}`, ...(format === "sha256" ? [id.slice(0, 40)] : [])];
    const qs = names.map((name) => ["rev-parse", "--verify", "--quiet", name]);
    for (const q of qs) {
      never(d, q);
      assert.notEqual(truth(d, q).status, 0);
    }
    assert.equal(hash(true), id);
    for (const q of qs) {
      never(d, q);
      assert.equal(truth(d, q).stdout.trim(), id);
    }
  });

  test(`revision 4: a full ${format} ID with an object peel always reaches git`, () => {
    const d = folder();
    git(d, "init", "-q", `--object-format=${format}`);
    const hash = (write: boolean) => spawnSync("git", ["hash-object", ...(write ? ["-w"] : []), "--stdin"], { cwd: d, input: "full", encoding: "utf8" }).stdout.trim();
    const id = hash(false);
    assert.equal(id.length, format === "sha1" ? 40 : 64);
    const q = ["rev-parse", "--verify", "--quiet", `${id}^{object}`];
    never(d, q);
    assert.notEqual(truth(d, q).status, 0);
    assert.equal(hash(true), id);
    assert.equal(ask("git", d, q).stdout.trim(), id);
    ask("git", d, q);
    const plainId = ["rev-parse", "--verify", id];
    assert.equal(ask("git", d, plainId).stdout.trim(), id);
    ask("memory", d, plainId);
  });
}

test("revision 4: a failed peel or parent expression can succeed once a named ref's object exists", () => {
  const d = repo(), copy = repo();
  commit(copy, "only in copy");
  const id = git(copy, "rev-parse", "HEAD");
  fs.mkdirSync(path.join(d, ".git", "refs", "tags"), { recursive: true });
  fs.writeFileSync(path.join(d, ".git", "refs", "tags", "missing"), `${id}\n`);
  const qs = ["missing^{commit}", "missing~1"].map((name) => ["rev-parse", "--verify", "--quiet", name]);
  for (const q of qs) {
    never(d, q);
    assert.notEqual(truth(d, q).status, 0);
  }
  fs.cpSync(path.join(copy, ".git", "objects"), path.join(d, ".git", "objects"), { recursive: true, force: false });
  for (const q of qs) assert.equal(ask("git", d, q).status, 0);
});

test("revision 4: merge-base exit 1 and fatal errors both reach git", () => {
  const d = repo();
  const fatal = ["merge-base", "--is-ancestor", "missing", "HEAD"];
  never(d, fatal);
  assert.equal(truth(d, fatal).status, 128);
  git(d, "branch", "old");
  commit(d);
  const no = ["merge-base", "--is-ancestor", "HEAD", "old"];
  assert.equal(ask("git", d, no).status, 1);
  assert.equal(ask("git", d, no).status, 1);
});

test("revision 5: timeout: 1 and invalid killSignal cannot reuse a success; equal 5000 ms options hit", () => {
  const d = repo(), cfg = path.join(d, ".git", "config"), q = ["config", "--get", "pf.timeout"];
  git(d, "config", "pf.timeout", "yes");
  fs.appendFileSync(cfg, "# padded\n".repeat(500_000));
  const run = (options: Record<string, unknown> = {}) => spawnSync("git", q, { cwd: d, encoding: "utf8", ...options });
  assert.equal(run().stdout, "yes\n");
  const before = hits;
  const code = (options: Record<string, unknown>) => (run(options).error as NodeJS.ErrnoException | undefined)?.code;
  assert.equal(code({ timeout: 1, input: "" }), "ETIMEDOUT");
  assert.equal(code({ timeout: 1 }), "ETIMEDOUT");
  for (const options of [{}, { input: "" }]) assert.throws(() => run({ ...options, killSignal: "not-a-signal" }), { code: "ERR_UNKNOWN_SIGNAL" });
  assert.equal(run({ timeout: 5000 }).stdout, "yes\n");
  assert.equal(hits, before);
  assert.equal(run({ timeout: 5000 }).stdout, "yes\n");
  assert.equal(hits, before + 1);
});

test("revision 7: replacing the objects directory with a file cannot reuse a repository answer", () => {
  const d = repo(), q = ["rev-parse", "--show-toplevel"], objects = path.join(d, ".git", "objects");
  assert.equal(ask("git", d, q).status, 0);
  ask("memory", d, q);
  fs.renameSync(objects, `${objects}.away`);
  fs.writeFileSync(objects, "not a directory");
  assert.notEqual(ask("git", d, q).status, 0);
});

test("revision 7: a symbolic ref to another name outside refs passes through", () => {
  const d = repo(), q = ["symbolic-ref", "refs/heads/alias"];
  git(d, "symbolic-ref", "refs/heads/alias", "demo");
  const underlying = path.join(d, ".git", "demo");
  fs.writeFileSync(underlying, "ref: refs/heads/main\n");
  assert.equal(ask("git", d, q).stdout.trim(), "refs/heads/main");
  fs.writeFileSync(underlying, "ref: refs/heads/next\n");
  assert.equal(ask("git", d, q).stdout.trim(), "refs/heads/next");
  never(d, q);
});

test("revision 7: an alternate object source passes through", () => {
  const src = repo(), d = folder();
  const id = git(src, "rev-parse", "HEAD");
  git(d, "clone", "-q", "--shared", src, ".");
  const q = ["rev-parse", "--verify", `${id}^{commit}`];
  assert.equal(ask("git", d, q).stdout.trim(), id);
  never(d, q);
  fs.rmSync(path.join(d, ".git", "objects", "info", "alternates"));
  assert.notEqual(ask("git", d, q).status, 0);
});

test("revision 7: execFile distinguishes omitted encoding from an explicit buffer default", async () => {
  const d = repo(), q = ["rev-parse", "HEAD"];
  const askExec = (options: Record<string, unknown> = {}) => new Promise<string | Buffer>((resolve, reject) => {
    execFile("git", q, { cwd: d, ...options }, (e, stdout) => e ? reject(new Error("git execFile failed", { cause: e })) : resolve(stdout));
  });
  const expected = truth(d, q).stdout;
  assert.equal(await primeAsync(askExec), expected);
  const before = hits;
  assert.equal(await askExec(), expected);
  assert.equal(hits, before + 1, "the first answer has actually been stored");
  assert.deepEqual(await askExec({ encoding: null }), Buffer.from(expected));
  assert.deepEqual(await askExec({ encoding: undefined }), Buffer.from(expected));
});

test("revision 7: a repeated successful execFileSync still prints an ambiguity warning", async () => {
  const d = repo(), q = ["rev-parse", "--verify", "both"];
  git(d, "branch", "both");
  git(d, "tag", "both");
  let original = await shapeOf("execFileSync", d, q, {}, true);
  assert.match(String(original.printed), /ambiguous/);
  assert.deepEqual(await shapeOf("execFileSync", d, q, {}, false), original);
  assert.deepEqual(await shapeOf("execFileSync", d, q, {}, false), original);
  git(d, "pack-refs", "--all");
  original = await shapeOf("execFileSync", d, q, {}, true);
  assert.match(String(original.printed), /ambiguous/);
  assert.deepEqual(await shapeOf("execFileSync", d, q, {}, false), original);
  assert.deepEqual(await shapeOf("execFileSync", d, q, {}, false), original);
});

test("revision 7: invalid env, timeout and signal values are not hidden by a hit", () => {
  const d = repo(), q = ["rev-parse", "HEAD"];
  ask("git", d, q);
  for (const [options, code] of [
    [{ env: { ...process.env, UNRELATED: "contains\0nul" } }, "ERR_INVALID_ARG_VALUE"],
    [{ timeout: Infinity }, "ERR_OUT_OF_RANGE"],
    [{ killSignal: NaN }, "ERR_UNKNOWN_SIGNAL"],
  ] as const) {
    for (const bypass of [{}, { input: "" }]) assert.throws(() => spawnSync("git", q, { cwd: d, ...options, ...bypass }), { code });
  }
});

test("revision 7: on Windows a git executable in the start folder takes precedence over PATH", { skip: process.platform !== "win32" }, () => {
  const start = folder(), d = repo();
  const q = ["-C", d, "rev-parse", "--show-toplevel"];
  ask("git", start, q);
  ask("memory", start, q);
  fs.copyFileSync(process.execPath, path.join(start, "git.exe"));
  never(start, q);
  assert.notEqual(truth(start, q).status, 0);
});

test("ruling 3: on Windows an env name counts in any case", { skip: process.platform === "win32" ? false : "Windows only: elsewhere env names are case-sensitive" }, () => {
  const d = repo(), other = repo();
  commit(other, "elsewhere");
  const q = ["rev-parse", "HEAD"];
  ask("git", d, q);
  never(d, q, { ...process.env, git_dir: path.join(other, ".git") });
  const spelled: Env = {};
  for (const [k, v] of Object.entries(process.env)) spelled[k.toUpperCase() === "PATH" ? "pAtH" : k] = v;
  ask("memory", d, q, spelled);
  never(d, q, { ...spelled, PATH: process.env.PATH });
});
