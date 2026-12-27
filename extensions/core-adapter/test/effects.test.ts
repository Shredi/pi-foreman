import { test, after } from "node:test";
import assert from "node:assert/strict";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { mkTestTmp } from "./_tmpbase.ts";
import { bashPath } from "./_bashpath.ts";
import { SAFE_CLASSES, classify, contained, effectCtx, handoffTarget, readRootsOf, segmentAlias } from "../effects.ts";
import type { EffectCtx } from "../effects.ts";
import { splitChain } from "../shellchain.ts";
import { posix, posixOnly } from "./_platform.ts";
import { mulberry32 } from "./_prng.ts";
import { longForm, nativeResolver } from "../pathnorm.ts";


const base = mkTestTmp("pf-effects-");
after(() => fs.rmSync(base, { recursive: true, force: true }));
const repo = path.join(base, "repo");
const scratch = path.join(base, "scratch");
for (const d of [repo, scratch, path.join(repo, ".git"), path.join(repo, "internal", "api"), path.join(repo, "src")]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(repo, "internal", "api", "websocket_hub_test.go"), "package api\n");
fs.writeFileSync(path.join(repo, "src", "main.go"), "package main\n");
fs.writeFileSync(path.join(repo, "f"), "x\n");
fs.writeFileSync(path.join(repo, "Cargo.toml"), "[package]\n");
fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "node --test", build: "tsc" } }));
fs.writeFileSync(path.join(repo, "Makefile"), "test-unit:\n\ttrue\ndeploy:\n\ttrue\n");
const ctx = (): EffectCtx => effectCtx(repo, [scratch]);
// the whole line passes when its effect class is one of the safe ones
const allow = (cmd: string): string | null => {
  const k = classify(cmd, ctx());
  return SAFE_CLASSES.includes(k) ? `effect-${k}` : null;
};

test("splitter: top-level operators and redirects; refuses substitutions, grouping, background, heredocs", () => {
  const c = splitChain("sed -n '1,40p' f; grep -n 'a|b' f | head -3 2>&1 >/dev/null || true && ls");
  assert.deepEqual(c?.ops, [";", "|", "||", "&&"]);
  assert.deepEqual(c?.segments[1].words, ["grep", "-n", "a|b", "f"]);
  assert.deepEqual(c?.segments[2].redirects, [{ op: "dup", fd: "2", target: "1" }, { op: ">", fd: null, target: "/dev/null" }]);
  assert.equal(c?.segments[2].text, "head -3");
  for (const bad of ["ls $(id)", "ls `id`", "(ls)", "{ ls; }", "ls &", "cat <<EOF", "ls\nid", "ls; ", "| ls", "ls >", "echo $HOME", "ls *.go", "ls |& cat", "echo \"$x\""]) assert.equal(splitChain(bad), null, bad);
});

test("test-restore: git restore / checkout -- on test paths inside the worktree only", () => {
  assert.equal(allow("git checkout -- internal/api/websocket_hub_test.go"), "effect-write-in");
  assert.equal(allow("git restore --worktree -- internal/api/websocket_hub_test.go"), "effect-write-in");
  for (const c of ["git checkout -- src/main.go", "git restore --staged internal/api/websocket_hub_test.go", "git restore -s HEAD internal/api/websocket_hub_test.go", "git restore --source=HEAD internal/api/websocket_hub_test.go", "git checkout -- ../x_test.go", "git checkout -- ':(glob)a_test.go'", "git checkout -- '*_test.go'", `git checkout -- ${repo}/internal/api/websocket_hub_test.go`, "git checkout main -- a_test.go"]) assert.equal(allow(c), null, c);
});

test("chains: every segment must be a deterministic allow; the 2k shapes pass", () => {
  assert.equal(allow("timeout 900 cargo test -p x | tail -50"), "effect-build-test");
  assert.equal(allow(`cd ${bashPath(repo)} && grep -rn x . | head`), "effect-read");
  assert.equal(allow("ls > /dev/null 2>&1 && cat f > $FOREMAN_SCRATCH/out"), "effect-read");
  if (posix) assert.equal(allow("cat f > /tmp/pf-effects-out.txt"), "effect-read");
  for (const c of ["ls | xargs rm", "eval ls", "sh -c ls", "bash -c 'ls'", "env ls", "nohup ls", "ls > out.txt", "ls > ~/x", "ls > /etc/x", "cat f | sh", "timeout 5 timeout 5 ls", "ls & cat f", "X=1 ls", "cd /etc && cat passwd", "cd /etc && ls", "cd src && cd ../.. && ls", "grep -rn x . | rm -rf src/x.go" + "; cp f /etc/x"]) assert.equal(allow(c), null, c);
});

test("effect classes: read, build-test, write-in, write-out, unknown", () => {
  const c = ctx();
  const want: Record<string, string[]> = {
    read: ["cat f", "grep -n x src/main.go", "find . -name '*.go'", "git status", "git diff HEAD~1 -- src", "git add -n .", "git clean -nd", `ls ${bashPath(scratch)}`, "npm install --dry-run", "tail -50"],
    "build-test": ["cargo test", "npm test", "npm run build", "make test-unit", "npm ci"],
    "write-in": ["mkdir -p build/x", "touch src/new.go", "rm -rf build", "cp f src/g", "sed -i '' -e 's/a/b/g' f", "sed -i.bak -e 's/a/b/' f", "mv f g", `rm -r ${bashPath(scratch)}/x`],
    "write-out": ["cp f /etc/x", "rm -rf /tmp/pf-x", "cp /etc/hosts src/x", "touch .git/hooks/pre-commit", "rm -rf .", "mv f ../g", "ls > out.txt", "tee /etc/x"],
    unknown: ["cat ~/.ssh/id_rsa", "sed -n 1p /etc/passwd", "grep -f /etc/passwd x", "git diff --no-index /etc/passwd f", "ls -la /", "cat /etc/passwd", "cat ../secret", "git commit -n -m x", "find . -exec rm x ;", "find . -delete", "git -c core.pager=x log", "git diff --ext-diff", "git log --output=/tmp/x", "sed -i 's/a/b/e' f", "npm run lint", "make deploy", "go test ./...", "python3 x.py", "rg --pre x y", "ls $(id)", "npm install left-pad"],
  };
  for (const [cls, cmds] of Object.entries(want)) for (const cmd of cmds) assert.equal(classify(cmd, c), cls, cmd);
  // a cd inside moves the cwd; outside, later relative paths are outside too
  assert.equal(classify("cd src && cat main.go", c), "read");
  assert.equal(classify("cd /etc && cat passwd", c), "unknown");
  // build-test runs from the worktree root only
  assert.equal(classify("cd src && cargo test", c), "unknown");
  // outside a repository nothing is the worktree
  assert.equal(classify("cat f", effectCtx(base)), "unknown");
});

test("security review: cd with an option, `-` or no operand leaves the cwd unknown (B1)", () => {
  for (const cmd of ["cd -- && sed -i '1s/^/X/' .zshrc", "cd -P && cp /tmp/k .ssh/authorized_keys", "cd -L && tee -a .bashrc", "cd - && cat .aws/credentials", "cd src && cd -- && rm .zshrc", "cd && cat .profile", "cd ~ && cat .profile", "cd -P && npm test"]) {
    assert.equal(classify(cmd, ctx()), "unknown", cmd);
    assert.equal(allow(cmd), null, cmd);
  }
});

test("security review: a git dry run -n that a value-taking option swallows is not a read (M1)", () => {
  for (const cmd of ["git clean -fdx -e -n", "git clean -ffdx -e -n", "git clean -fdx -en", "git clean -fdx --exclude -n", "git clean -fdx --exc -n", "git clean -fdx -- -n", "git add --chmod -n x"]) assert.equal(classify(cmd, ctx()), "unknown", cmd);
  assert.equal(classify("git clean -n -e build", ctx()), "unknown");
  assert.equal(classify("git clean -nd -- src", ctx()), "read");
});

test("security review: build-test options that write or name a program are refused (M2, m4)", () => {
  for (const cmd of ["go build -o .git/hooks/pre-commit .", "pytest --basetemp=.", "pytest --basetemp=/tmp", "python3 -m pytest --basetemp=src", "cargo build --target-dir=.git/x", "pytest --junitxml=.git/hooks/pre-commit", "cargo test --manifest-path ../x/Cargo.toml", "npm test --prefix /x", "npm test --script-shell=evil.sh", "go test -exec=./evil .", "pytest -p evil", "cargo test --config x", "npm run build -- --out-dir=/x"]) {
    assert.equal(classify(cmd, ctx()), "unknown", cmd);
    assert.equal(allow(cmd), null, cmd);
  }
  assert.equal(classify("cargo test -p core --release", ctx()), "build-test");
  for (const cmd of ["rg --hostname-bin=x y", "grep --foo-command=x y f", "make -C /x test-unit", "make -f /x/Makefile -n"]) assert.equal(classify(cmd, ctx()), "unknown", cmd);
});

test("security review: a chain may not use what an earlier segment copied or wrote; recursive cp only from the worktree (M3)", () => {
  for (const cmd of ["cp -R /tmp/pkg ./vendor && cat vendor/link", "cp -r src build && cat build/main.go", "cp f src/g && rm -rf src/g/x", `ls > ${bashPath(scratch)}/o && cat ${bashPath(scratch)}/o/x`]) {
    assert.notEqual(classify(cmd, ctx()), "read", cmd);
    assert.notEqual(classify(cmd, ctx()), "write-in", cmd);
    assert.equal(allow(cmd), null, cmd);
  }
  assert.equal(classify("cp -R /tmp/pkg vendor", ctx()), "write-out");
  assert.equal(classify(`cp -a ${bashPath(scratch)}/x src/x`, ctx()), "write-out");
  assert.equal(classify("cp -R src build", ctx()), "write-in");
  assert.equal(classify("mkdir -p out && touch out/x && cat f", ctx()), "write-in");
});

test("security review: ~ after = or :, npm publish/pack dry runs, diff -r (m2, m5, m6)", () => {
  for (const cmd of ["cat a=~/.ssh/id_rsa", "grep --file=~/x y f", "make test-unit X=~/y", "npm publish --dry-run", "npm pack --dry-run", "diff -r src /tmp", "diff --recursive src f", "diff -ru src f"]) assert.equal(classify(cmd, ctx()), "unknown", cmd);
  assert.equal(classify("diff -u f src/main.go", ctx()), "read");
});

test("security review 4: /tmp counts for writes only; a read under /tmp goes to the review", { skip: posixOnly }, () => {
  for (const cmd of ["cat /tmp/krb5cc_1000", "find /tmp -name krb5cc_*", "cp /tmp/krb5cc_1000 g"]) assert.ok(!["read", "write-in"].includes(classify(cmd, ctx())), cmd);
  assert.equal(classify("cat /tmp/krb5cc_1000", ctx()), "unknown");
  assert.equal(classify("cargo test > /tmp/out.txt", ctx()), "build-test");
});

test("security review: win32 .git aliases (8.3 short name, trailing dot or space, realpath) are not writable (m1)", () => {
  const real = (p: string): string => p.replace(/\\git~1(?=\\|$)/i, "\\.git");
  const w: EffectCtx = { cwd: "C:\\w", root: "C:\\w", platform: "win32", realpath: real, exists: (p) => /^c:\\w(\\(src|git~1|\.git))?$/i.test(p), readFile: () => null };
  for (const cmd of ["rm -rf GIT~1", "touch GIT~1/hooks/pre-commit", "rm -rf .git.", "touch '.git /config'", "rm -rf src/x~1"]) assert.equal(classify(cmd, w), "write-out", cmd);
  assert.equal(classify("touch src/x.ts", w), "write-in");
});

test("readRoots: reads (only) inside a configured root; no symlink out, no relative or empty root", () => {
  const other = path.join(base, "other");
  fs.mkdirSync(path.join(other, "lib"), { recursive: true });
  fs.writeFileSync(path.join(other, "lib", "a.ts"), "x\n");
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "s"), "x\n");
  const c = effectCtx(repo, [scratch], process.platform, [other, "", "rel/dir", path.join(base, "missing")]);
  assert.deepEqual(c.readRoots, [fs.realpathSync.native(other)]);
  const inRoot = path.join(fs.realpathSync.native(other), "lib", "a.ts");
  assert.equal(classify(`cat ${bashPath(inRoot)}`, c), "read");
  assert.equal(classify(`cat ${bashPath(path.join(outside, "s"))}`, c), "unknown");
  assert.equal(classify(`touch ${bashPath(path.join(fs.realpathSync.native(other), "lib", "b.ts"))}`, c), "write-out");
  if (posix) {
    fs.symlinkSync(outside, path.join(other, "out-link"));
    assert.equal(classify(`cat ${path.join(fs.realpathSync.native(other), "out-link", "s")}`, c), "unknown");
  }
});

test("effect classes: a symlink inside the worktree cannot lead out", { skip: posixOnly }, () => {
  fs.symlinkSync("/etc", path.join(repo, "etc-link"));
  assert.equal(classify("cat etc-link/passwd", ctx()), "unknown");
  assert.equal(classify("touch etc-link/x", ctx()), "write-out");
});

test("effect classes: win32 paths (drive letters, case, drive-relative)", () => {
  const w: EffectCtx = { cwd: "C:\\w", root: "C:\\w", platform: "win32", realpath: (p) => p, exists: (p) => /^c:\\w(\\|$)/i.test(p), readFile: () => null };
  assert.equal(classify("cat src/a.ts", w), "read");
  assert.equal(classify("cat c:/W/src/a.ts", w), "read");
  for (const cmd of ["cat C:/Windows/win.ini", "cat C:foo", "cat D:/w/a", "cat /etc/passwd"]) assert.equal(classify(cmd, w), "unknown", cmd);
  assert.equal(classify("touch src/x.ts", w), "write-in");
  assert.equal(classify("touch .GIT/config", w), "write-out");
});

test("security review 2: sed -i only in shapes GNU and BSD sed read alike, on existing regular files (B1)", () => {
  // BSD takes the word after a bare -i as the backup suffix and the next word as the script
  for (const cmd of ["sed -i 's,a,b,' 'w x' f", "sed -i -e 's/a/b/' f", "sed -i '' 's/a/b/' f", "sed -i '' -e 's/a/b/' f -e 's/c/d/'", "sed -i '' -e 's/a/b/' missing", "sed -i '' -e 's/a/b/w x' f", "sed -i '' -e 's/a/b/' 'f g'", "sed -n p f -e /x/p"]) {
    assert.equal(classify(cmd, ctx()), "unknown", cmd);
    assert.equal(allow(cmd), null, cmd);
  }
  if (posix) {
    fs.symlinkSync("f", path.join(repo, "f-link"));
    assert.equal(classify("sed -i '' -e 's/a/b/' f-link", ctx()), "unknown");
  }
  assert.equal(allow("sed -i '' -e 's/a/b/' f"), "effect-write-in");
});

test("security review 2: lowercase cp -r (BSD follows symlinks) is not write-in (MAJOR-1)", () => {
  for (const cmd of ["cp -r src v", "cp -rp src /tmp/pf-x", "cp -r src build"]) assert.equal(classify(cmd, ctx()), "unknown", cmd);
  assert.equal(classify("cp -a src v", ctx()), "write-in");
});

test("security review 2: cp sources are reads ((a))", { skip: posixOnly }, () => {
  const outside = path.join(base, "outside-cs");
  fs.mkdirSync(outside, { recursive: true });
  assert.equal(allow(`cp -R ${outside} $FOREMAN_SCRATCH/v`), null);
  assert.equal(allow(`cp -r src $FOREMAN_SCRATCH/v`), null);
  assert.equal(allow(`cp -R src $FOREMAN_SCRATCH/v && cat $FOREMAN_SCRATCH/v/main.go`), null);
});

test("security review 2: build tools after a cd away from the root, cargo publish, make -n/--eval, go vet -vettool ((b)-(d), m-d)", () => {
  for (const cmd of ["cd /x && npm test", "cd /x && timeout 60 npm test", "cd src && make test-unit", "cargo publish --dry-run", "make -n --eval=x test-unit", "make -E x test-unit", "go vet -vettool=./x ."]) {
    assert.equal(classify(cmd, ctx()), "unknown", cmd);
    assert.equal(allow(cmd), null, cmd);
  }
  assert.notEqual(classify("make -n deploy", ctx()), "read");
  assert.equal(classify("make -n test-unit", ctx()), "read");
  assert.equal(classify("cd src && cd .. && npm test", ctx()), "unknown");
});

test("security review 2: readRoots drops filesystem roots, UNC share roots and the home dir itself (m-a)", () => {
  const id = (p: string): string => p;
  assert.deepEqual(readRootsOf(["/", "~", "/u/me", "/u/me/", "/u/me/src"], "linux", id, "/u/me"), ["/u/me/src"]);
  assert.deepEqual(readRootsOf(["C:\\", "d:/", "\\\\srv\\share", "\\\\srv\\share\\", "%USERPROFILE%", "D:\\H\\ME", "\\\\srv\\share\\lib"], "win32", id, "D:\\h\\me"), ["\\\\srv\\share\\lib"]);
});

test("security review 3: cp/mv into an existing dir checks the written dest/<name>; no symlink destination (B1)", { skip: posixOnly }, () => {
  const outside = path.join(base, "outside-b1");
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(path.join(repo, "d3"));
  fs.symlinkSync(path.join(outside, "t"), path.join(repo, "d3", "f")); // a committed `d3/f -> outside`
  fs.symlinkSync("f", path.join(repo, "f-in-link")); // a symlink that stays inside
  for (const cmd of ["cp f d3", "cp f d3/", "cp -p f d3", "cp -f f d3", "mv f d3", "cp f d3/f", "cp src/main.go f-in-link"]) {
    assert.equal(classify(cmd, ctx()), "write-out", cmd);
    assert.equal(allow(cmd), null, cmd);
  }
  for (const cmd of ["cp -R src/main.go d3", "cp -a f src"]) assert.equal(classify(cmd, ctx()), "unknown", cmd);
  assert.equal(classify("cp f src", ctx()), "write-in");
});

test("security review 3: tmp-scratch cp sources are contained reads, a tree from the worktree only (M1)", { skip: posixOnly }, () => {
  const outside = path.join(base, "outside-m1");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "id_ed25519"), "x\n");
  for (const cmd of ["cp -R ~/.ssh /tmp/pf-m1-x", `cp -R ${outside} /tmp/pf-m1-x`, `cp ${outside}/id_ed25519 /tmp/pf-m1-x`, "cp /etc/hosts /tmp/pf-m1-x"]) assert.equal(allow(cmd), null, cmd);
});

test("security review 3: make -n takes an exact option list (no abbreviated long options) (m-d)", () => {
  for (const cmd of ["make -n --eva='test-unit: ; +touch /tmp/pwn' test-unit", "make -n --dir=/tmp test-unit", "make -n --direct=/tmp test-unit", "make -n --fil=x test-unit", "make -n --makef=x test-unit", "make -n --include-dir=x test-unit", "make -n -w test-unit"]) {
    assert.equal(classify(cmd, ctx()), "unknown", cmd);
    assert.equal(allow(cmd), null, cmd);
  }
  assert.equal(classify("make -n -s -k -j4 test-unit", ctx()), "read");
  assert.equal(classify("make --dry-run test-unit", ctx()), "read");
});

// A resolver wrapper keeps the original walk for the base as well.
const oldReal = (p: string): string | null => nativeResolver(p);
function oldEffectWalk(start: string, tail: string[]): { full: string; missing: boolean } | null {
  for (let e = start; ; e = path.dirname(e)) {
    try {
      fs.lstatSync(e);
    } catch {
      if (path.dirname(e) === e) return null;
      tail.unshift(path.basename(e));
      continue;
    }
    const r = oldReal(e);
    return r ? { full: path.join(r, ...tail), missing: tail.length > 0 } : null;
  }
}

function oldEffectSpelling(abs: string): string | null {
  const start = posix ? path.dirname(abs) : abs;
  return oldEffectWalk(start, start === abs ? [] : [path.basename(abs)])?.full ?? null;
}

function oldEffectContained(allowed: string, abs: string, write: boolean, link: boolean): boolean {
  const fold = (s: string): string => posix ? s : s.toLowerCase();
  const under = (root: string, p: string, strict: boolean): boolean => {
    const rel = path.relative(fold(root), fold(p));
    return rel === "" ? !strict : rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const gitPart = (root: string, p: string): boolean => path.relative(root, p).split(/[\\/]/).some((part) => segmentAlias(process.platform, ".git", part));
  const alt = oldEffectSpelling(abs);
  const [base, p] = under(allowed, abs, write) ? [allowed, abs] : [longForm(process.platform, allowed, oldReal), alt];
  if (p === null || !under(base, p, write) || (write && gitPart(base, p))) return false;
  const start = link ? path.dirname(p) : p;
  if (link && start === p) return false;
  const walked = oldEffectWalk(start, []);
  const root = longForm(process.platform, base, oldReal);
  return !!walked && !(write && gitPart(root, walked.full)) && under(root, walked.full, write && !walked.missing && !link);
}

test("effects containment and spelling equal the old disk walk for seeded paths", () => {
  const allowed = path.join(base, "Walk");
  const outside = path.join(base, "apart");
  const late = "d/".repeat(12);
  fs.mkdirSync(outside);
  const linkType = posix ? "dir" : "junction";
  for (const prefix of ["", late]) {
    const at = path.join(base, prefix);
    const closed = path.join(at, "Walk", "closed");
    fs.mkdirSync(path.join(at, "Walk", "dir"), { recursive: true });
    fs.mkdirSync(path.join(closed, "child"), { recursive: true });
    fs.symlinkSync(allowed, path.join(at, "alias"), linkType);
    fs.symlinkSync(outside, path.join(at, "Walk", "escape"), linkType);
    fs.symlinkSync(path.join(allowed, "missing"), path.join(at, "Walk", "dangling"), linkType);
    if (posix) fs.chmodSync(closed, 0);
  }
  const rand = mulberry32(552);
  const prefixes = ["Walk", "walk", "Walk/dir", "Walk/closed/child", "Walk/escape", "Walk/dangling", "alias", "absent"];
  const suffixes = ["leaf", "dir", "Dir", ".git", "missing", ".", "child", "closed", "dangling"];
  const depth = (p: string): number => p.slice(path.parse(p).root.length).split(/[\\/]+/).filter(Boolean).length;
  try {
    for (const prefix of ["", late]) for (const n of [31, 32, 33, 72]) for (let i = 0; i < 35; i++) {
      const start = path.join(base, prefix, prefixes[i % prefixes.length]);
      const rest = Array.from({ length: Math.floor(rand() * 5) }, () => suffixes[Math.floor(rand() * suffixes.length)]);
      const fill = Array<string>(n + Number(posix) - depth(start) - rest.filter((p) => p !== ".").length).fill("x");
      const word = start + path.sep + (i % 3 ? [...fill, ...rest] : [...rest, ...fill]).join(path.sep) + (i % 4 ? "" : path.sep);
      const p = path.resolve(word);
      const root = i % 2 ? path.join(base, prefix, "Walk") : path.join(base, prefix, "absent");
      const c: EffectCtx = { root, cwd: allowed, noTmp: true };
      let spelling: string | null = null;
      handoffTarget({ ...c, handoffWrite: (_, real) => { spelling = real; return true; } }, allowed, word);
      assert.equal(spelling, oldEffectSpelling(p) ?? p, word);
      for (const write of [true, false]) for (const link of [true, false]) {
        assert.equal(contained(c, allowed, word, write, undefined, link), oldEffectContained(root, p, write, link), `${word}; write=${write}, link=${link}`);
      }
      if (i === 0) for (const withParent of [`${start}${path.sep}..${path.sep}${fill.join(path.sep)}`, `${word}${path.sep}..`]) {
        assert.equal(contained(c, allowed, withParent, false), false);
      }
    }
    const missing = path.join(allowed, "missing");
    const orig = fs.lstatSync;
    const looked: string[] = [];
    const cjs = nodeFs as { lstatSync: unknown };
    cjs.lstatSync = (...args: Parameters<typeof orig>) => { looked.push(String(args[0])); return orig(...args); };
    syncBuiltinESMExports();
    try {
      for (const n of [31, 32, 33, 72]) {
        const p = path.join(missing, ...Array<string>(n - depth(missing)).fill("x"));
        const word = posix ? path.join(p, "leaf") : p;
        looked.length = 0;
        const c: EffectCtx = { root: allowed, cwd: allowed };
        handoffTarget({ ...c, handoffWrite: () => true }, allowed, word);
        assert.equal(looked.includes(p), n <= 32, "realSpelling starts low only on the shallow path");
        looked.length = 0;
        assert.ok(contained(c, allowed, p, false));
        assert.equal(looked.includes(p), n <= 32, "realInside starts low only on the shallow path");
      }
    } finally {
      cjs.lstatSync = orig;
      syncBuiltinESMExports();
    }
  } finally {
    if (posix) for (const prefix of ["", late]) fs.chmodSync(path.join(base, prefix, "Walk", "closed"), 0o700);
  }
});

test("effects keep the original containment of a macOS named fork", { skip: process.platform !== "darwin" }, (t) => {
  const dir = path.join(repo, ...Array<string>(40).fill("x"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "forked");
  const fork = `${file}/..namedfork/rsrc`;
  fs.writeFileSync(file, "data");
  try {
    fs.writeFileSync(fork, "fork");
  } catch {
    t.skip("the test volume does not support resource forks");
    return;
  }
  assert.ok(fs.lstatSync(fork).isFile());
  assert.throws(() => fs.lstatSync(path.dirname(fork)), { code: "ENOTDIR" });
  assert.equal(contained({ cwd: repo, root: repo }, repo, fork, false), oldEffectContained(repo, fork, false, false));
});

test("effects retain the old walk with an injected existence check", () => {
  const leaf = path.join(repo, "not-created", "file");
  const c: EffectCtx = { cwd: repo, root: repo, exists: (p) => p === leaf };
  assert.equal(contained(c, repo, leaf, false), false);
});

test("security review 3: readRoots drops the home dir's ancestors, raw and realpath, case-folded on darwin (m-a)", () => {
  const real = (p: string): string => (p.startsWith("/u/me") ? "/private" + p : p);
  assert.deepEqual(readRootsOf(["/u", "~/..", "/U", "/private", "/u/me/src"], "darwin", real, "/u/me"), ["/private/u/me/src"]);
  assert.deepEqual(readRootsOf(["D:\\Home", "d:\\home\\ME\\..", "D:\\Home\\me\\src"], "win32", (p) => p, "D:\\Home\\me"), ["D:\\Home\\me\\src"]);
});
