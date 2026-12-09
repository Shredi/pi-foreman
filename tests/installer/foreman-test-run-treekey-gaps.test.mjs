// treeKey second round: equal keys mean equal code the suite can read; what the key cannot vouch for gives "" (never reused).
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { treeKey } = await import(pathToFileURL(path.join(ROOT, "scripts", "foreman_test_run.mjs")).href);

const dirs = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-tkgap-")));
  dirs.push(d);
  return d;
};
test.after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const git = (cwd, ...a) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const w = (...p) => fs.writeFileSync(path.join(...p.slice(0, -1)), p[p.length - 1]);
function repo(files = { "lib.js": "1;\n" }) {
  const top = path.join(tmp(), "a");
  fs.mkdirSync(top);
  git(top, "init", "-q", "-b", "main");
  for (const [n, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(top, n)), { recursive: true });
    fs.writeFileSync(path.join(top, n), c);
  }
  git(top, "add", "-A");
  git(top, "commit", "-q", "-m", "one");
  return top;
}
function srcRepo(name, files) {
  const src = path.join(tmp(), name);
  fs.mkdirSync(src);
  git(src, "init", "-q", "-b", "main");
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(src, n), c);
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "x");
  return src;
}
const worktree = (top) => {
  const wt = path.join(tmp(), "wt");
  git(top, "worktree", "add", "-q", "--detach", wt);
  return fs.realpathSync(wt);
};

test("control: an unchanged checkout keeps its key, and a linked worktree shares it", () => {
  const a = repo();
  assert.match(treeKey(a), /^[0-9a-f]{40}$/);
  assert.equal(treeKey(a), treeKey(a));
  assert.equal(treeKey(worktree(a)), treeKey(a));
});

test("part 1: an untracked embedded repository gives an empty key", () => {
  const a = repo();
  const n = path.join(a, "nested");
  fs.mkdirSync(n);
  git(n, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(n, "x.js"), "1;\n");
  assert.equal(treeKey(a), "");
});

test("part 2: an uninitialised submodule folder with files gives an empty key; empty or missing keeps it", () => {
  const src = srcRepo("dep-src", { "dep.js": "1;\n" });
  const a = repo();
  git(a, "submodule", "add", "-q", src, "dep");
  git(a, "commit", "-q", "-m", "add dep");
  const b = worktree(a);
  assert.match(treeKey(b), /^[0-9a-f]{40}$/, "empty folder keeps the key");
  fs.rmSync(path.join(b, "dep"), { recursive: true });
  assert.match(treeKey(b), /^[0-9a-f]{40}$/, "missing folder keeps the key");
  fs.mkdirSync(path.join(b, "dep"));
  fs.writeFileSync(path.join(b, "dep", "dep.js"), "throw 1;\n");
  assert.equal(treeKey(b), "");
});

test("part 3: an untracked file that cannot be read gives an empty key", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const a = repo();
  const f = path.join(a, "secret.js");
  fs.writeFileSync(f, "1;\n");
  assert.match(treeKey(a), /^[0-9a-f]{40}$/);
  fs.chmodSync(f, 0);
  try {
    assert.equal(treeKey(a), "");
  } finally {
    fs.chmodSync(f, 0o644);
  }
});

test("part 4: one file with NUL bytes and two files give different keys", () => {
  const a = repo();
  fs.writeFileSync(path.join(a, "u"), Buffer.from("x\0v\0", "binary"));
  const k1 = treeKey(a);
  assert.ok(k1);
  fs.writeFileSync(path.join(a, "u"), "x");
  fs.writeFileSync(path.join(a, "v"), "");
  assert.notEqual(treeKey(a), k1);
});

test("part 5: a textconv filter cannot hide a change", () => {
  const a = repo({ "lib.js": "1;\n", ".gitattributes": "*.js diff=hide\n" });
  git(a, "config", "diff.hide.textconv", "true");
  assert.equal(git(a, "diff", "HEAD").trim(), "", "setup: textconv hides the diff");
  const k1 = treeKey(a);
  fs.writeFileSync(path.join(a, "lib.js"), "throw 1;\n");
  assert.notEqual(treeKey(a), k1);
});

test("part 5: an external diff driver cannot hide a change", () => {
  const a = repo();
  git(a, "config", "diff.external", "true");
  const k1 = treeKey(a);
  fs.writeFileSync(path.join(a, "lib.js"), "throw 1;\n");
  assert.notEqual(treeKey(a), k1);
});

test("part 5: a textconv filter in a submodule cannot hide a change", () => {
  const src = srcRepo("dep-src", { "dep.js": "1;\n" });
  const a = repo();
  git(a, "submodule", "add", "-q", src, "dep");
  git(a, "commit", "-q", "-m", "add dep");
  const d = path.join(a, "dep");
  const attr = path.resolve(d, git(d, "rev-parse", "--git-path", "info/attributes").trim());
  fs.mkdirSync(path.dirname(attr), { recursive: true });
  fs.writeFileSync(attr, "*.js diff=hide\n");
  git(d, "config", "diff.hide.textconv", "true");
  const k1 = treeKey(a);
  assert.ok(k1);
  fs.writeFileSync(path.join(d, "dep.js"), "throw 1;\n");
  assert.equal(git(d, "diff", "HEAD").trim(), "", "setup: textconv hides the diff");
  assert.notEqual(treeKey(a), k1);
});

test("part 6: a submodule path like 'a (b)' next to a folder 'a' hashes the right folder", () => {
  const src = srcRepo("dep-src", { "dep.js": "1;\n" });
  const a = repo({ "a/keep.js": "1;\n" });
  git(a, "submodule", "add", "-q", src, "a (b)");
  git(a, "commit", "-q", "-m", "add dep");
  const k1 = treeKey(a);
  assert.match(k1, /^[0-9a-f]{40}$/);
  fs.writeFileSync(path.join(a, "a (b)", "new.js"), "throw 1;\n");
  assert.notEqual(treeKey(a), k1, "untracked file in the submodule");
  const k2 = treeKey(a);
  fs.writeFileSync(path.join(a, "a (b)", "dep.js"), "throw 1;\n");
  assert.notEqual(treeKey(a), k2, "edit in the submodule");
});

test("part 6: a nested submodule is covered; initialised or not, commit and dirty state change the key", () => {
  const inner = srcRepo("inner-src", { "in.js": "1;\n" });
  const mid = srcRepo("mid-src", { "mid.js": "1;\n" });
  git(mid, "submodule", "add", "-q", inner, "inner");
  git(mid, "commit", "-q", "-m", "add inner");
  const a = repo();
  git(a, "submodule", "add", "-q", mid, "mid");
  git(a, "submodule", "update", "-q", "--init", "--recursive");
  git(a, "commit", "-q", "-m", "add mid");
  const k0 = treeKey(a);
  assert.match(k0, /^[0-9a-f]{40}$/);
  const deep = path.join(a, "mid", "inner");
  fs.writeFileSync(path.join(deep, "in.js"), "throw 1;\n");
  const k1 = treeKey(a);
  assert.notEqual(k1, k0, "edit in the nested submodule");
  git(deep, "commit", "-q", "-am", "bump");
  const k2 = treeKey(a);
  assert.notEqual(k2, k1, "commit in the nested submodule");
  fs.writeFileSync(path.join(deep, "extra.js"), "1;\n");
  assert.notEqual(treeKey(a), k2, "untracked file in the nested submodule");
  // not initialised: a worktree without the checkout keeps a key, and differs from the initialised one
  const b = worktree(a);
  assert.match(treeKey(b), /^[0-9a-f]{40}$/);
  assert.notEqual(treeKey(b), treeKey(a));
});

test("an untracked symlink and an untracked file that holds `l<target>` give different keys", (t) => {
  const a = repo();
  try {
    fs.symlinkSync("../x", path.join(a, "cfg"));
  } catch {
    t.skip("symlinks cannot be made here");
    return;
  }
  const withLink = treeKey(a);
  fs.rmSync(path.join(a, "cfg"));
  fs.writeFileSync(path.join(a, "cfg"), "l../x");
  const withFile = treeKey(a);
  assert.match(withLink, /^[0-9a-f]{40}$/);
  assert.match(withFile, /^[0-9a-f]{40}$/);
  assert.notEqual(withLink, withFile);
});
