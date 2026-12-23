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
process.env.PATH = (process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d)).join(path.delimiter);
for (const k of Object.keys(process.env)) if (/^(GIT_(?!CONFIG_(COUNT|KEY_|VALUE_))|XDG_CONFIG_HOME$)/i.test(k)) delete process.env[k];
const home = path.join(base, "home");
fs.mkdirSync(home);
process.env.HOME = home;

type Env = NodeJS.ProcessEnv;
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

test("1: a repeated layout or ref question in a repository starts git once", () => {
  const d = repo();
  const questions = [
    ["rev-parse", "--show-toplevel"], ["rev-parse", "--git-common-dir"], ["rev-parse", "--git-dir"], ["rev-parse", "--absolute-git-dir"],
    ["rev-parse", "--is-inside-work-tree"], ["rev-parse", "--show-superproject-working-tree"], ["rev-parse", "HEAD"],
    ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"], ["rev-parse", "--abbrev-ref", "HEAD"], ["symbolic-ref", "--short", "-q", "HEAD"],
    ["merge-base", "HEAD", "main"], ["remote"], ["config", "--get", "core.bare"], ["config", "--local", "-z", "--get-regexp", "^core\\."],
    ["-c", "core.quotepath=off", "--no-optional-locks", "rev-parse", "--verify", "main"],
  ];
  for (const q of questions) {
    ask("git", d, q);
    ask("memory", d, q);
  }
});

test("1: outside a repository a repeated question starts git once, also from another folder", () => {
  const a = folder(), b = folder();
  for (const q of [fresh(), ["status", "--porcelain"], ["ls-files"], ["worktree", "list"], ["remote"], ["symbolic-ref", "HEAD"], ["check-ignore", "x"], ["merge-base", "a", "b"]]) {
    ask("git", a, q);
    ask("memory", a, q);
    ask("memory", b, q);
  }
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
  const step = (label: string, cwd: string, q: string[], change: () => unknown, sameAnswer = false): void => {
    ask("git", cwd, q);
    const old = ask("memory", cwd, q);
    change();
    const now = ask("git", cwd, q);
    if (sameAnswer) assert.deepEqual(now, old, label);
    else assert.notDeepEqual(now, old, label);
    ask("memory", cwd, q);
  };
  step("commit", d, ["rev-parse", "HEAD"], () => commit(d));
  step("branch switch", d, ["symbolic-ref", "--short", "HEAD"], () => git(d, "switch", "-q", "-c", "other"));
  step("new tag", d, ["rev-parse", "--verify", "--quiet", "v1"], () => git(d, "tag", "v1"));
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
  step("detach", d, ["symbolic-ref", "-q", "--short", "HEAD"], () => git(d, "switch", "-q", "--detach"));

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
  const q = ["rev-parse", "--is-inside-work-tree", "--show-toplevel"];
  ask("git", d, q);
  ask("memory", d, q);
  git(d, "init", "-q");
  assert.equal(ask("git", d, q).status, 0);
  ask("memory", d, q);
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
        assert.deepEqual(await shapeOf(call, cwd, args, options, false), original, `first ask: ${label}`);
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

test("5: a file URL as cwd is the same folder", () => {
  const d = repo();
  ask("git", d, ["rev-parse", "HEAD"]);
  const before = hits;
  assert.equal(String(spawnSync("git", ["rev-parse", "HEAD"], { cwd: pathToFileURL(d) }).stdout), truth(d, ["rev-parse", "HEAD"]).stdout);
  assert.equal(hits, before + 1);
});

test("6: a stub git on PATH sees every call", { skip: posixOnly }, () => {
  const d = repo(), bin = folder("bin");
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho x >> "${bin}/calls"\necho stub\n`, { mode: 0o755 });
  ask("git", d, ["rev-parse", "HEAD"]);
  ask("memory", d, ["rev-parse", "HEAD"]);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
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
  for (const s of settings) never(d, q, { ...process.env, ...s });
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
  ask("memory", base, ["-C", top, "-C", "in", ...q]);
  assert.equal(ask("memory", d, ["-C", top, ...q]).status, 128);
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
  assert.equal(ask("memory", d, q, none).status, 1);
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
  ask("memory", d, q);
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

test("9: a ref change during a running async ask: that answer is not remembered", async () => {
  const d = repo();
  const old = git(d, "rev-parse", "HEAD");
  commit(d);
  const next = git(d, "rev-parse", "HEAD");
  git(d, "update-ref", "refs/heads/main", old);
  await during(d, ["rev-parse", "main"], () => git(d, "update-ref", "refs/heads/main", next));
  git(d, "update-ref", "refs/heads/main", old); // the state the ask started in
  const before = hits;
  assert.equal((await viaExecFile(d, ["rev-parse", "main"])).trim(), old);
  assert.equal(hits, before, "asked again");
  await viaExecFile(d, ["rev-parse", "main"]);
  assert.equal(hits, before + 1, "an undisturbed ask is remembered");
});

test("ruling 1: merge-base --fork-point passes through", () => {
  const d = repo();
  ask("git", d, ["merge-base", "main", "HEAD"]);
  ask("memory", d, ["merge-base", "main", "HEAD"]);
  never(d, ["merge-base", "--fork-point", "main", "HEAD"]);
});

test("ruling 2: git init during a running async ask outside a repository: that answer is not remembered", async () => {
  const d = folder(), q = fresh();
  await during(d, q, () => git(d, "init", "-q"));
  fs.rmSync(path.join(d, ".git"), { recursive: true, force: true });
  const before = hits;
  await viaExecFile(d, q);
  assert.equal(hits, before, "asked again");
  await viaExecFile(d, q);
  assert.equal(hits, before + 1);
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
