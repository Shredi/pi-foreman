// The git memory of the test preload (_git-memo.mjs): a repeated read-only question on an unchanged repository is answered from memory, any other
// call starts git. Every answer is compared with a real git run that the memory lets through (`truth`: a call with `input` is never remembered).
import { ask, base, commit, folder, git, hits, home, never, repo, truth, withEnv, type Env, HEAD, MERGE, ORIGIN, REMOTE, TOP, SUPER } from "./_git-memo-rig.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync, type ExecFileOptions } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { gitMemoOff } from "./_git-memo.mjs";
import { posixOnly } from "./_platform.ts";

const UNLISTED_REV = ["rev-parse", "--verify", "never-there"];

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
  for (const q of [TOP, SUPER, REMOTE]) { ask("git", d, q); ask("memory", d, q); }
  for (const q of [
    ["rev-parse", "--git-common-dir"], ["rev-parse", "HEAD"], ["rev-parse", "--abbrev-ref", "HEAD"],
    ["symbolic-ref", "--short", "-q", "HEAD"], ["config", "--get", "core.bare"],
    ["-c", "core.quotepath=off", "--no-optional-locks", "rev-parse", "--verify", "main"],
    ["rev-parse", "--git-dir"], ["rev-parse", "--absolute-git-dir"], ["rev-parse", "--is-inside-work-tree"], ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"],
    ["merge-base", "HEAD", "main"], ["config", "--local", "-z", "--get-regexp", "^core\\."],
  ]) never(d, q);
});

test("1: outside a repository a repeated question starts git once, also from another folder", () => {
  const a = folder(), b = folder();
  never(a, ["merge-base", "a", "b"]); // fatal, not an ordinary exit 1
  assert.equal(ask("git", b, ["merge-base", "a", "b"]).status, 128);
  const env = withEnv({ HOME: folder() });
  for (const q of [HEAD, REMOTE]) { ask("git", a, q, env); ask("memory", a, q, env); ask("memory", b, q, env); }
  never(a, UNLISTED_REV);
  ask("git", b, UNLISTED_REV);
  for (const q of [["status", "--porcelain"], ["ls-files"], ["worktree", "list"], ["symbolic-ref", "HEAD"], ["check-ignore", "x"]]) { never(a, q); ask("git", b, q); }
});

test("1: a Node error for -C names the folder of its own call", () => {
  const a = folder(), b = folder(), q = UNLISTED_REV;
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
  assert.equal(hits, before);
  assert.equal(got, failure(b, ""));
  assert.ok(got.includes(b), got);
});

test("2: after each change of a repository the next ask starts git and gives the new answer", () => {
  const d = repo();
  git(d, "remote", "add", "origin", "https://example.invalid/a.git");
  const linked = path.join(folder(), "linked");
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
  step("commit", d, ["rev-parse", "HEAD"], () => commit(d), false, "git");
  step("branch switch", d, ["symbolic-ref", "--short", "HEAD"], () => git(d, "switch", "-q", "-c", "other"), false, "git");
  step("new tag", d, ["rev-parse", "--verify", "--quiet", "v1"], () => git(d, "tag", "v1"), false, "git");
  step("pack-refs", d, ["rev-parse", "--verify", "v1"], () => git(d, "pack-refs", "--all"), true, "git");
  step("remote set-url", d, ["remote", "get-url", "origin"], () => git(d, "remote", "set-url", "origin", "https://example.invalid/b.git"), false, "git");
  step("config", d, ["config", "--get", "pf.key"], () => git(d, "config", "pf.key", "v"), false, "git");
  step("commit in a linked worktree", linked, ["rev-parse", "HEAD"], () => commit(linked), false, "git");
  step("linked worktree seen from the main one", d, ["rev-parse", "side"], () => commit(linked), false, "git");
  step("detach in a linked worktree", linked, ["rev-parse", "--abbrev-ref", "HEAD"], () => git(linked, "switch", "-q", "--detach"), false, "git");
  step("global config file", d, ["config", "--get", "pf.global"], () => fs.writeFileSync(path.join(home, ".gitconfig"), "[pf]\n\tglobal = 1\n"), false, "git");
  step("xdg config file", d, ["config", "--get", "pf.xdg"], () => {
    fs.mkdirSync(path.join(home, ".config", "git"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "git", "config"), "[pf]\n\txdg = 1\n");
  }, false, "git");
  step("detach", d, ["symbolic-ref", "-q", "--short", "HEAD"], () => git(d, "switch", "-q", "--detach"), false, "git");

  git(d, "switch", "-q", "-c", "left", "main");
  fs.writeFileSync(path.join(d, "a.txt"), "left\n");
  git(d, "commit", "-qam", "left");
  git(d, "switch", "-q", "-c", "right", "main");
  fs.writeFileSync(path.join(d, "a.txt"), "right\n");
  git(d, "commit", "-qam", "right");
  step("merge with a conflict", d, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], () => assert.equal(truth(d, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "merge", "left"]).status, 1));
  git(d, "merge", "--abort");
  step("cherry-pick with a conflict", d, ["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"], () => assert.equal(truth(d, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "cherry-pick", "left"]).status, 1), false, "git");
});

test("3: git init in a folder that was no repository gives the repository answer next", () => {
  const d = folder();
  const q = ["rev-parse", "--is-inside-work-tree", "--show-toplevel"], layout = TOP, env = withEnv({ HOME: folder() });
  never(d, q);
  ask("git", d, layout, env);
  ask("memory", d, layout, env);
  git(d, "init", "-q");
  assert.equal(ask("git", d, q).status, 0);
  ask("git", d, q);
  assert.equal(ask("git", d, layout, env).status, 0);
  ask("memory", d, layout, env);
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
  const unborn = folder();
  git(unborn, "init", "-q");
  const candidates: [string, string, string[]][] = [["success", d, HEAD], ["exit 1", d, MERGE], ["exit 128", unborn, HEAD], ["exit 128 outside", out, ORIGIN]];
  const unlisted: [string, string, string[]][] = [
    ["plain HEAD", d, ["rev-parse", "HEAD"]], ["config", d, ["config", "--get", "pf.none"]],
    ["other name", d, ["rev-parse", "--verify", "no-such-name"]], ["other outside name", out, UNLISTED_REV],
  ];
  const env = withEnv({ HOME: folder() });
  const optionSets: Record<string, unknown>[] = [
    {}, { encoding: "utf8" }, { encoding: "buffer" }, { encoding: "utf8", stdio: "pipe" }, { stdio: ["ignore", "pipe", "ignore"] }, { encoding: "utf8", stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
  ];
  for (const call of ["spawnSync", "execFileSync", "execFile"] as const) {
    for (const [name, cwd, args] of [...candidates, ...unlisted]) {
      for (const options of optionSets) {
        const label = `${call}, ${name}, ${JSON.stringify(options)}`;
        const eligible = !unlisted.some((row) => row[2] === args) && (call !== "execFileSync" || options.stdio !== undefined);
        const real = await shapeOf(call, cwd, args, { env, ...options }, true);
        const first = () => shapeOf(call, cwd, args, { env, ...options }, false);
        const usePrime = eligible && call === "execFile", before = hits;
        assert.deepEqual(await (usePrime ? primeAsync(first) : first()), real, `first ask: ${label}`);
        if (!usePrime) assert.equal(hits, before, `first ask starts git: ${label}`);
        const primed = hits;
        assert.deepEqual(await first(), real, `second ask: ${label}`);
        assert.equal(hits, primed + Number(eligible), `second ask source: ${label}`);
      }
    }
  }
});

test("5: a caller that changes a returned buffer or error does not change the remembered one", () => {
  const d = repo();
  const head = truth(d, ["rev-parse", "HEAD"]).stdout, unborn = folder();
  git(unborn, "init", "-q");
  for (const q of [["rev-parse", "HEAD"], HEAD]) {
    const memo = q === HEAD, before = hits;
    for (let i = 0; i < 3; i++) {
      const r = spawnSync("git", q, { cwd: d });
      assert.equal(String(r.stdout), head);
      assert.equal(r.output[1], r.stdout, "one buffer under both names, as in the original");
      r.stdout.fill(0);
      r.output.length = 0;
      const b = execFileSync("git", q, memo ? { cwd: d, stdio: "pipe" } : { cwd: d });
      assert.equal(String(b), head);
      b.fill(0);
      try {
        execFileSync("git", memo ? HEAD : ["rev-parse", "--verify", "nope"], { cwd: memo ? unborn : d, stdio: "pipe" });
        assert.fail("no error");
      } catch (e) {
        const err = e as Error & { status: number; stderr: Buffer };
        assert.equal(err.status, 128);
        assert.match(String(err.stderr), /single revision/);
        err.status = 0;
        err.stderr.fill(0);
      }
    }
    assert.equal(hits, before + (memo ? 6 : 0));
  }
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
  const env = withEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  for (const q of [["rev-parse", "HEAD"], HEAD]) {
    ask("git", d, q);
    ask(q === HEAD ? "memory" : "git", d, q);
    const before = hits;
    for (let i = 0; i < 3; i++) assert.equal(String(spawnSync("git", q, { cwd: d, env }).stdout), "stub\n");
    assert.equal(hits, before);
    assert.equal(fs.readFileSync(path.join(bin, "calls"), "utf8"), "x\nx\nx\n");
    fs.unlinkSync(path.join(bin, "calls"));
  }
});

test("6: variables that move the repository, the index or the config pass through", () => {
  const d = repo(), other = repo();
  commit(other, "elsewhere");
  const q = HEAD;
  ask("git", d, q);
  ask("memory", d, q);
  const file = path.join(folder(), "cfg");
  fs.writeFileSync(file, "[pf]\n\tkey = 1\n");
  const settings: Env[] = [
    { GIT_DIR: path.join(other, ".git") }, { GIT_INDEX_FILE: path.join(d, "idx") }, { GIT_CONFIG_SYSTEM: file }, { GIT_WORK_TREE: d }, { GIT_CEILING_DIRECTORIES: base },
    { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "Include.path", GIT_CONFIG_VALUE_0: file },
    { PATH: `bin${path.delimiter}${process.env.PATH}` }, { PATH: `${process.env.PATH}${path.delimiter}` },
  ];
  never(d, ["rev-parse", "HEAD"]);
  for (const s of settings) for (const args of [q, ["rev-parse", "HEAD"]]) never(d, args, withEnv(s));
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
  for (const [i, section] of ["[include]", "[INCLUDE]", '[includeIf "gitdir:**"]'].entries()) {
    fs.writeFileSync(config, `${text}${section}\n\tpath = ${JSON.stringify(extra)}\n`);
    never(d, q);
    fs.writeFileSync(extra, `[pf]\n\tinc = ${i + 1}\n`);
    assert.equal(ask("git", d, q).stdout, `${i + 1}\n`);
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
  assert.equal(ask("git", d, q).status, 128);
  fs.writeFileSync(path.join(d, "later.txt"), "");
  assert.equal(ask("git", d, q).status, 0);
  fs.rmSync(path.join(d, "later.txt"));
  assert.equal(ask("git", d, q).status, 128);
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
  never(d, q);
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
  assert.equal(ask("git", d, q, homes[0]).stdout, "one\n");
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
  for (const q of [["rev-parse", "HEAD"], HEAD]) {
    ask("git", d, q);
    ask(q === HEAD ? "memory" : "git", d, q);
    const before = hits;
    for (let i = 0; i < 2; i++) assert.equal((spawnSync("git", q, { cwd: d, maxBuffer: 5 }).error as NodeJS.ErrnoException | undefined)?.code, "ENOBUFS");
    assert.equal(hits, before);
  }
});

const SHM = "/dev/shm";
const twoDevices = process.platform === "linux" && fs.existsSync(SHM) && fs.statSync(SHM).dev !== fs.statSync("/tmp").dev;
test("6f: a folder on another mount gets the error text of its own mount", { skip: twoDevices ? false : "needs Linux with /dev/shm on another device than /tmp" }, () => {
  const a = fs.mkdtempSync(path.join(SHM, "pf-git-memo-")), b = fs.mkdtempSync("/tmp/pf-git-memo-");
  try {
    const q = HEAD, env = withEnv({ HOME: folder() });
    ask("git", a, q, env);
    ask("git", b, q, env);
    ask("memory", a, q, env);
    ask("memory", b, q, env);
    never(a, UNLISTED_REV, env);
    never(b, UNLISTED_REV, env);
  } finally {
    fs.rmSync(a, { recursive: true });
    fs.rmSync(b, { recursive: true });
  }
});

test("7: a failed question about a hex id is asked again once the object exists", () => {
  const d = repo(), copy = path.join(folder(), "copy");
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
  ask("git", d, HEAD);
  ask("memory", d, HEAD);
  never(d, ["rev-parse", "HEAD"]);
  gitMemoOff();
  never(d, HEAD);
  never(d, ["rev-parse", "HEAD"]);
});

/** Starts an async ask, runs `change` while it is on its way, and waits for its callback. */
const during = (cwd: string, args: string[], change: () => unknown, env?: Env): Promise<void> =>
  new Promise((resolve) => {
    execFile("git", args, { cwd, env }, () => resolve());
    change();
  });
const viaExecFile = (cwd: string, args: string[], env?: Env): Promise<string> => new Promise((resolve) => execFile("git", args, { cwd, env }, (_e, stdout) => resolve(stdout)));

/** A sibling test can create or remove a fixture in the shared run root mid-call. Prime on a quiet interval, without retrying an unexplained miss. */
async function primeAsync<T>(ask: () => Promise<T>): Promise<T> {
  const root = process.env.FOREMAN_TEST_TMP_ROOT;
  const version = () => root && [root, path.dirname(root)].map((dir) => fs.statSync(dir, { bigint: true }).ctimeNs).join(":");
  const first = hits;
  for (let i = 0; ; i++) {
    const before = version();
    const answer = await ask();
    if (i === 0) assert.equal(hits, first, "the first ask must start git");
    if (hits !== first || before === version() || i === 9) return answer;
  }
}

test("9: a ref change during a running async ask: that answer is not remembered", async () => {
  const d = repo();
  const old = git(d, "rev-parse", "HEAD");
  commit(d);
  const next = git(d, "rev-parse", "HEAD");
  git(d, "update-ref", "refs/heads/main", old);
  never(d, ["rev-parse", "main"]);
  await during(d, HEAD, () => git(d, "update-ref", "refs/heads/main", next));
  git(d, "update-ref", "refs/heads/main", old); // the state the ask started in
  assert.equal((await primeAsync(() => viaExecFile(d, HEAD))).trim(), old);
  const before = hits;
  await viaExecFile(d, HEAD);
  assert.equal(hits, before + 1, "an undisturbed ask is remembered");
});

test("ruling 2: git init during a running async ask outside a repository: that answer is not remembered", async () => {
  const d = folder(), q = HEAD, env = withEnv({ HOME: folder() });
  await during(d, q, () => git(d, "init", "-q"), env);
  fs.rmSync(path.join(d, ".git"), { recursive: true, force: true });
  await primeAsync(() => viaExecFile(d, q, env));
  const before = hits;
  await viaExecFile(d, q, env);
  assert.equal(hits, before + 1);
});

test("revision 1: a config write and restore during execFile prevents storing", async () => {
  const d = repo(), q = REMOTE;
  git(d, "config", "pf.race", "A");
  never(d, ["config", "--get", "pf.race"]);
  git(d, "remote", "add", "A", "../side");
  const cfg = path.join(d, ".git", "config");
  const original = fs.readFileSync(cfg, "utf8");
  await during(d, q, () => {
    fs.writeFileSync(cfg, original.replace('[remote "A"]', '[remote "B"]'));
    fs.writeFileSync(cfg, original);
    // Ensure the restored bytes have a different stamp even on a coarse filesystem clock.
    fs.utimesSync(cfg, 1_700_000_000, 1_700_000_000);
  });
  assert.equal(await primeAsync(() => viaExecFile(d, q)), "A\n");
  const before = hits;
  assert.equal(await viaExecFile(d, q), "A\n");
  assert.equal(hits, before + 1);
});

test("revision 1: a ref created and deleted during execFile prevents storing", async () => {
  const d = repo(), q = MERGE;
  never(d, ["rev-parse", "--verify", "race"]);
  await during(d, q, () => {
    git(d, "update-ref", "refs/heads/MERGE_HEAD", "HEAD");
    git(d, "update-ref", "-d", "refs/heads/MERGE_HEAD");
  });
  assert.equal(await primeAsync(() => viaExecFile(d, q)), truth(d, q).stdout);
  const before = hits;
  await viaExecFile(d, q);
  assert.equal(hits, before + 1);
});

test("revision 1: a .git created and removed during execFile prevents storing", async () => {
  const d = folder(), q = TOP, env = withEnv({ HOME: folder() });
  await during(d, q, () => {
    git(d, "init", "-q");
    fs.rmSync(path.join(d, ".git"), { recursive: true });
  }, env);
  assert.equal(await primeAsync(() => viaExecFile(d, q, env)), truth(d, q, env).stdout);
  const before = hits;
  await viaExecFile(d, q, env);
  assert.equal(hits, before + 1);
});

for (const suffix of ["", "^{commit}"]) {
  test(`revision 2: git update-ref demo invalidates a name${suffix}`, () => {
    const d = repo(), q = ["rev-parse", "--verify", `demo${suffix}`];
    assert.notEqual(ask("git", d, q).status, 0);
    git(d, "update-ref", "demo", "HEAD");
    assert.equal(ask("git", d, q).stdout.trim(), git(d, "rev-parse", "HEAD"));
    ask("git", d, q);
    fs.rmSync(path.join(d, ".git", "demo"));
    assert.notEqual(ask("git", d, q).status, 0);
  });
}

for (const [dir, data] of [["remotes", "URL: ../demo\n"], ["branches", "../demo#main\n"]] as const) {
  test(`revision 2: a populated .git/${dir} passes through`, () => {
    const d = repo(), q = ["remote", "get-url", "demo"];
    assert.notEqual(ask("git", d, q).status, 0);
    const legacy = path.join(d, ".git", dir);
    fs.mkdirSync(legacy, { recursive: true });
    ask("git", d, q);
    const f = path.join(legacy, "demo");
    fs.writeFileSync(f, data);
    never(d, q);
    assert.equal(truth(d, q).stdout.trim(), "../demo");
    fs.rmSync(f);
    assert.notEqual(ask("git", d, q).status, 0);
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
  ask("git", cwd, q);
  fs.rmSync(cwd, { recursive: true });
  absent();
});

test("revision 3: an absolute -C cannot hide an unenterable cwd", { skip: posixOnly || process.getuid?.() === 0 }, () => {
  const d = repo(), cwd = folder();
  const q = ["-C", d, "rev-parse", "--show-toplevel"];
  never(cwd, q);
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
    ask("git", d, plainId);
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
  const d = repo(), cfg = path.join(d, ".git", "config");
  git(d, "config", "pf.timeout", "yes");
  git(d, "remote", "add", "yes", "../side");
  fs.appendFileSync(cfg, "# padded\n".repeat(500_000));
  for (const q of [["config", "--get", "pf.timeout"], REMOTE]) {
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
    assert.equal(hits, before + Number(q === REMOTE));
  }
});

test("revision 7: replacing the objects directory with a file cannot reuse a repository answer", () => {
  const d = repo(), q = ["rev-parse", "--show-toplevel"], objects = path.join(d, ".git", "objects");
  assert.equal(ask("git", d, q).status, 0);
  ask("memory", d, q);
  fs.renameSync(objects, `${objects}.away`);
  fs.writeFileSync(objects, "not a directory");
  never(d, q);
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
  const d = repo();
  for (const q of [["rev-parse", "HEAD"], HEAD]) {
    const askExec = (options: Record<string, unknown> = {}) => new Promise<string | Buffer>((resolve, reject) => {
      execFile("git", q, { cwd: d, ...options }, (e, stdout) => e ? reject(new Error("git execFile failed", { cause: e })) : resolve(stdout));
    });
    const expected = truth(d, q).stdout;
    assert.equal(await primeAsync(askExec), expected);
    const before = hits;
    assert.equal(await askExec(), expected);
    assert.equal(hits, before + Number(q === HEAD), "only the listed shape is stored");
    assert.deepEqual(await askExec({ encoding: null }), Buffer.from(expected));
    assert.deepEqual(await askExec({ encoding: undefined }), Buffer.from(expected));
  }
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
  git(d, "update-ref", "refs/heads/HEAD", "HEAD");
  original = await shapeOf("execFileSync", d, HEAD, {}, true);
  assert.match(String(original.printed), /ambiguous/);
  const before = hits;
  assert.deepEqual(await shapeOf("execFileSync", d, HEAD, {}, false), original);
  assert.deepEqual(await shapeOf("execFileSync", d, HEAD, {}, false), original);
  assert.equal(hits, before);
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
  const d = repo(), q = ["-C", d, ...TOP];
  never(d, q);
  ask("git", d, TOP);
  ask("memory", d, TOP);
  fs.copyFileSync(process.execPath, path.join(d, "git.exe"));
  never(d, TOP);
  never(d, q);
  assert.notEqual(truth(d, q).status, 0);
});

test("ruling 3: on Windows an env name counts in any case", { skip: process.platform === "win32" ? false : "Windows only: elsewhere env names are case-sensitive" }, () => {
  const d = repo(), other = repo();
  commit(other, "elsewhere");
  const q = HEAD;
  ask("git", d, q);
  never(d, q, { ...process.env, git_dir: path.join(other, ".git") });
  const spelled: Env = {};
  for (const [k, v] of Object.entries(process.env)) spelled[k.toUpperCase() === "PATH" ? "pAtH" : k] = v;
  ask("memory", d, q, spelled);
  never(d, q, { ...spelled, PATH: process.env.PATH });
});
