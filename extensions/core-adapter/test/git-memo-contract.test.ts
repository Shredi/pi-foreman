// Exact argv shapes and repository state that admit a hit in the core test preload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ask, base, commit, folder, git, hits, never, plain, repo, truth, withEnv, type Env, HEAD, MERGE, ORIGIN, REMOTE, TOP, COMMON, SUPER } from "./_git-memo-rig.ts";

for (const name of ["HEAD", "refs/remotes/origin/HEAD"]) {
  test(`F1: switching ${name} as a symlink between branches on one commit always reaches git`, (t) => {
    const d = repo(), ref = path.join(d, ".git", name), q = ["symbolic-ref", "--short", "-q", name];
    const qs = name === "HEAD" ? [q, ["rev-parse", "--abbrev-ref", "HEAD"], ["rev-parse", "--symbolic-full-name", "HEAD"]] : [q];
    git(d, "branch", "side");
    assert.equal(git(d, "rev-parse", "refs/heads/side"), git(d, "rev-parse", "refs/heads/main"));
    git(d, "config", "core.preferSymlinkRefs", "true");
    fs.mkdirSync(path.dirname(ref), { recursive: true });
    // Check link creation separately: some Windows hosts cannot create file links.
    const probe = path.join(d, ".git", "probe-link");
    try { fs.symlinkSync(path.join(d, ".git", "HEAD"), probe, "file"); } catch (e) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      return t.skip("cannot create a file link on this host");
    }
    fs.unlinkSync(probe);
    const before = hits;
    let gitWritesLink = true;
    for (const branch of ["main", "side"]) {
      const target = `refs/heads/${branch}`;
      if (gitWritesLink) {
        git(d, "symbolic-ref", name, target);
        gitWritesLink = fs.lstatSync(ref).isSymbolicLink();
      }
      // Git for Windows can decline to write the link even when Node can create it.
      if (!gitWritesLink) {
        fs.unlinkSync(ref);
        fs.symlinkSync(target, ref, "file");
      }
      for (const args of qs) {
        const real = truth(d, args);
        if (gitWritesLink) assert.match(real.stdout.trim(), new RegExp(`${branch}$`));
        for (let i = 0; i < 2; i++) assert.deepEqual(plain(spawnSync("git", args, { cwd: d })), real, args.join(" "));
      }
    }
    assert.equal(hits, before, "each question starts real git");
  });
}

const QUESTIONS = [HEAD, MERGE, ORIGIN, REMOTE, TOP, COMMON, SUPER];

// A fresh hit, then a state transition, then the real answer again. "git" in the last
// column means the new state is outside the memory; otherwise it can be primed anew.
test("seven questions: dependency changes invalidate or pass through", async (t) => {
  interface Fixture { d: string; gd: string; cwd: string; env: Env }
  type Row = [string, string[][], (f: Fixture) => void, (f: Fixture) => void, ("memory" | "git")?, boolean?];
  const noop = () => {};
  const rows: Row[] = [
    ["HEAD's loose branch", [HEAD], noop, ({ d }) => commit(d), "memory", true],
    ["HEAD file", [HEAD], ({ d }) => { git(d, "branch", "old"); commit(d); }, ({ d }) => git(d, "switch", "-q", "old"), "memory", true],
    ["loose to packed refs", [HEAD], noop, ({ d }) => git(d, "pack-refs", "--all")],
    ["packed branch changes", [HEAD], ({ d }) => git(d, "pack-refs", "--all"), ({ gd }) => {
      const file = path.join(gd, "packed-refs");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^([a-f0-9])(?=[a-f0-9]+ refs\/heads\/main)/m, (c) => c === "0" ? "1" : "0"));
    }, "memory", true],
    ["HEAD DWIM warning", [HEAD], noop, ({ d }) => git(d, "update-ref", "refs/heads/HEAD", "HEAD"), "memory", true],
    ["MERGE_HEAD file", [MERGE], noop, ({ d, gd }) => fs.writeFileSync(path.join(gd, "MERGE_HEAD"), git(d, ...HEAD) + "\n"), "memory", true],
    ["MERGE_HEAD DWIM", [MERGE], noop, ({ d }) => git(d, "update-ref", "refs/heads/MERGE_HEAD", "HEAD"), "memory", true],
    ["origin symref target", [ORIGIN], ({ d }) => git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"),
      ({ d }) => git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/side"), "memory", true],
    ["short symref ambiguity", [ORIGIN], ({ d }) => git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"),
      ({ d }) => git(d, "update-ref", "refs/heads/origin/main", "HEAD"), "memory", true],
    ["core.warnAmbiguousRefs", [HEAD, ORIGIN], ({ d }) => {
      git(d, "update-ref", "refs/heads/HEAD", "HEAD");
      git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git(d, "update-ref", "refs/heads/origin/main", "refs/heads/main");
    }, ({ d }) => git(d, "config", "core.warnAmbiguousRefs", "false"), "memory"],
    ["remote config", [REMOTE], noop, ({ d }) => git(d, "remote", "add", "side", "../side"), "memory", true],
    ...(["remotes", "branches"] as const).map((legacy): Row => [`legacy ${legacy}`, [REMOTE], noop, ({ gd }) => {
      const dir = path.join(gd, legacy);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "side"), legacy === "remotes" ? "URL: ../side\n" : "../side#main\n");
    }, "git"]),
    ["worktree config", [REMOTE], ({ d }) => git(d, "config", "extensions.worktreeConfig", "true"),
      ({ d }) => git(d, "config", "--worktree", "remote.side.url", "../side"), "memory", true],
    ["core.bare", [TOP, SUPER], noop, ({ d }) => git(d, "config", "core.bare", "true")],
    ["core.worktree", [TOP, SUPER], noop, ({ d }) => git(d, "config", "core.worktree", folder()), "git"],
    ["unknown repository extension", QUESTIONS, ({ d }) => git(d, "config", "core.repositoryformatversion", "1"),
      ({ d }) => git(d, "config", "extensions.foremanTest", "true"), "memory", true],
    ["linked .git file and commondir", [TOP, COMMON, SUPER, HEAD], (f) => {
      f.cwd = path.join(folder(), "linked");
      git(f.d, "worktree", "add", "-qb", "linked", f.cwd);
    }, ({ gd, cwd }) => {
      const dir = path.join(gd, "worktrees", "linked"), other = repo();
      git(other, "branch", "linked");
      fs.writeFileSync(path.join(dir, "commondir"), path.join(other, ".git") + "\n");
      assert.ok(fs.statSync(path.join(cwd, ".git")).isFile());
    }],
    ["repository removed", QUESTIONS, noop, ({ gd }) => fs.renameSync(gd, `${gd}.away`), "memory", true],
    ["repository created below", [TOP, COMMON, HEAD], (f) => { f.cwd = path.join(f.d, "nested"); fs.mkdirSync(f.cwd); },
      ({ cwd }) => git(cwd, "init", "-q")],
    ["repository created above", [TOP, COMMON, HEAD, SUPER], (f) => { f.d = folder(); f.cwd = path.join(f.d, "sub"); fs.mkdirSync(f.cwd); },
      ({ d }) => git(d, "init", "-q")],
    ["parent repository and its index", [SUPER], (f) => {
      f.d = folder(); f.cwd = path.join(f.d, "sub"); fs.mkdirSync(f.cwd); git(f.cwd, "init", "-q");
      commit(f.cwd);
    }, ({ d, cwd }) => {
      const sha = git(cwd, ...HEAD);
      git(d, "init", "-q");
      git(d, "update-index", "--add", "--cacheinfo", `160000,${sha},sub`);
    }, "git", true],
    ["global config via HOME", [REMOTE], noop, ({ env }) => fs.writeFileSync(path.join(env.HOME!, ".gitconfig"), '[remote "side"]\nurl = ../side\n'), "memory", true],
    ["global config via XDG_CONFIG_HOME", [REMOTE], ({ env }) => { env.XDG_CONFIG_HOME = folder(); }, ({ env }) => {
      const dir = path.join(env.XDG_CONFIG_HOME!, "git"); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, "config"), '[remote "side"]\nurl = ../side\n');
    }, "memory", true],
    ["global config via GIT_CONFIG_GLOBAL", [REMOTE], ({ env }) => { env.GIT_CONFIG_GLOBAL = path.join(folder(), "cfg"); },
      ({ env }) => fs.writeFileSync(env.GIT_CONFIG_GLOBAL!, '[remote "side"]\nurl = ../side\n'), "memory", true],
    ["system config override", [REMOTE], noop, ({ env }) => {
      const file = path.join(folder(), "system"); fs.writeFileSync(file, '[remote "side"]\nurl = ../side\n');
      env.GIT_CONFIG_SYSTEM = file; delete env.GIT_CONFIG_NOSYSTEM;
    }, "git", true],
    ["safe.directory", [TOP], noop, ({ env }) => fs.writeFileSync(path.join(env.HOME!, ".gitconfig"), "[safe]\ndirectory = *\n"), "git"],
    ["config include", [REMOTE], noop, ({ gd }) => {
      fs.writeFileSync(path.join(gd, "included"), '[remote "side"]\nurl = ../side\n');
      fs.appendFileSync(path.join(gd, "config"), "[include]\n path = included\n");
    }, "git", true],
    ...(["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"] as const).map((key): Row => [key, [TOP, COMMON, HEAD], noop,
      ({ env }) => { const other = repo(); env[key] = key === "GIT_WORK_TREE" ? other : path.join(other, ".git"); }, "git"]),
    ["GIT_CEILING_DIRECTORIES", [TOP], (f) => { f.cwd = path.join(f.d, "sub"); fs.mkdirSync(f.cwd); },
      ({ d, env }) => { env.GIT_CEILING_DIRECTORIES = d; }, "git", true],
    ["GIT_CONFIG_COUNT and key/value", [REMOTE], noop, ({ env }) => {
      const index = Number(env.GIT_CONFIG_COUNT); env.GIT_CONFIG_COUNT = String(index + 1);
      env[`GIT_CONFIG_KEY_${index}`] = "remote.side.url"; env[`GIT_CONFIG_VALUE_${index}`] = "../side";
    }, "git", true],
    ["HOME changes", [REMOTE], noop, ({ env }) => {
      env.HOME = folder(); fs.writeFileSync(path.join(env.HOME, ".gitconfig"), '[remote "side"]\nurl = ../side\n');
    }, "memory", true],
  ];
  for (const [label, qs, setup, change, again = "memory", different = false] of rows) await t.test(label, () => {
    const d = repo(), f = { d, gd: path.join(d, ".git"), cwd: d, env: withEnv({ HOME: folder(), GIT_CONFIG_NOSYSTEM: "1" }) };
    setup(f);
    const before = qs.map((q) => { ask("git", f.cwd, q, f.env); return ask("memory", f.cwd, q, f.env); });
    change(f);
    for (const [i, q] of qs.entries()) {
      const now = ask("git", f.cwd, q, f.env);
      if (different) assert.notDeepEqual(now, before[i], q.join(" "));
      ask(again, f.cwd, q, f.env);
    }
  });
});

test("seven questions: non-plain files and directories pass through", async (t) => {
  const cases: [string, string[], "file" | "dir"][] = [
    [".git", TOP, "dir"], [".git/HEAD", HEAD, "file"], [".git/config", REMOTE, "file"],
    [".git/packed-refs", HEAD, "file"], [".git/refs/heads/main", HEAD, "file"],
    [".git/refs/heads", ORIGIN, "dir"], [".git/objects", TOP, "dir"],
  ];
  for (const [name, q, type] of cases) await t.test(name, (sub) => {
    const d = repo(), original = path.join(d, name), moved = path.join(folder(), "moved");
    if (name.endsWith("packed-refs")) git(d, "pack-refs", "--all");
    ask("git", d, q);
    ask("memory", d, q);
    fs.renameSync(original, moved);
    try { fs.symlinkSync(moved, original, type === "dir" && process.platform === "win32" ? "junction" : type); } catch (e) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      return sub.skip("cannot create this kind of link on this host");
    }
    never(d, q);
  });
});

test("seven questions: a repository with an unsearchable objects directory passes through", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const d = repo(), objects = path.join(d, ".git", "objects");
  ask("git", d, TOP);
  ask("memory", d, TOP);
  fs.chmodSync(objects, 0o600);
  try { never(d, TOP); } finally { fs.chmodSync(objects, 0o700); }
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
    const normal = ${JSON.stringify(HEAD)};
    const up = cwd + path.sep + "sub" + path.sep + "..";
    const moved = [["merge-base", "main", "HEAD"], ["merge-base", "--fork-point", "main", "HEAD"], ["-C", "", "rev-parse", "HEAD"]];
    const cases = [
      ...["a..b", "a...b", "^a", "a^", "a~1", "a@{1}", "a@{u}", ":path", "a:path", ":/text", "a^{commit}", "a^{tree}", "deadbe", "a-0-gdeadbe", "a//b", "a/.b", "a/b.lock"].map((name) => [["rev-parse", "--verify", name], opts]),
      ...[...moved, ["merge-base", "--fork-point", "a", "b"], ["rev-parse", "--since=yesterday"], ["rev-parse", "--unknown-test-flag", "HEAD"], ["foreman-no-such-topic"],
        ["-C", cwd, "-C", cwd, ...normal], ["-C", ".", ...normal], ["-C", cwd, ...normal], ["-c", "core.abbrev=7", ...normal],
        ["rev-parse", "HEAD"], ["rev-parse", "--verify", "HEAD"], ["rev-parse", "--verify", "MERGE_HEAD"],
        ["rev-parse", "--verify", "--quiet", "HEAD"], ["rev-parse", "-q", "--verify", "main"], ["rev-parse", "--verify", "f".repeat(40)],
        ["symbolic-ref", "--short", "-q", "HEAD"], ["-c", "core.quotepath=off", "symbolic-ref", "--quiet", "--short", "HEAD"],
        ["--no-optional-locks", "rev-parse", "--abbrev-ref", "HEAD"], ["--no-optional-locks", "rev-parse", "--symbolic-full-name", "HEAD"],
        ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "rev-parse", "HEAD"],
        ["-c", "core.quotepath=off", "rev-parse", "HEAD"], ["-c", "core.quotepath=off", "config", "--get", "branch.main.remote"],
        ["remote", "get-url", "origin"], ["config", "--get", "pf.unset"], ["worktree", "list", "--porcelain"],
        ["ls-files", "--error-unmatch", "--", ".workflow/permissions.json"], ["check-ignore", "-q", "--", ".workflow/permissions.json"],
        ["rev-parse", "--git-common-dir"], ["--no-optional-locks", "rev-parse", "--show-superproject-working-tree"],
        ["-c", "core.quotepath=off", "--no-optional-locks", "rev-parse", "--show-toplevel"]].map((args) => [args, opts]),
      ...[["remote", "-v"], ["status", "--short"], ["worktree", "list", "--verbose"], ["worktree", "list", "--porcelain"],
        ["ls-files", "--error-unmatch", "--", ".workflow/permissions.json"], ["check-ignore", "-q", "--", ".workflow/permissions.json"],
        ["rev-parse", "HEAD"], ["symbolic-ref", "--short", "-q", "HEAD"]].map((args) => [args, { cwd: outside }]),
      ...[Buffer.from(cwd), pathToFileURL(cwd), path.basename(cwd), up, cwd + path.sep + ".", cwd + path.sep + path.sep + "sub"].map((cwd) => [normal, { cwd }]),
      ...[{ HOME: up }, { HOME: "relative" }, { XDG_CONFIG_HOME: up }, { USERPROFILE: "relative" }, { HOMEDRIVE: "relative", HOMEPATH: "home" },
        { GIT_CONFIG_GLOBAL: "relative" }, { GIT_CONFIG_GLOBAL: "" }, { GIT_NO_REPLACE_OBJECTS: "1" }, ...[up, "."].map((dir) => ({ PATH: dir + path.delimiter + process.env.PATH }))]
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
      if (moved.includes(args)) {
        const real = spawnSync("git", args, { ...options, input: "" });
        for (const r of [first, second]) assert.deepEqual([r.status, r.stdout, r.stderr], [real.status, real.stdout, real.stderr]);
      }
    }
    spawnSync("git", normal, opts);
    spawnSync("git", normal, opts);
    assert.equal(hits, 1, "the fixture itself must allow a hit");
    console.log(cases.length * 2 + moved.length + 1);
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
  const out = folder(), env = withEnv({ HOME: folder(), GIT_CONFIG_NOSYSTEM: "1" });
  const unlisted = [["worktree", "list", "--porcelain"], ["ls-files", "--error-unmatch", "--", ".workflow/permissions.json"],
    ["check-ignore", "-q", "--", ".workflow/permissions.json"]];
  for (const args of QUESTIONS) for (const source of ["git", "memory"] as const) assert.equal(ask(source, out, args, env).status, 128);
  for (const args of unlisted) for (let i = 0; i < 2; i++) assert.equal(ask("git", out, args, env).status, 128);
  git(out, "init", "-q");
  ask("git", out, HEAD, env); // --verify HEAD still fails on an unborn branch
  for (const args of [...QUESTIONS.filter((q) => q !== HEAD), ...unlisted]) assert.notEqual(ask("git", out, args, env).status, 128);
});

test("positive list: layout, ref, remote and config shapes with -C always reach git", () => {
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
  const before = qs.map((args) => { ask("git", start, args); return ask("git", start, args); });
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
    ask("git", start, args);
  }
});

test("positive list: only the observed prefix and flag combinations hit inside a repository", () => {
  const d = repo();
  for (const q of [...QUESTIONS, ["rev-parse", "-q", "--verify", "HEAD"], ["-c", "core.quotepath=off", "rev-parse", "--git-common-dir"],
    ["-c", "core.quotepath=off", ...TOP], ["--no-optional-locks", ...TOP]]) {
    ask("git", d, q);
    ask("memory", d, q);
  }
});
