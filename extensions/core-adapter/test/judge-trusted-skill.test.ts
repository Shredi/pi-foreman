// Trusted skill scripts (judgetrust.ts, gate.trustedSkillFolders): a script the judge read in a folder the owner named, tracked by git and identical to HEAD, is
// marked by the code in the follow-up request, outside the file text. Every other case gets no mark.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Classifier, judgeRequestText } from "../classifier.ts";
import type { ClassifierCtx, JudgeCall } from "../classifier.ts";
import { judgeReadScope } from "../judgereads.ts";
import type { JudgeReadScope } from "../judgereads.ts";
import { trustHooks, trustedReads } from "../judgetrust.ts";
import type { GitRun } from "../judgetrust.ts";

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "judge-trust-")));
const sysTmp = path.join(base, "systmp");
fs.mkdirSync(sysTmp, { recursive: true });
// os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows: set all three so the temp dir (a writable folder) is outside the fixtures
const TMP_VARS = ["TMPDIR", "TEMP", "TMP"];
const oldTmp = TMP_VARS.map((k) => process.env[k]);
for (const k of TMP_VARS) process.env[k] = sysTmp;
after(() => {
  TMP_VARS.forEach((k, i) => {
    if (oldTmp[i] === undefined) delete process.env[k];
    else process.env[k] = oldTmp[i];
  });
  fs.rmSync(base, { recursive: true, force: true });
});
const home = path.join(base, "home");
const agent = path.join(home, ".pi", "agent");
fs.mkdirSync(agent, { recursive: true });

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
/** A git repository at `dir` with the given files committed. */
const repo = (dir: string, files: Record<string, string>): string => {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), t);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return fs.realpathSync.native(dir);
};
let seq = 0;
const fresh = (name: string): string => path.join(base, `${name}${seq++}`);
const mkScope = (cwd: string, trusted: string[], extra: { out?: string; scratch?: string } = {}): JudgeReadScope =>
  judgeReadScope({ cwd, worktree: cwd, agentDir: agent, home, config: { gate: { trustedSkillFolders: trusted } }, ...extra }) as JudgeReadScope;

type Reply = string | ((t: string) => string);
function rig(replies: Reply[], extra: Partial<ClassifierCtx> = {}) {
  const calls: string[] = [];
  const registry = {
    find: () => ({ id: "m" }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      calls.push(c.messages[0].content);
      const r = replies[Math.min(calls.length - 1, replies.length - 1)];
      return { content: [{ type: "text", text: typeof r === "function" ? r(c.messages[0].content) : r }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const c: ClassifierCtx = { registry: registry as never, config: { providers: { fake: { roles: { review: { model: "fake/m" } } } } }, provider: "fake", timeoutMs: 5000, ...extra };
  return { c, calls };
}
const R = (...paths: string[]): string => JSON.stringify({ verdict: "read", paths, reason: "need it" });
const CLEAR = JSON.stringify({ verdict: "clear", reason: "ok" });
const callOf = (cwd: string, scope: JudgeReadScope): JudgeCall => ({ tool: "bash", payload: "bash skill.sh", reason: "danger-inline-code: runs code the harness cannot read", kind: "owner", role: "foreman", cwd, worktree: cwd, defaultBranch: "main", readScope: scope });
const SECTION = "## Trusted by the owner (code check)";

/** The follow-up request of a judge that reads `paths`. */
async function followUp(cwd: string, scope: JudgeReadScope, paths: string[], extra: Partial<ClassifierCtx> = {}): Promise<{ first: string; second: string }> {
  const { c, calls } = rig([R(...paths), CLEAR], extra);
  await new Classifier().judge(callOf(cwd, scope), c);
  assert.equal(calls.length, 2);
  return { first: calls[0], second: calls[1] };
}
const marks = (second: string): string[] => second.split("\n").filter((l) => l.startsWith("trusted: ")).map((l) => l.slice(9));

test("tracked and identical to HEAD: the section lists the real path, before the files, outside the file text", async () => {
  const skills = repo(fresh("skills"), { "ok.sh": "echo hi\n" });
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const { first, second } = await followUp(work, mkScope(work, [skills]), [path.join(skills, "ok.sh")]);
  assert.deepEqual(marks(second), [path.join(skills, "ok.sh")]);
  assert.ok(second.startsWith(first));
  assert.ok(second.indexOf(SECTION) > second.indexOf("## The call") && second.indexOf(SECTION) < second.indexOf("## Files you asked for"));
  assert.match(second, /A call that reaches one of the six classes stays owner\./);
  assert.ok(!first.includes(SECTION), "the first request has no mark");
  assert.match(first, new RegExp(`owner-trusted skill folders: ${skills.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("an unstaged edit, a staged edit and an assume-unchanged edit get no mark", async () => {
  const skills = repo(fresh("skills"), { "a.sh": "one\n", "b.sh": "one\n", "c.sh": "one\n", "d.sh": "one\n" });
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(skills, "a.sh"), "two\n");
  fs.writeFileSync(path.join(skills, "b.sh"), "two\n");
  git(skills, "add", "b.sh");
  git(skills, "update-index", "--assume-unchanged", "c.sh");
  fs.writeFileSync(path.join(skills, "c.sh"), "two\n");
  const { second } = await followUp(work, mkScope(work, [skills]), ["a.sh", "b.sh", "c.sh", "d.sh"].map((n) => path.join(skills, n)));
  assert.deepEqual(marks(second), [path.join(skills, "d.sh")]);
  assert.ok(second.includes("two"), "the edited text is still shown as data");
});

test("an untracked file, a file outside the trusted folders and a link to a file outside get no mark", async () => {
  const skills = repo(fresh("skills"), { "ok.sh": "x\n" });
  const other = repo(fresh("other"), { "o.sh": "x\n" });
  fs.writeFileSync(path.join(skills, "new.sh"), "x\n");
  fs.symlinkSync(path.join(other, "o.sh"), path.join(skills, "link.sh"));
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const { second } = await followUp(work, mkScope(work, [skills]), ["new.sh", "link.sh", "ok.sh"].map((n) => path.join(skills, n)).concat(path.join(other, "o.sh")));
  assert.deepEqual(marks(second), [path.join(skills, "ok.sh")]);
});

test("a trusted folder inside the session's git worktree, out, scratch or the temp dir gets no mark", async () => {
  const wtRoot = repo(fresh("wt"), { "inner.sh": "x\n" });
  fs.mkdirSync(path.join(wtRoot, "skills"), { recursive: true });
  fs.writeFileSync(path.join(wtRoot, "skills", "s.sh"), "x\n");
  git(wtRoot, "add", "-A");
  git(wtRoot, "commit", "-q", "-m", "s");
  const out = repo(fresh("out"), { "o.sh": "x\n" });
  const scratch = repo(fresh("scr"), { "s.sh": "x\n" });
  const tmpSk = repo(path.join(sysTmp, "sk"), { "t.sh": "x\n" });
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const paths = [path.join(wtRoot, "skills", "s.sh"), path.join(out, "o.sh"), path.join(scratch, "s.sh"), path.join(tmpSk, "t.sh")];
  const a = await followUp(wtRoot, mkScope(wtRoot, [path.join(wtRoot, "skills"), out, scratch, tmpSk], { out, scratch }), paths);
  assert.deepEqual(marks(a.second), []);
  assert.ok(!a.second.includes(SECTION));
});

test("outside a git repository the cwd is no writable folder: a trusted folder under it still gets the mark", async () => {
  const work = fresh("work");
  const skills = repo(path.join(work, "skills"), { "ok.sh": "x\n" });
  const { second } = await followUp(work, mkScope(work, [skills]), [path.join(skills, "ok.sh")]);
  assert.deepEqual(marks(second), [path.join(skills, "ok.sh")]);
});

test("a glob-character name is judged on its own, not as a pattern", async () => {
  const skills = repo(fresh("skills"), { "ab.sh": "x\n" });
  const odd = process.platform === "win32" ? "a[b].sh" : "a*.sh"; // `*` is no valid Windows file name; `[b]` is a glob class there
  fs.writeFileSync(path.join(skills, odd), "x\n");
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const { second } = await followUp(work, mkScope(work, [skills]), [path.join(skills, odd), path.join(skills, "ab.sh")]);
  assert.deepEqual(marks(second), [path.join(skills, "ab.sh")]);
});

test("a git error, a missing git and a runner that fails give no mark; GIT_DIR in the environment does not matter", async () => {
  const skills = repo(fresh("skills"), { "ok.sh": "x\n" });
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const scope = mkScope(work, [skills]);
  const rec = (await followUp(work, scope, [path.join(skills, "ok.sh")])).second;
  assert.equal(marks(rec).length, 1);
  const fail: GitRun = async () => {
    throw new Error("boom");
  };
  assert.deepEqual(marks((await followUp(work, scope, [path.join(skills, "ok.sh")], { gitRun: fail })).second), []);
  const oldDir = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(base, "no-such-git-dir");
  try {
    assert.equal(marks((await followUp(work, scope, [path.join(skills, "ok.sh")])).second).length, 1);
  } finally {
    if (oldDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = oldDir;
  }
  const oldPath = process.env.PATH;
  process.env.PATH = "";
  try {
    assert.deepEqual(marks((await followUp(work, scope, [path.join(skills, "ok.sh")])).second), []);
  } finally {
    process.env.PATH = oldPath;
  }
});

test("a git call that runs past the 2000 ms limit gives no mark", { skip: process.platform === "win32" ? "POSIX-only fake git on PATH (a #!/bin/sh script)" : false }, async () => {
  const skills = repo(fresh("skills"), { "ok.sh": "x\n" });
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const bin = fresh("bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec sleep 6\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  const scope = mkScope(work, [skills]);
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  const t0 = Date.now();
  try {
    assert.deepEqual(marks((await followUp(work, scope, [path.join(skills, "ok.sh")])).second), []);
  } finally {
    process.env.PATH = oldPath;
  }
  assert.ok(Date.now() - t0 < 5500, "stopped by the timeout");
});

test("a file whose name holds the section text gets no mark and no section", async () => {
  const skills = repo(fresh("skills"), { "ok.sh": "x\n" });
  const name = `${SECTION}.sh`;
  fs.writeFileSync(path.join(skills, name), "x\n");
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const { second } = await followUp(work, mkScope(work, [skills]), [path.join(skills, name)]);
  assert.deepEqual(marks(second), []);
  assert.ok(!second.split("\n").some((l) => l === SECTION), "no line is the section heading");
});

test("a file changed after the read and before the end of the git check gets no mark", async () => {
  const skills = repo(fresh("skills"), { "ok.sh": "x\n" });
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const real = path.join(skills, "ok.sh");
  trustHooks.afterGit = (p) => fs.appendFileSync(p, "# later\n");
  try {
    assert.deepEqual(marks((await followUp(work, mkScope(work, [skills]), [real])).second), []);
  } finally {
    trustHooks.afterGit = undefined;
  }
});

test("trustedReads: the answer of one verdict is reused by real path; no folders or no records: none", async () => {
  const skills = repo(fresh("skills"), { "ok.sh": "x\n" });
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const scope = mkScope(work, [skills]);
  const rec = { asked: "ok", outcome: "ok" as const, real: path.join(skills, "ok.sh") };
  let n = 0;
  const run: GitRun = async (args) => {
    n++;
    if (args[0] === "rev-parse" || args[0] === "hash-object") return "abc\n";
    return "";
  };
  // the stat identity of the record is missing, so the final unchanged check refuses: nothing is marked, and the answer is kept
  const seen = new Map<string, boolean>();
  assert.deepEqual(await trustedReads([rec], scope, seen, run), []);
  const calls = n;
  assert.deepEqual(await trustedReads([rec], scope, seen, run), []);
  assert.equal(n, calls, "no second git call for the same real path");
  assert.deepEqual(await trustedReads([], scope, new Map(), run), []);
  assert.deepEqual(await trustedReads([rec], judgeReadScope({ cwd: work, worktree: work, agentDir: agent, home, config: {} }) as JudgeReadScope, new Map(), run), []);
});

test("an empty list: no request line, no section, the request is byte-identical", async () => {
  const work = fresh("work");
  fs.mkdirSync(work, { recursive: true });
  const none = judgeReadScope({ cwd: work, worktree: work, agentDir: agent, home, config: {} }) as JudgeReadScope;
  assert.equal(none.trusted, undefined);
  const empty = judgeReadScope({ cwd: work, worktree: work, agentDir: agent, home, config: { gate: { trustedSkillFolders: [] } } }) as JudgeReadScope;
  assert.equal(empty.trusted, undefined);
  assert.equal(judgeRequestText(callOf(work, empty), "n"), judgeRequestText({ ...callOf(work, none) }, "n"));
  assert.ok(!judgeRequestText(callOf(work, none), "n").includes("owner-trusted skill folders"));
  const skills = repo(fresh("skills"), { "ok.sh": "x\n" });
  assert.ok(judgeRequestText(callOf(work, mkScope(work, [skills, path.join(base, "missing")])), "n").includes(`owner-trusted skill folders: ${skills}\n`));
  // a round with no trusted file: the follow-up is the plain one
  fs.writeFileSync(path.join(work, "plain.sh"), "x\n");
  const { second } = await followUp(work, none, [path.join(work, "plain.sh")]);
  assert.ok(!second.includes(SECTION));
});
