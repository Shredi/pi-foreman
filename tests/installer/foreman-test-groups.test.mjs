// scripts/foreman_test_groups.mjs: the group map reader, the pattern matcher, the selection record, the writer with rotation, the base-branch rule.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MOD = pathToFileURL(path.join(ROOT, "scripts", "foreman_test_groups.mjs")).href;
const G = await import(MOD);

const dirs = [];
function tmp() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-test-groups-")));
  dirs.push(d);
  return d;
}
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const good = (extra = {}) => JSON.stringify({ version: 1, groups: [{ name: "unit", command: "npm test", inputs: ["src/**", "test/**"] }, { name: "docs", command: "npm run docs", inputs: ["docs"] }], selectAll: ["package.json", ".github/workflows/**"], ...extra });

test("parseMap: a valid map parses; unknown keys are ignored", () => {
  const r = G.parseMap(good({ extra: 1 }));
  assert.equal(r.error, undefined);
  assert.deepEqual(r.map.groups.map((g) => g.name), ["unit", "docs"]);
  assert.deepEqual(r.map.selectAll, ["package.json", ".github/workflows/**"]);
  assert.deepEqual(G.parseMap(JSON.stringify({ version: 1, groups: [{ name: "a", command: "x", inputs: ["a"] }] })).map.selectAll, []);
});

test("parseMap: every malformed case gives a reason", () => {
  const g = (o) => JSON.stringify({ version: 1, groups: [{ name: "a", command: "x", inputs: ["a"] }], ...o });
  const cases = {
    "not JSON": "{nope",
    "an array": "[]",
    "a string": '"x"',
    "null": "null",
    "version 2": g({ version: 2 }),
    "no version": JSON.stringify({ groups: [{ name: "a", command: "x", inputs: ["a"] }] }),
    "groups missing": JSON.stringify({ version: 1 }),
    "groups empty": g({ groups: [] }),
    "groups not an array": g({ groups: {} }),
    "group not an object": g({ groups: ["a"] }),
    "name with a space": g({ groups: [{ name: "a b", command: "x", inputs: ["a"] }] }),
    "name empty": g({ groups: [{ name: "", command: "x", inputs: ["a"] }] }),
    "name 65 chars": g({ groups: [{ name: "a".repeat(65), command: "x", inputs: ["a"] }] }),
    "duplicate name": g({ groups: [{ name: "a", command: "x", inputs: ["a"] }, { name: "a", command: "y", inputs: ["b"] }] }),
    "command empty": g({ groups: [{ name: "a", command: "  ", inputs: ["a"] }] }),
    "command missing": g({ groups: [{ name: "a", inputs: ["a"] }] }),
    "inputs empty": g({ groups: [{ name: "a", command: "x", inputs: [] }] }),
    "inputs missing": g({ groups: [{ name: "a", command: "x" }] }),
    "input empty string": g({ groups: [{ name: "a", command: "x", inputs: [""] }] }),
    "input not a string": g({ groups: [{ name: "a", command: "x", inputs: [1] }] }),
    "input only ./": g({ groups: [{ name: "a", command: "x", inputs: ["./"] }] }),
    "selectAll not an array": g({ selectAll: "x" }),
    "selectAll entry empty": g({ selectAll: [""] }),
    "201 groups": g({ groups: Array.from({ length: 201 }, (_, i) => ({ name: `g${i}`, command: "x", inputs: ["a"] })) }),
    "over 256 KB": g({ pad: "x".repeat(257 * 1024) }),
  };
  for (const [what, text] of Object.entries(cases)) {
    const r = G.parseMap(text);
    assert.equal(typeof r.error, "string", what);
    assert.equal(r.map, undefined, what);
  }
  assert.equal(G.parseMap(g({ groups: Array.from({ length: 200 }, (_, i) => ({ name: `g${i}`, command: "x", inputs: ["a"] })) })).error, undefined);
});

test("matchPattern: wildcards, ** and the literal directory prefix", () => {
  const m = G.matchPattern;
  assert.ok(m("src/**", "src/a/b.ts"));
  assert.ok(m("src/**", "src"));
  assert.ok(!m("src/**", "srcs/a"));
  assert.ok(m("**/*.ts", "a.ts"));
  assert.ok(m("**/*.ts", "a/b/c.ts"));
  assert.ok(!m("**/*.ts", "a/b/c.tsx"));
  assert.ok(m("src/*", "src/a"));
  assert.ok(!m("src/*", "src/a/b"));
  assert.ok(m("a?c.txt", "abc.txt"));
  assert.ok(!m("a?c.txt", "a/c.txt"));
  assert.ok(m("a/**/z", "a/z"));
  assert.ok(m("a/**/z", "a/b/c/z"));
  assert.ok(!m("a/**/z", "a/b/c"));
  assert.ok(m("docs", "docs"));
  assert.ok(m("docs", "docs/a/b.md"));
  assert.ok(!m("docs", "docsx/a.md"));
  assert.ok(m("package.json", "package.json"));
  assert.ok(!m("package.json", "x/package.json"));
  assert.ok(!m("Docs", "docs/a.md"), "case-sensitive");
  assert.ok(m("a{b}c", "a{b}c"), "braces are literal");
  assert.ok(m("a[b]c", "a[b]c"), "classes are literal");
  assert.ok(!m("a[b]c", "abc"));
  assert.ok(!m("!docs", "docs/a"), "no negation");
  assert.ok(m("src/a*b/**", "src/a123b/x"));
  assert.ok(!m("", "a"));
});

test("matchPattern: ./ and backslashes in a pattern are normalised (a map written on Windows)", () => {
  assert.ok(G.matchPattern("./src/**", "src/a.ts"));
  assert.ok(G.matchPattern("src\\**", "src/a/b.ts"));
  assert.ok(G.matchPattern(".\\src\\*.ts", "src/a.ts"));
  assert.ok(G.matchPattern("docs\\", "docs/x.md"));
  assert.equal(G.normalizePattern(".\\a\\\\b/"), "a/b");
  // a path from git keeps a backslash as part of the name
  assert.ok(!G.matchPattern("src/**", "src\\a.ts"));
  const r = G.parseMap(JSON.stringify({ version: 1, groups: [{ name: "w", command: "x", inputs: [".\\src\\**"] }], selectAll: ["package.json"] }));
  assert.deepEqual(G.selectGroups(r.map, ["src/a.ts"]).wouldSelect, ["w"]);
});

test("matchPattern: linear time on a long ** pattern and a deep path", () => {
  const pat = `${"**/".repeat(40)}*x*y*z/${"**/".repeat(40)}end`;
  const deep = `${Array.from({ length: 200 }, (_, i) => `d${i}`).join("/")}/axbycz/end`;
  const t = process.hrtime.bigint();
  assert.ok(G.matchPattern(pat, deep));
  assert.ok(!G.matchPattern(`${"*a".repeat(30)}b`, "a".repeat(2000)));
  assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 100, "under 100 ms");
});

test("selectGroups: group inputs, selectAll, map file, unclaimed and no paths", () => {
  const { map } = G.parseMap(good());
  const s = (paths) => G.selectGroups(map, paths);
  assert.deepEqual(s([]), { wouldSelect: [], selectAllBy: [] });
  assert.deepEqual(s(["src/a.ts"]).wouldSelect, ["unit"]);
  assert.deepEqual(s(["src/a.ts", "docs/x.md"]).wouldSelect, ["docs", "unit"]);
  assert.equal(s(["src/a.ts"]).selectAllReason, undefined);
  const all = s(["src/a.ts", "package.json"]);
  assert.deepEqual(all.wouldSelect, ["docs", "unit"]);
  assert.deepEqual(all.selectAllBy, ["package.json"]);
  assert.equal(all.selectAllReason, "selectAll");
  const un = s(["README.md", "src/a.ts"]);
  assert.deepEqual(un.wouldSelect, ["docs", "unit"]);
  assert.equal(un.selectAllReason, "unclaimed");
  const mp = s([".agents/foreman-test-groups.json"]);
  assert.equal(mp.selectAllReason, "map");
  assert.deepEqual(mp.wouldSelect, ["docs", "unit"]);
  assert.equal(s(Array.from({ length: 9 }, (_, i) => `u${i}.txt`)).selectAllBy.length, 5);
  assert.deepEqual(G.selectGroups(null, ["a"]), { wouldSelect: [], selectAllBy: [] });
});

test("groupOfCommand: equal after trimming and collapsing white space", () => {
  const { map } = G.parseMap(JSON.stringify({ version: 1, groups: [{ name: "a", command: "npm   run  x ", inputs: ["a"] }] }));
  assert.equal(G.groupOfCommand(map, "  npm run x"), "a");
  assert.equal(G.groupOfCommand(map, "npm run x --y"), undefined);
  assert.equal(G.groupOfCommand(null, "npm run x"), undefined);
});

test("splitZ and pathsRecord: NUL parts, the cap and the path cut", () => {
  assert.deepEqual(G.splitZ("a b\0c\nd\0\0"), ["a b", "c\nd"]);
  assert.deepEqual(G.splitZ(Buffer.from("x\0y\0")), ["x", "y"]);
  assert.deepEqual(G.splitZ(""), []);
  const r = G.pathsRecord(Array.from({ length: 130 }, (_, i) => `f${i}`));
  assert.equal(r.changedPaths.length, 100);
  assert.equal(r.changedTotal, 130);
  assert.equal(G.pathsRecord(["x".repeat(400)]).changedPaths[0], `${"x".repeat(300)}…`);
});

test("testStateDir: the lock dir, else the agent dir, else the temp dir", () => {
  const a = tmp();
  assert.equal(G.testStateDir({ FOREMAN_TEST_LOCK_DIR: "/x/y" }, "/h"), "/x/y");
  assert.equal(G.testStateDir({ PI_CODING_AGENT_DIR: a }, "/h"), path.join(a, "pi-foreman", "state"));
  assert.equal(G.testStateDir({ PI_CODING_AGENT_DIR: path.join(a, "missing") }, "/h"), os.tmpdir());
  const home = tmp();
  fs.mkdirSync(path.join(home, "ag"));
  assert.equal(G.testStateDir({ PI_CODING_AGENT_DIR: "~/ag" }, home), path.join(home, "ag", "pi-foreman", "state"));
});

test("appendLine: rotation keeps the newest archives; readRows reads them all and skips broken lines", () => {
  const d = tmp();
  const file = path.join(d, "misses.jsonl");
  for (let i = 0; i < 12; i++) G.appendLine(file, { i, pad: "x".repeat(200) }, { maxBytes: 600, archives: 2, stem: "misses" });
  const names = fs.readdirSync(d).sort();
  assert.ok(names.includes("misses.jsonl"));
  assert.equal(names.filter((n) => /^misses-[a-z0-9]+-\d+(-\d+)?\.jsonl$/.test(n)).length, 2);
  fs.appendFileSync(file, "not json\n");
  const rows = G.readRows(d, "misses");
  assert.ok(rows.length >= 4 && rows.length < 12);
  assert.equal(rows[rows.length - 1].i, 11, "newest last");
  assert.deepEqual(G.readRows(path.join(d, "none"), "misses"), []);
  // another stem is not touched by this one's rotation
  G.appendLine(path.join(d, "history.jsonl"), { a: 1 }, { maxBytes: 10, archives: 1, stem: "history" });
  assert.equal(G.readRows(d, "history").length, 1);
});

test("appendLine: rotations in one frozen millisecond with equal mtimes keep the newest archives by counter (stem changes)", () => {
  const d = tmp();
  const file = path.join(d, "changes.jsonl");
  const realNow = Date.now;
  try {
    Date.now = () => 1_700_000_000_000;
    for (let i = 0; i < 15; i++) {
      G.appendLine(file, { n: i, pad: "x".repeat(50) }, { maxBytes: 10, archives: 3, stem: "changes" });
      // Equal mtimes for every archive, so only the rotation order can tell them apart.
      const past = new Date(1_700_000_000_000);
      for (const n of fs.readdirSync(d)) if (/^changes-/.test(n)) fs.utimesSync(path.join(d, n), past, past);
    }
    const archives = fs.readdirSync(d).filter((n) => /^changes-[a-z0-9]+-\d+(-\d+)?\.jsonl$/.test(n));
    assert.equal(archives.length, 3, `archives: ${archives}`);
    const kept = archives.map((n) => JSON.parse(fs.readFileSync(path.join(d, n), "utf8")).n).sort((a, b) => a - b);
    assert.deepEqual(kept, [11, 12, 13], `newest archives kept: ${kept}`);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).n, 14, "live file holds the last line");
  } finally {
    Date.now = realNow;
  }
});

test("appendLine: 8 processes x 25 lines of about 30 KB into one file, every line parses", async () => {
  const d = tmp();
  const file = path.join(d, "changes.jsonl");
  const script = path.join(d, "w.mjs");
  fs.writeFileSync(script, `import { appendLine } from ${JSON.stringify(MOD)};\nconst [file, w] = process.argv.slice(2);\nfor (let i = 0; i < 25; i++) appendLine(file, { w, i, pad: String(w).repeat(30000) }, { maxBytes: 1e9, archives: 2, stem: "changes" });\n`);
  await Promise.all(Array.from({ length: 8 }, (_, w) => new Promise((resolve, reject) => spawn(process.execPath, [script, file, String(w)], { stdio: "inherit" }).on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`exit ${c}`)))))));
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 200);
  const seen = new Set();
  for (const l of lines) {
    const o = JSON.parse(l);
    assert.equal(o.pad.length, 30000);
    assert.ok(o.pad === String(o.w).repeat(30000));
    seen.add(`${o.w}/${o.i}`);
  }
  assert.equal(seen.size, 200);
});

test("repoKeyPath: the real path of a link", { skip: process.platform === "win32" }, () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, "r"));
  fs.symlinkSync(path.join(d, "r"), path.join(d, "l"));
  assert.equal(G.repoKeyPath(path.join(d, "l")), path.join(d, "r"));
  assert.equal(G.repoKeyPath(path.join(d, "none")), path.join(d, "none"));
});

/** A fake git: `answers` maps the first words of the args to the output (a missing key gives null); calls are recorded. */
function fakeGit(answers) {
  const calls = [];
  const git = async (args) => {
    calls.push(args.join(" "));
    const hit = Object.keys(answers).find((k) => args.join(" ").startsWith(k));
    return hit === undefined ? null : answers[hit];
  };
  return { git, calls };
}
const SHA = "a".repeat(40);

test("mergeBaseAt: remote default branch, configured base, local fallback and null", async () => {
  const withRemote = fakeGit({ "symbolic-ref --quiet --short HEAD": "feat\n", "config --get branch.feat.remote": "up\n", "symbolic-ref --quiet --short refs/remotes/up/HEAD": "up/main\n", "merge-base HEAD refs/remotes/up/main": `${SHA}\n` });
  assert.deepEqual(await G.mergeBaseAt(withRemote.git, null, "HEAD"), { sha: SHA, ref: "up/main" });
  const conf = fakeGit({ "merge-base abc refs/remotes/origin/dev": `${SHA.toUpperCase()}\n` });
  assert.deepEqual(await G.mergeBaseAt(conf.git, "refs/heads/dev", "abc"), { sha: SHA, ref: "origin/dev" });
  const local = fakeGit({ "merge-base HEAD refs/heads/main": `${SHA}\n` });
  assert.deepEqual(await G.mergeBaseAt(local.git, "origin/main", "HEAD"), { sha: SHA, ref: "main" });
  assert.equal(await G.mergeBaseAt(fakeGit({}).git, null, "HEAD"), null);
  assert.equal(await G.mergeBaseAt(fakeGit({}).git, "-x", "HEAD"), null);
  assert.equal(await G.mergeBaseAt(fakeGit({ "merge-base": "nothex\n" }).git, "main", "HEAD"), null);
});

// a real repository: changedFromBase
function repoWith(init) {
  const d = tmp();
  const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: d, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(d, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "init");
  init?.(d, git);
  return { d, git };
}
const NL_NAME = process.platform !== "win32";
const gitAt = (cwd) => async (args) => {
  const r = spawnSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", maxBuffer: G.GIT_MAX_BUFFER });
  return r.status === 0 ? r.stdout : null;
};

test("changedFromBase: committed, working-tree and untracked changes, a rename, a space and a newline in names; ignored files stay out", async () => {
  const { d, git } = repoWith((d, git) => {
    fs.writeFileSync(path.join(d, ".gitignore"), "ignored.txt\n");
    git("add", ".gitignore");
    git("commit", "-q", "-m", "ignore");
    git("checkout", "-q", "-b", "feat");
    fs.writeFileSync(path.join(d, "b c.txt"), "x\n");
    git("add", "b c.txt");
    git("mv", "a.txt", "moved.txt");
    git("commit", "-q", "-m", "work");
    fs.writeFileSync(path.join(d, "moved.txt"), "changed\n");
    fs.writeFileSync(path.join(d, "ignored.txt"), "i\n");
    if (NL_NAME) fs.writeFileSync(path.join(d, "new\nline.txt"), "n\n"); // Windows cannot have a newline in a file name
  });
  git("config", "diff.relative", "true");
  const r = await G.changedFromBase(gitAt(d), "main");
  assert.equal(r.error, undefined);
  assert.deepEqual(r.paths, ["a.txt", "b c.txt", "moved.txt", ...(NL_NAME ? ["new\nline.txt"] : [])]);
  assert.equal(r.dirty, true);
  assert.equal(r.base, "main");
  assert.match(r.mergeBase, /^[0-9a-f]{40}$/);
});

test("changedFromBase: a clean branch is not dirty; no merge base gives the working-tree part only", async () => {
  const { d } = repoWith((d, git) => {
    git("checkout", "-q", "-b", "feat");
    fs.writeFileSync(path.join(d, "f.txt"), "f\n");
    git("add", "f.txt");
    git("commit", "-q", "-m", "f");
  });
  const r = await G.changedFromBase(gitAt(d), "main");
  assert.deepEqual(r.paths, ["f.txt"]);
  assert.equal(r.dirty, false);
  const none = await G.changedFromBase(gitAt(d), "nosuchbranch");
  assert.equal(none.mergeBase, null);
  assert.equal(none.base, null);
  assert.deepEqual(none.paths, []);
  fs.writeFileSync(path.join(d, "u.txt"), "u\n");
  const w = await G.changedFromBase(gitAt(d), "nosuchbranch");
  assert.deepEqual(w.paths, ["u.txt"]);
  assert.equal(w.dirty, true);
  assert.deepEqual(await G.changedFromBase(async () => null, "main"), { error: "git diff failed" });
});

test("selectGroups: selectAllBy is recorded after every group is already selected", () => {
  const map = { groups: [{ name: "a", inputs: ["a/**"] }, { name: "b", inputs: ["b/**"] }], selectAll: ["package.json"] };
  const sel = G.selectGroups(map, ["a/1", "b/1", "package.json"]);
  assert.deepEqual(sel.wouldSelect, ["a", "b"]);
  assert.equal(sel.selectAllReason, "selectAll");
  assert.deepEqual(sel.selectAllBy, ["package.json"]);
});
