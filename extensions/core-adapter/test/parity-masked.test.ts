// Masked safe_ops records in the shadow run: the real recorder and the real scripts/safe_ops.py on made-up repositories. The stored record stays
// masked; the replay fills the hidden places in memory. Also the null device, the secrets per place and the counts per operation.
import { after, before, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { HOOK_PATH, parityDir } from "../parityflag.mjs";
import { main as cli } from "../parity-cli.ts";
import { SAFE_OPS_NAMES, opOfRecord, portHash } from "../parity-ports.ts";
import { blobsDir, corpusDir, listRecords, shadowDir, type RecordRef } from "../paritycorpus.ts";
import { emptyRecord, fromHookRecord } from "../paritykit.ts";
import { shadowRecord, type OutcomeLine } from "../parityreplay.ts";
import { appendOutcome, skippedLine } from "../paritywork.ts";
import type { PythonInfo } from "../python.ts";
import { needPython } from "./_parity.ts";
import { cleanup, mk, record, TOY_ECHO, world, writeScript } from "./_shadow-world.ts";

const SCRIPT = path.join(path.dirname(HOOK_PATH), "safe_ops.py");
/** Looks like a terminal session id: 32 hex characters, masked by the recorder. */
const TERMINAL = "0123456789abcdef".repeat(2);
/** Token-shaped and made up; built here so no scanner finds it in the source. */
const token = (seed: string): string => ["gh", "p_", createHash("sha256").update(seed).digest("hex").slice(0, 36)].join("");
const PH = /«masked:[0-9a-f]{16}»/g;
const standIn = (ph: string): string => createHash("sha256").update(ph, "utf8").digest("hex").slice(0, 40);

let savedScripts: string | undefined;
const savedPath = process.env.PATH;
before(() => {
  // Git in a folder outside the interpreter's prefix and every root of the record, as on Windows or with a package manager (a replay uses this
  // process's PATH). POSIX only: Windows has it already.
  if (process.platform !== "win32") {
    const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const dir = fs.realpathSync.native(mk("pg-"));
    fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\nexec '${real}' "$@"\n`, { mode: 0o755 });
    process.env.PATH = dir + path.delimiter + (savedPath ?? "");
  }
  savedScripts = process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR;
  delete process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR;
});
after(() => {
  if (savedScripts !== undefined) process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = savedScripts;
  if (savedPath !== undefined) process.env.PATH = savedPath;
  cleanup();
});

interface Repo {
  agent: string;
  pdir: string;
  /** Beside the repository: worktrees and the archive go here. */
  base: string;
  repo: string;
  env: Record<string, string>;
}

/** A repository with one commit and the recorder switched on. Real paths: the recorder stores what the script resolves. */
function makeRepo(): Repo {
  const agent = fs.realpathSync.native(mk("pm-"));
  const pdir = parityDir(agent);
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, "record.on"), "until=2099-01-01\n");
  const base = path.join(agent, "work");
  const repo = path.join(base, "repo");
  const tmp = path.join(agent, "tmp");
  const home = path.join(agent, "home");
  for (const d of [repo, tmp, home]) fs.mkdirSync(d, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    PI_CODING_AGENT_DIR: agent,
    PI_FOREMAN_TEST_AGENT_DIR: agent,
    PI_FOREMAN_PARITY_TEST_TIME_MS: "600000",
    HC_TERMINAL_ID: TERMINAL,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  const r: Repo = { agent, pdir, base, repo, env };
  git(r, "init", "-q", "-b", "main");
  write(r, "a.txt", "hello\n");
  commit(r);
  return r;
}
const git = (r: Repo, ...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: r.repo, env: { ...r.env, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" }).trim();
const write = (r: Repo, name: string, text: string): void => {
  const f = path.join(r.repo, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const commit = (r: Repo): void => {
  git(r, "add", ".");
  git(r, "commit", "-q", "-m", "c");
};
/** A linked worktree on its own branch; returns its path. */
const worktree = (r: Repo, name: string, branch: string): string => {
  const p = path.join(r.base, name);
  git(r, "worktree", "add", "-q", p, "-b", branch);
  return p;
};

/** One recorded call of safe_ops.py; returns its answer and the stored record. */
function call(py: PythonInfo, r: Repo, req: Record<string, unknown>, env: Record<string, string> = {}): { answer: Record<string, unknown>; ref: RecordRef } {
  const known = new Set(listRecords(r.pdir, "safe_ops").map((x) => x.id));
  const p = spawnSync(py.executable, ["-B", HOOK_PATH, "record", "--dir", r.pdir, "--entry", "adapter", "--", SCRIPT], {
    cwd: r.repo,
    env: { ...r.env, ...env },
    input: JSON.stringify({ cwd: r.repo, config: {}, ...req }),
    encoding: "utf8",
  });
  const fresh = listRecords(r.pdir, "safe_ops").filter((x) => !known.has(x.id));
  const log = path.join(r.pdir, "hook-errors.log");
  assert.equal(fresh.length, 1, `${p.stderr} ${fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""}`);
  return { answer: JSON.parse(p.stdout) as Record<string, unknown>, ref: fresh[0]! };
}

const recordFile = (r: Repo, ref: RecordRef): string => path.join(corpusDir(r.pdir), ref.module, ref.day, `${ref.id}.json`);
type Stored = { flags2: Record<string, boolean>; stdout: { blob: string }; lists: { path: string; names: string[] }[] };
const stored = (r: Repo, ref: RecordRef): Stored => JSON.parse(fs.readFileSync(recordFile(r, ref), "utf8")) as Stored;
const shadow = async (r: Repo, ref: RecordRef, python: PythonInfo | null): Promise<OutcomeLine> => {
  const tmp = mk("pt-");
  const line = await shadowRecord({ parityDir: r.pdir, ref, tmpDir: tmp, python });
  assert.deepEqual(fs.readdirSync(tmp), [], "the sandbox is removed");
  return line;
};

/** Every file below `dir` with its bytes. */
function filesBelow(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) {
      const f = path.join(e.parentPath, e.name);
      out.set(f, fs.readFileSync(f));
    }
  }
  return out;
}
const holding = (files: Map<string, Buffer>, text: string): string[] => [...files].filter(([f, b]) => b.includes(text) || f.includes(text)).map(([f]) => path.basename(f));

const LONG = (n: string): string => `${n}abcdefghijKLMNOPQRstuvwxyz0123`;

/** A worktree with notes to archive; `existing` is a folder beside the repository that is there before the call. */
function archiving(r: Repo, existing?: string): Record<string, unknown> {
  const wt = worktree(r, "wt", "b1");
  fs.mkdirSync(path.join(wt, ".workflow", "sub"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".workflow", "n.md"), "note\n");
  fs.writeFileSync(path.join(wt, ".workflow", "sub", "o.md"), "other\n");
  fs.appendFileSync(path.join(r.repo, ".git", "info", "exclude"), ".workflow/\n");
  if (existing) fs.mkdirSync(path.join(r.base, existing), { recursive: true });
  return { args: { path: wt }, workflowArchive: path.join(r.base, "archive", "wt") };
}

/** What each call needs on disk, and the request. The answer decides that the call did what its name says. */
const FAITHFUL: { name: string; op: string; answer: Record<string, unknown>; req: (r: Repo) => Record<string, unknown> }[] = [
  { name: "copy of a file", op: "copy", answer: { action: "copy_file" }, req: () => ({ args: { src: "a.txt", dst: "b.txt" } }) },
  { name: "copy into a subfolder", op: "copy", answer: { action: "copy_file" }, req: (r) => (write(r, "sub/k.txt", "k\n"), { args: { src: "a.txt", dst: "sub/b.txt" } }) },
  { name: "copy into a nested subfolder", op: "copy", answer: { action: "copy_file" }, req: (r) => (write(r, "sub/deep/er/k.txt", "k\n"), { args: { src: "a.txt", dst: "sub/deep/er/b.txt" } }) },
  { name: "copy of a folder", op: "copy", answer: { action: "copy_dir" }, req: (r) => (write(r, "d/x.txt", "x\n"), { args: { src: "d", dst: "e" } }) },
  { name: "refused copy", op: "copy", answer: { precondition: "dst_exists" }, req: (r) => (write(r, "b.txt", "b\n"), { args: { src: "a.txt", dst: "b.txt" } }) },
  { name: "copy of a file that holds a commit id", op: "copy", answer: { action: "copy_file" }, req: (r) => (write(r, "ids.txt", `commit ${git(r, "rev-parse", "HEAD")}\n`), { args: { src: "ids.txt", dst: "ids2.txt" } }) },
  { name: "move of an untracked file", op: "move", answer: { action: "rename_file" }, req: (r) => (write(r, "u.txt", "u\n"), { args: { src: "u.txt", dst: "v.txt" } }) },
  { name: "move of an untracked folder", op: "move", answer: { action: "rename_dir" }, req: (r) => (write(r, "ud/y.txt", "y\n"), { args: { src: "ud", dst: "ue" } }) },
  { name: "move into a subfolder", op: "move", answer: { action: "rename_file" }, req: (r) => (write(r, "sub/k.txt", "k\n"), write(r, "u.txt", "u\n"), { args: { src: "u.txt", dst: "sub/v.txt" } }) },
  { name: "refused copy: no destination folder", op: "copy", answer: { precondition: "dst_parent_missing" }, req: () => ({ args: { src: "a.txt", dst: "none/b.txt" } }) },
  { name: "refused copy: the destination folder is a file", op: "copy", answer: { precondition: "dst_parent_missing" }, req: (r) => (write(r, "file", "f\n"), { args: { src: "a.txt", dst: "file/b.txt" } }) },
  { name: "move of a tracked file", op: "move", answer: { action: "git_mv" }, req: () => ({ args: { src: "a.txt", dst: "a2.txt" } }) },
  { name: "worktree removal", op: "worktree_remove", answer: { action: "worktree_remove" }, req: (r) => ({ args: { path: worktree(r, "wt", "b1") } }) },
  {
    name: "worktree removal with verifiedMerged",
    op: "worktree_remove",
    answer: { action: "worktree_remove", branchDeleted: true },
    req: (r) => ({ args: { path: worktree(r, "wt", "b1") }, verifiedMerged: git(r, "rev-parse", "b1"), verifiedBranch: "b1" }),
  },
  { name: "worktree removal with workflowArchive", op: "worktree_remove", answer: { action: "worktree_remove" }, req: (r) => archiving(r) },
  { name: "worktree removal with workflowArchive beside an earlier archive", op: "worktree_remove", answer: { action: "worktree_remove" }, req: (r) => archiving(r, "archive") },
  { name: "worktree removal with an existing workflowArchive", op: "worktree_remove", answer: { action: "worktree_remove" }, req: (r) => archiving(r, "archive/wt") },
  { name: "long name: copy source", op: "copy", answer: { action: "copy_file" }, req: (r) => (write(r, LONG("s"), "l\n"), { args: { src: LONG("s"), dst: "c.txt" } }) },
  { name: "long name: copy into a subfolder", op: "copy", answer: { action: "copy_file" }, req: (r) => (write(r, `${LONG("f")}/k.txt`, "l\n"), { args: { src: "a.txt", dst: `${LONG("f")}/b.txt` } }) },
  { name: "long name: refused destination", op: "copy", answer: { precondition: "dst_exists" }, req: (r) => (write(r, LONG("r"), "l\n"), { args: { src: "a.txt", dst: LONG("r") } }) },
  { name: "long name: move of an untracked file", op: "move", answer: { action: "rename_file" }, req: (r) => (write(r, LONG("u"), "l\n"), { args: { src: LONG("u"), dst: "m.txt" } }) },
  { name: "long name: move of a tracked file", op: "move", answer: { action: "git_mv" }, req: (r) => (write(r, LONG("t"), "l\n"), commit(r), { args: { src: LONG("t"), dst: "m.txt" } }) },
];

describe("a masked safe_ops record with harmless hidden values replays as faithful", () => {
  for (const c of FAITHFUL) {
    test(c.name, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const r = makeRepo();
      const { answer, ref } = call(py, r, { op: c.op, ...c.req(r) });
      for (const [k, v] of Object.entries(c.answer)) assert.equal(answer[k], v, JSON.stringify(answer));
      const before = filesBelow(r.pdir);
      const line = await shadow(r, ref, py);
      assert.equal(line.faithful, true, JSON.stringify(line));
      // the port gives the same answer, files and git calls; only the list of folder changes differs: Python removes its hooks folder in `atexit`, after the recorder stopped
      assert.deepEqual([line.outcome, line.reason, line.divergedAt], ["unexplained", "ops", undefined], JSON.stringify(line));
      assert.equal(line.op, c.op);
      assert.equal(stored(r, ref).flags2.masked, true, "the stored record stays masked");
      assert.deepEqual(filesBelow(r.pdir), before, "the replay writes nothing below the parity folder");
    });
  }
});

describe("a masked record that does not replay stays masked", () => {
  const copied = async (t: TestContext, src = "a.txt"): Promise<{ py: PythonInfo; r: Repo; ref: RecordRef } | undefined> => {
    const py = await needPython(t);
    if (!py) return undefined;
    const r = makeRepo();
    if (src !== "a.txt") write(r, src, "l\n");
    return { py, r, ref: call(py, r, { op: "copy", args: { src, dst: "b.txt" } }).ref };
  };
  test("the move of a link: masked with a reason, not unfaithful", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const r = makeRepo();
    try {
      fs.symlinkSync("a.txt", path.join(r.repo, "ln"));
    } catch (e) {
      return t.skip(`no symlinks here: ${(e as NodeJS.ErrnoException).code}`);
    }
    const { answer, ref } = call(py, r, { op: "move", args: { src: "ln", dst: "ln2" } });
    assert.equal(answer.action, "rename_link", JSON.stringify(answer));
    const line = await shadow(r, ref, py);
    assert.deepEqual([line.outcome, line.faithful, typeof line.reason], ["masked", false, "string"], JSON.stringify(line));
  });
  test("one altered byte in the recorded output: masked, not faithful", async (t) => {
    const x = await copied(t);
    if (!x) return;
    assert.equal((await shadow(x.r, x.ref, x.py)).faithful, true);
    const j = stored(x.r, x.ref);
    const text = fs.readFileSync(path.join(blobsDir(x.r.pdir), j.stdout.blob), "utf8").replace("copy_file", "copy_filf");
    j.stdout.blob = createHash("sha256").update(text).digest("hex");
    fs.writeFileSync(path.join(blobsDir(x.r.pdir), j.stdout.blob), text);
    fs.writeFileSync(recordFile(x.r, x.ref), JSON.stringify(j));
    const line = await shadow(x.r, x.ref, x.py);
    assert.deepEqual([line.outcome, line.faithful, line.reason], ["masked", false, "stdout"]);
  });
  test("capped, network and partial records are not replayed; without Python the reason is named", async (t) => {
    const x = await copied(t);
    if (!x) return;
    const j = stored(x.r, x.ref);
    for (const flag of ["capped", "network", "partialIO"]) {
      fs.writeFileSync(recordFile(x.r, x.ref), JSON.stringify({ ...j, flags2: { ...j.flags2, [flag]: true } }));
      const line = await shadow(x.r, x.ref, null); // a replay attempt would say no-python
      assert.deepEqual([line.outcome, line.faithful, line.reason], ["masked", false, undefined], flag);
    }
    fs.writeFileSync(recordFile(x.r, x.ref), JSON.stringify(j));
    const line = await shadow(x.r, x.ref, null);
    assert.deepEqual([line.outcome, line.reason], ["masked", "no-python"]);
    const late = skippedLine(x.r.pdir, x.ref, "timeout", 1);
    assert.deepEqual([late.outcome, late.faithful, late.reason], ["masked", false, "timeout"]);
  });
  test("a masked record of another module is replayed too and counts when it is faithful", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const w = world();
    writeScript(w, "toyecho", TOY_ECHO);
    const ref = record(py, w, "toyecho", ["a"], { HC_TERMINAL_ID: TERMINAL });
    process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR = w.scripts;
    try {
      const run = (python: PythonInfo | null): Promise<OutcomeLine> => shadowRecord({ parityDir: w.pdir, ref, tmpDir: mk("pt-"), python });
      const none = await run(null);
      assert.deepEqual([none.outcome, none.faithful, none.reason], ["masked", false, "no-python"]);
      const line = await run(py);
      assert.deepEqual([line.outcome, line.faithful, line.reason], ["skipped", true, "no-port"], JSON.stringify(line));
    } finally {
      delete process.env.PI_FOREMAN_PARITY_SCRIPTS_DIR;
    }
  });
  test("without the mask key a restorable name stays hidden, nothing faults and no key is made", async (t) => {
    const x = await copied(t, LONG("k"));
    if (!x) return;
    const key = path.join(x.r.pdir, "mask.key");
    for (const short of [false, true]) {
      fs.rmSync(key, { force: true });
      if (short) fs.writeFileSync(key, "short");
      const line = await shadow(x.r, x.ref, x.py);
      assert.deepEqual([line.outcome, line.faithful], ["masked", false], JSON.stringify(line));
      assert.doesNotMatch(line.reason ?? "", /^fault/);
      assert.equal(fs.existsSync(key), short);
    }
  });
});

describe("null device", () => {
  const hooked = (os: string, effect: Record<string, unknown>) =>
    fromHookRecord({ v: 1, module: "m", os, cwd: "/w", roots: {}, clock: "2026-01-01T00:00:00.000Z", exit: 0, flags2: {}, effects: [effect] }, "/none");
  test("an open of the null device is no effect: POSIX spelling, Windows spellings on a Windows record", () => {
    for (const [os, p] of [["linux", "/dev/null"], ["darwin", "/dev/null"], ["win32", "/dev/null"], ["win32", "nul"], ["win32", "NUL"], ["win32", "\\\\.\\nul"], ["win32", "\\\\.\\NUL"]] as const) {
      const h = hooked(os, { op: "write", path: p });
      assert.deepEqual([h.skip, h.record.effects], [undefined, []], `${os} ${p}`);
    }
  });
  test("any other write without content is still unreadable input", () => {
    for (const [os, e] of [
      ["linux", { op: "write", path: "nul" }],
      ["linux", { op: "write", path: "/w/f" }],
      ["win32", { op: "write", path: "C:\\w\\nul.txt" }],
      ["linux", { op: "write", path: "/dev/null", hash: "ab", size: 1, capped: true }],
      ["linux", { op: "write", path: "/dev/null", error: "PermissionError" }],
    ] as const) assert.equal(hooked(os, e).skip, "unreadable-input", JSON.stringify(e));
  });
});

describe("secrets", () => {
  /** The value of each place is token-shaped; `req` puts it there. */
  const places: { name: string; env?: (tok: string) => Record<string, string>; req: (r: Repo, tok: string) => Record<string, unknown> }[] = [
    { name: "environment", env: (tok) => ({ HC_SESSION: tok }), req: () => ({ op: "copy", args: { src: "a.txt", dst: "b.txt" } }) },
    { name: "child output", req: (r, tok) => ({ op: "worktree_remove", args: { path: worktree(r, "wt", tok) } }) },
    { name: "stdin", req: (_r, tok) => ({ op: "copy", args: { src: "a.txt", dst: "b.txt" }, note: tok }) },
    { name: "copied file content", req: (r, tok) => (write(r, "s.txt", `x ${tok} y\n`), { op: "copy", args: { src: "s.txt", dst: "b.txt" } }) },
    { name: "name in an existence entry", req: (r, tok) => (write(r, tok, "x\n"), { op: "copy", args: { src: "a.txt", dst: tok } }) },
  ];
  for (const p of places) {
    test(`${p.name}: no trace in the stored record, its blobs and what the replay leaves`, async (t) => {
      const py = await needPython(t);
      if (!py) return;
      const r = makeRepo();
      const tok = token(p.name);
      const { ref } = call(py, r, p.req(r, tok), p.env?.(tok));
      const text = fs.readFileSync(recordFile(r, ref), "utf8");
      assert.equal(stored(r, ref).flags2.masked, true);
      if (p.name.startsWith("name in")) assert.ok(stored(r, ref).lists.some((l) => /^«masked:[0-9a-f]{16}»$/.test(l.names[0] ?? "")), text);
      appendOutcome(r.pdir, await shadow(r, ref, py));
      const files = filesBelow(r.pdir);
      assert.ok(files.size > 3);
      assert.deepEqual(holding(files, tok), []);
      assert.deepEqual(holding(files, TERMINAL), []);
    });
  }
  test("a value that spans a path separator leaves no tail in the record", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const r = makeRepo();
    const dst = "token=firsthalf9/secondhalf7";
    write(r, dst, "x\n");
    const { answer, ref } = call(py, r, { op: "copy", args: { src: "a.txt", dst } });
    assert.equal(answer.precondition, "dst_exists");
    assert.ok(stored(r, ref).lists.length > 0, "the source is still noted");
    const files = filesBelow(r.pdir);
    assert.deepEqual([...holding(files, "firsthalf9"), ...holding(files, "secondhalf7")], []);
  });
  test("restored names and stand-ins stay out of every file the replay command leaves, also after a failed replay", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const r = makeRepo();
    write(r, LONG("n"), `${git(r, "rev-parse", "HEAD")}\n`);
    call(py, r, { op: "copy", args: { src: LONG("n"), dst: "b.txt" } });
    const failing = call(py, r, { op: "copy", args: { src: LONG("n"), dst: "c.txt" } }).ref;
    const j = stored(r, failing);
    fs.writeFileSync(recordFile(r, failing), JSON.stringify({ ...j, exit: 9 }));
    const before = filesBelow(r.pdir);
    const said: string[] = [];
    const run = (...argv: string[]): Promise<number> => cli(argv, (s) => said.push(s), (s) => said.push(s), () => ({ agentDir: r.agent, now: new Date() }));
    assert.equal(await run("replay", "--module", "safe_ops"), 0, said.join(""));
    assert.equal(await run("status", "--module", "safe_ops"), 0);
    assert.match(said.join(""), /^copy: faithful 1, masked 1, unfaithful 0, stale 0, skipped 0$/m);
    const all = filesBelow(r.pdir);
    const placeholders = new Set([...all.values()].flatMap((b) => b.toString("utf8").match(PH) ?? []));
    assert.ok(placeholders.size >= 3, "terminal id, name and commit id are hidden");
    for (const ph of placeholders) assert.deepEqual(holding(all, standIn(ph)), []);
    const added = new Map([...all].filter(([f, b]) => !before.get(f)?.equals(b)));
    assert.ok([...added.keys()].some((f) => f.endsWith("safe_ops.jsonl")));
    assert.deepEqual(holding(added, LONG("n")), []);
    assert.doesNotMatch(said.join(""), new RegExp(LONG("n")));
    const tmp = path.join(shadowDir(r.pdir), "tmp");
    assert.deepEqual(fs.existsSync(tmp) ? [...filesBelow(tmp).keys()] : [], []);
  });
});

describe("counts per operation", () => {
  test("safe_ops operations of the port are named; every other name is other", () => {
    const op = (module: string, stdin: string): string => opOfRecord(module, { ...emptyRecord(), stdin });
    for (const n of SAFE_OPS_NAMES) assert.equal(op("safe_ops", JSON.stringify({ op: n })), ["worktree_add", "commit_ci"].includes(n) ? "other" : n);
    for (const s of ['{"op":"pr_create"}', '{"op":"/x/y"}', '{"op":3}', "no json", ""]) assert.equal(op("safe_ops", s), "other", s);
    assert.equal(op("pr_ops", '{"op":"copy"}'), "other");
  });
  test("the names are the keys of OPS in safe_ops.py", async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const o = execFileSync(py.executable, ["-B", "-c", "import json, sys; sys.path.insert(0, sys.argv[1]); import safe_ops; print(json.dumps(sorted(safe_ops.OPS)))", path.dirname(SCRIPT)], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(o), [...SAFE_OPS_NAMES].sort());
  });
  test("status --module prints each record once by its latest outcome, numbers and operation names only", async () => {
    const w = world();
    const line = (id: string, over: Partial<OutcomeLine>): OutcomeLine => ({
      v: 1, at: "2026-03-01T00:00:00.000Z", id: id.repeat(64), idNoHash: id, module: "safe_ops", op: "copy", recordDay: "2026-03-01", os: "linux",
      scriptHash: "s", portHash: portHash("safe_ops"), pkgVersion: "0", outcome: "skipped", reason: "no-port", faithful: true, ms: 1, ...over,
    });
    for (const l of [
      line("a", { outcome: "masked", faithful: false, reason: undefined }),
      line("a", { at: "2026-03-02T00:00:00.000Z" }), // the same record, replayed again
      line("b", { outcome: "masked", faithful: false }),
      line("c", { op: "move", outcome: "unfaithful", faithful: false, reason: "stdout" }),
      line("d", { op: "move", outcome: "stale", faithful: false }),
      line("e", { op: "move", outcome: "skipped", faithful: false, reason: "timeout" }),
      line("f", { op: "/some/path" }),
      line("0", { portHash: "older" }),
    ]) appendOutcome(w.pdir, l);
    let o = "";
    const run = (...argv: string[]): Promise<number> => cli(argv, (s) => (o += s), (s) => (o += s), () => ({ agentDir: w.agent, now: new Date() }));
    assert.equal(await run("status", "--module", "safe_ops"), 0);
    const [head, ...ops] = o.trimEnd().split("\n");
    assert.ok(head!.startsWith(`safe_ops: port ${portHash("safe_ops").slice(0, 8)}`), head);
    assert.deepEqual(ops, [
      "copy: faithful 1, masked 1, unfaithful 0, stale 0, skipped 0",
      "move: faithful 0, masked 0, unfaithful 1, stale 1, skipped 1",
      "other: faithful 1, masked 0, unfaithful 0, stale 0, skipped 0",
    ]);
    o = "";
    assert.equal(await run("status"), 0);
    assert.doesNotMatch(o, /^copy:/m, "without --module the list stays one line per module");
  });
});
