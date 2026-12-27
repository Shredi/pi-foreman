// A child foreman session whose watched PR merged removes its worktree and branch when a close comes after the merge:
// a parent's `foreman:close` (the merge was seen by the watch's merged event, or the watch ended silently in the
// pre-close refresh). A merge itself starts no close. Real PrWatches, real CloseFlow, real selfFinish and the real
// foreman_close.py on temp git repositories; the cleanup spawn is recorded, never run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { CloseFlow } from "../close.ts";
import type { CloseDeps, CloseReport, CloseRequest } from "../close.ts";
import { latestWatches, PrWatches, PRWATCH_ENTRY } from "../prwatch.ts";
import type { Timers, WatchRecord, WatchSnapshot } from "../prwatch.ts";
import type { PrKey } from "../prhost.ts";
import type { SafeOpOutcome } from "../safeops.ts";
import { samePath, selfFinish, selfFinishForClose } from "../selffinish.ts";
import { storeFromPoll } from "./_storefake.ts";
import { GIT_HOUSEKEEPING_OFF } from "./_git-housekeeping.mjs";
import { strRaw } from "../strof.ts";

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "..", "scripts", "foreman_close.py");
const PY = process.env.PI_FOREMAN_PYTHON || (process.platform === "win32" ? "python" : "python3");
const K: PrKey = { host: "github.com", repo: "acme/app", n: 7 };
const snap = (state: WatchSnapshot["state"] = "open"): WatchSnapshot => ({ state, mergeable: "mergeable", head: "abcdef0123456789", base: "main", updatedAt: "t0", runs: [] });

const cleanEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_CONFIG_")));
const EMPTY_GITCONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pf-gitcfg-")), "gitconfig");
fs.writeFileSync(EMPTY_GITCONFIG, "");
// cleanEnv drops the preload's git housekeeping settings; the template is committed and then copied, so they are set again here (see _hermetic-env.mjs).
const NO_HOUSEKEEPING = Object.fromEntries([["GIT_CONFIG_COUNT", String(GIT_HOUSEKEEPING_OFF.length)], ...GIT_HOUSEKEEPING_OFF.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])]);
const run = (cmd: string, args: string[], cwd: string): string => execFileSync(cmd, args, { cwd, encoding: "utf8", env: { ...cleanEnv(), ...NO_HOUSEKEEPING, GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
const git = (cwd: string, ...args: string[]): string => run("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], cwd);
const py = (args: string[]): Promise<string> => new Promise((resolve) => execFile(PY, ["-E", "-s", SCRIPT, ...args], { encoding: "utf8", env: { ...cleanEnv(), GIT_CONFIG_GLOBAL: EMPTY_GITCONFIG } }, (_err, stdout) => resolve(String(stdout))));
const ran = (result: Record<string, unknown>): SafeOpOutcome => ({ kind: "ran", result });

/** main checkout `repo`, the round's worktree `wt` on branch `feat` (the session's cwd) whose commit was squash-merged into main. */
function buildTemplate() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-merged-cleanup-tpl-")));
  const state = path.join(root, "agent", "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  const origin = path.join(root, "origin.git");
  run("git", ["init", "-q", "--bare", "-b", "main", origin], root);
  const repo = path.join(root, "repo");
  run("git", ["clone", "-q", origin, repo], root);
  git(repo, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README"), "x\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".workflow/\n*.env\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "push", "-q", "-u", "origin", "main");
  const wt = path.join(root, "repo.worktrees", "feat");
  git(repo, "worktree", "add", "-q", "-b", "feat", wt);
  fs.writeFileSync(path.join(wt, "f.txt"), "feature\n");
  git(wt, "add", "f.txt");
  git(wt, "commit", "-q", "-m", "feature");
  const tip = git(wt, "rev-parse", "HEAD");
  git(repo, "merge", "--squash", "feat");
  git(repo, "commit", "-q", "-m", "feature (squash)");
  git(repo, "push", "-q", "origin", "main");
  fs.mkdirSync(path.join(wt, ".workflow"), { recursive: true });
  fs.writeFileSync(path.join(wt, ".workflow", "LEDGER-x.md"), "# ledger\n");
  return { root, tip };
}

// One template repository per test file (built on first use); each test gets a copy, so the git calls are spent once.
let template: ReturnType<typeof buildTemplate> | null = null;
process.on("exit", () => {
  if (template) fs.rmSync(template.root, { recursive: true, force: true });
});

/** Every spelling of an absolute path that git may write: native separators and forward slashes (Windows git writes `C:/x`). */
const spellings = (p: string, sep: string): string[] => [...new Set([p, p.split(sep).join("/")])];
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with `from` replaced by `to` in each spelling, the replacement in the matching spelling (case-insensitive on Windows: drive letter). */
function rewriteRoot(text: string, from: string, to: string, sep: string = path.sep, ci: boolean = process.platform === "win32"): string {
  let out = text;
  const target = spellings(to, sep);
  spellings(from, sep).forEach((s, i) => {
    out = out.replace(new RegExp(escapeRe(s), ci ? "gi" : "g"), () => target[Math.min(i, target.length - 1)]);
  });
  return out;
}

/** Rewrites a copied git link file. The copy keeps the template's attributes: git for Windows marks a worktree's `.git` file hidden, and a truncating open (`w`) of such an existing file fails with EPERM, so the file is removed and written new. */
const writeLinkFile = (f: string, text: string): void => {
  fs.rmSync(f, { force: true });
  fs.writeFileSync(f, text);
};

/** A copy of the template repository (the absolute paths in the copied git files rewritten, no git call), or a `lite` world: the directories only, for a test that uses the fake self-finish. */
function world(lite = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-merged-cleanup-")));
  const repo = path.join(root, "repo");
  const wt = path.join(root, "repo.worktrees", "feat");
  let tip = "0".repeat(40);
  if (lite) fs.mkdirSync(path.join(wt, ".workflow"), { recursive: true });
  else {
    template ??= buildTemplate();
    fs.cpSync(template.root, root, { recursive: true, preserveTimestamps: true });
    for (const f of [path.join(repo, ".git", "config"), path.join(repo, ".git", "worktrees", "feat", "gitdir"), path.join(wt, ".git")]) {
      const text = rewriteRoot(fs.readFileSync(f, "utf8"), template.root, root);
      for (const s of spellings(template.root, path.sep)) {
        const hit = process.platform === "win32" ? text.toLowerCase().includes(s.toLowerCase()) : text.includes(s);
        assert.ok(!hit, `${f} still points at the template (${s})`);
      }
      writeLinkFile(f, text);
    }
    tip = template.tip;
  }
  const state = path.join(root, "agent", "pi-foreman", "state");
  fs.mkdirSync(state, { recursive: true });
  const handoff = path.join(root, "handoffs", "20261102-120000-demo");
  fs.mkdirSync(handoff, { recursive: true });
  return { root, state, repo, wt, tip, handoff, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
type World = ReturnType<typeof world>;

interface RigOpts {
  /** What the pre-close pr_status says (default: merged). */
  fresh?: "open" | "merged" | "closed";
  report?: CloseReport;
  /** The PR head commit the self-finish's pr_status reports (default: the worktree's tip at the start). */
  headSha?: string;
  /** The result file is a real file (the stub and the appended section land on disk too), as in a real session. */
  disk?: boolean;
  /** A fake self-finish that starts the cleanup of `wt` and `feat` without any check (for a test that asserts nothing on git). */
  fake?: boolean;
  closeScript?: typeof py;
  /** The pre-close pr_status waits for this promise. */
  gate?: Promise<void>;
}

/** A real PrWatches (child, the tracker's store a fake) and a CloseFlow with the real selfFinish, wired as index.ts does. */
function rig(w: World, o: RigOpts = {}) {
  const log: string[] = [];
  const files = new Map<string, string>();
  const spawned: string[][] = [];
  const remote: [string, string | undefined][] = [];
  const sent: unknown[] = [];
  const merged: unknown[] = [];
  let runs = 0;
  let waits: { id: string; kind: string; note: string }[] = [];
  let poll: WatchSnapshot = snap();
  let armed: (() => void) | null = null;
  const timers: Timers = { set: (fn) => ((armed = fn), 0), clear: () => undefined };
  let flow: CloseFlow;
  const ctx = { isIdle: () => true, shutdown: () => void log.push("shutdown") };
  const watches = new PrWatches({
    storeEntry: storeFromPoll(async () => ({ snap: poll })),
    send: (m) => void sent.push(m),
    idle: () => true,
    trace: () => undefined,
    intervalMs: () => 5000,
    now: () => 0,
    timers,
    child: () => true,
    fresh: async () => {
      await o.gate;
      return o.fresh ?? "merged";
    },
    onMerged: (i) => void merged.push(i), // a merge starts no close; it is only recorded
  });
  const deps: CloseDeps = {
    activeWaits: () => waits,
    activeRuns: () => runs,
    sendUserMessage: (t) => void log.push(`prompt:${t}`),
    runSync: async () => ({ text: "sync ok", ok: true }),
    retro: async () => "",
    reply: (to, t) => void log.push(`reply:${to}:${t}`),
    notify: (t) => void log.push(`notify:${t}`),
    trace: (r) => void log.push(`trace:${strRaw(r.decision)}`),
    markCause: () => undefined,
    writeStub: (f, t) => {
      files.set(f, t);
      if (o.disk) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, t);
      }
    },
    exists: (f) => files.has(f),
    setTimer: () => () => undefined,
    report: o.report ? async () => o.report! : undefined,
    remoteReply: (kind, arg) => void remote.push([kind, arg]),
    watchedPrs: () => watches.numbers(),
    refreshWatched: () => watches.refresh(),
    mergedPr: () => watches.mergedPrs().at(-1)?.n ?? null,
    mergedOwn: (n) => watches.mergedOwn(n),
    appendResult: (f, t) => {
      files.set(f, (files.get(f) ?? "") + t);
      if (o.disk) fs.appendFileSync(f, t);
    },
    selfFinish: (req) =>
      o.fake
        ? Promise.resolve({ lines: ["cleanup: started (fake)"], spawn: () => void spawned.push(["--ws", w.wt, "--branch", "feat"]) })
        : selfFinish({
        cwd: w.wt, handoff: w.handoff, sessionId: "child-1", stateDir: w.state, pid: 99999999, trusted: false, sinceMs: Date.now() - 60_000,
        status: async () => ran({ state: "merged", headRefName: "feat", baseRef: "main", headSha: o.headSha ?? w.tip }),
        git: async (a, dir) => git(dir ?? w.wt, ...a),
        closeScript: o.closeScript ?? py,
        spawnCleanup: (a) => void spawned.push(a),
      }, req.pr!.n),
  };
  flow = new CloseFlow(deps);
  const idle = () => new Promise((r) => setImmediate(r));
  /** The watch's tick sees the merged PR (the tracker's stored snapshot says merged). */
  const merge = async (): Promise<void> => {
    poll = snap("merged");
    armed!();
    for (let i = 0; i < 1000 && watches.has(K); i++) await idle();
    await idle();
  };
  /** Send a close request and drive it through the model turn and the settle, as the close sequence expects. */
  const close = async (req: CloseRequest): Promise<void> => {
    await flow.request(req, ctx);
    await idle();
    await finish();
  };
  const finish = async (): Promise<void> => {
    const prompt = log.filter((l) => l.startsWith("prompt:")).at(-1)?.slice("prompt:".length);
    if (prompt) flow.onInput(prompt, "extension");
    flow.onModelReply("stop");
    await flow.onSettled(ctx);
  };
  const setRuns = (n: number): void => void (runs = n);
  const setWaits = (x: typeof waits): void => void (waits = x);
  return { log, files, spawned, remote, sent, merged, watches, flow: () => flow, ctx, merge, close, finish, idle, setRuns, setWaits, deps };
}

const parentClose = (w: World): CloseRequest => ({ source: "intercom-parent", file: path.join(w.wt, ".workflow", "result.md"), replyTo: "parent-1" });
const replies = (log: string[]): string[] => log.filter((l) => l.startsWith("reply:parent-1:")).map((l) => l.slice("reply:parent-1:".length));
const argOf = (args: string[], flag: string): string => args[args.indexOf(flag) + 1];
const assertSpawnedFor = (w: World, spawned: string[][]): void => {
  assert.equal(spawned.length, 1, "one cleanup started");
  assert.ok(samePath(argOf(spawned[0], "--ws"), w.wt), spawned[0].join(" "));
  assert.equal(argOf(spawned[0], "--branch"), "feat");
};
const assertStays = (w: World): void => {
  assert.ok(fs.existsSync(w.wt), "worktree stays");
  assert.notEqual(git(w.repo, "branch", "--list", "feat"), "", "branch stays");
};

// ---------------------------------------------------------------- path (a): the watch's merged event (starts nothing)

/** No close prompt, no reply to the parent, no shutdown, no cleanup: a merge starts nothing. */
const assertNothingStarted = (r: ReturnType<typeof rig>): void => {
  assert.equal(r.flow().active, false, "no close is active");
  assert.ok(!r.log.some((l) => l.startsWith("prompt:") || l === "shutdown" || l.startsWith("reply:")), r.log.join("\n"));
  assert.equal(r.spawned.length, 0);
};

test("path a: the watch's merged event starts no close and is remembered; a later parent close starts the cleanup of the worktree and branch", async () => {
  const w = world();
  try {
    const r = rig(w);
    r.watches.start(K, snap());
    await r.merge();
    assert.equal(r.merged.length, 1);
    await r.idle();
    assertNothingStarted(r);
    assert.deepEqual(r.watches.mergedPrs().map((k) => k.n), [7]);
    await r.close(parentClose(w));
    assertSpawnedFor(w, r.spawned);
    assert.match(r.files.get(parentClose(w).file) ?? "", /## Merge cleanup/);
  } finally {
    w.cleanup();
  }
});

test("path a: a merge while a child run is active starts nothing and tells the parent nothing", async () => {
  const w = world(true);
  try {
    const r = rig(w, { fake: true });
    r.setRuns(1);
    r.watches.start(K, snap());
    await r.merge();
    await r.idle();
    assertNothingStarted(r);
    assert.deepEqual(r.watches.mergedPrs().map((k) => k.n), [7]);
  } finally {
    w.cleanup();
  }
});

test("path a: after a merge, a parent close is refused while the run is active, and runs the cleanup once the run ended", async () => {
  const w = world(true);
  try {
    const r = rig(w, { fake: true });
    r.setRuns(1);
    r.watches.start(K, snap());
    await r.merge();
    await r.idle();
    assert.equal(r.spawned.length, 0);
    await r.flow().request(parentClose(w), r.ctx);
    assert.ok(replies(r.log).some((t) => t.startsWith("pi-foreman: close refused: 1 child run(s) still active")), replies(r.log).join("\n"));
    assert.equal(r.flow().active, false);
    r.setRuns(0);
    await r.close(parentClose(w));
    assertSpawnedFor(w, r.spawned);
    const out = replies(r.log);
    assert.ok(out.at(-1)!.startsWith("foreman:closed "), out.join("\n"));
  } finally {
    w.cleanup();
  }
});

// ---------------------------------------------------------------- path (b): the parent's foreman:close after the merge

test("path b: the pre-close pr_status ends the merged watch, and the parent's close runs the cleanup of the worktree and branch", async () => {
  const w = world();
  try {
    const r = rig(w);
    r.watches.start(K, snap());
    await r.close(parentClose(w));
    assert.equal(r.watches.has(K), false);
    assert.equal(r.merged.length, 0, "the refresh stays silent: no onMerged");
    assert.equal(r.sent.length, 0, "and sends nothing to the model");
    assertSpawnedFor(w, r.spawned);
    assert.match(r.files.get(parentClose(w).file) ?? "", /## Merge cleanup/);
    assert.ok(replies(r.log).at(-1)!.startsWith("foreman:closed "));
  } finally {
    w.cleanup();
  }
});

test("path b: a remote parent's close runs the cleanup too; the closed notice stays the existing one", async () => {
  const w = world(true);
  try {
    const r = rig(w, { fake: true, report: { ready: true, removed: 0, handover: [], closeLine: "CLOSE: ready" } });
    r.watches.start(K, snap());
    await r.close({ source: "remote-parent", file: path.join(w.wt, ".workflow", "result.md") });
    assertSpawnedFor(w, r.spawned);
    assert.deepEqual(r.remote, [["closed", "ready"]]);
  } finally {
    w.cleanup();
  }
});

test("path b: a PR closed unmerged is not remembered; the parent's close does a plain close", async () => {
  const w = world(true);
  try {
    const r = rig(w, { fake: true, fresh: "closed" });
    r.watches.start(K, snap());
    await r.close(parentClose(w));
    assert.deepEqual(r.watches.mergedPrs(), []);
    assert.equal(r.spawned.length, 0);
    assert.ok(!r.log.some((l) => l.includes("merged, closing")));
    assert.ok(!(r.files.get(parentClose(w).file) ?? "").includes("## Merge cleanup"));
  } finally {
    w.cleanup();
  }
});

test("a close without any watched PR does a plain close: no self-finish, nothing spawned", async () => {
  const w = world(true);
  try {
    const r = rig(w, { fake: true });
    await r.close(parentClose(w));
    assert.equal(r.spawned.length, 0);
    assert.deepEqual(replies(r.log).map((t) => t.split(" ")[0]), ["foreman:closed"]);
  } finally {
    w.cleanup();
  }
});

test("a refused self-finish reaches the requester as its own reply before the foreman:closed line, which stays unchanged", async () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.wt, "dirty.txt"), "d\n");
    const r = rig(w, { report: { ready: false, removed: 0, handover: [], closeLine: "CLOSE: open" } });
    r.watches.start(K, snap(), null, false, true);
    await r.close(parentClose(w));
    const out = replies(r.log);
    assert.equal(out.length, 2, out.join("\n"));
    assert.ok(out[0].startsWith("PR #7 merged, closing (") && out[0].includes("cleanup: not started (worktree_dirty"), out[0]);
    assert.ok(!out[0].includes("\n"));
    assert.equal(out[1], `foreman:closed ${parentClose(w).file} CLOSE: open`);
    assert.equal(r.spawned.length, 0);
    assertStays(w);
  } finally {
    w.cleanup();
  }
});

test("a merge with a pending wait that cannot be cancelled starts nothing, the merged PR stays remembered, the parent's close is refused on the wait, and succeeds once the wait ended", async () => {
  const w = world(true);
  try {
    const r = rig(w, { fake: true });
    r.setWaits([{ id: "w1", kind: "pr", note: "" }]);
    r.watches.start(K, snap());
    await r.merge();
    await r.idle();
    assertNothingStarted(r);
    assert.deepEqual(r.watches.mergedPrs().map((k) => k.n), [7]);
    await r.flow().request(parentClose(w), r.ctx);
    assert.ok(replies(r.log).some((t) => t.startsWith("pi-foreman: close refused: 1 foreman_wait pending (w1 pr)")), replies(r.log).join("\n"));
    assert.equal(r.spawned.length, 0);
    r.setWaits([]);
    await r.close(parentClose(w));
    assertSpawnedFor(w, r.spawned);
    assert.ok(replies(r.log).at(-1)!.startsWith("foreman:closed "));
  } finally {
    w.cleanup();
  }
});

test("a merge seen while the parent's close checks the PR status: the parent hears no refusal, one foreman:closed, one cleanup", async () => {
  const w = world(true);
  try {
    let release!: () => void;
    const r = rig(w, { fake: true, gate: new Promise<void>((res) => void (release = res)) });
    r.watches.start(K, snap());
    const closing = Promise.resolve(r.flow().request(parentClose(w), r.ctx));
    await r.idle();
    await r.merge(); // the watch's merged event during the status check starts nothing
    assert.equal(r.merged.length, 1);
    release();
    await closing;
    await r.idle();
    await r.finish();
    const out = replies(r.log);
    assert.ok(!out.some((t) => t.includes("close refused")), out.join("\n"));
    assert.equal(out.filter((t) => t.startsWith("foreman:closed ")).length, 1, out.join("\n"));
    assert.equal(r.spawned.length, 1);
  } finally {
    w.cleanup();
  }
});

// ---------------------------------------------------------------- uncommitted files of another repository (item 3)

test("a dirty repository outside the round (CLOSE: open) does not keep the worktree, with or without a merge seen first", async () => {
  const other = world();
  try {
    fs.writeFileSync(path.join(other.repo, "unrelated.txt"), "dirty\n");
    const open: CloseReport = { ready: false, removed: 0, handover: [], closeLine: "CLOSE: open" };
    for (const path_ of ["a", "b"]) {
      const w = world();
      try {
        const r = rig(w, { report: open });
        r.watches.start(K, snap());
        if (path_ === "a") {
          await r.merge();
          await r.idle();
        }
        await r.close(parentClose(w));
        assertSpawnedFor(w, r.spawned);
      } finally {
        w.cleanup();
      }
    }
  } finally {
    other.cleanup();
  }
});

test("batch close: a dirty worktree stays, named with its next step in the reply and warning; its result is not kept elsewhere", async () => {
  const w = world();
  try {
    const other = path.join(w.root, "repo.worktrees", "clean");
    git(w.repo, "worktree", "add", "-qb", "clean", other);
    git(other, "commit", "--allow-empty", "-qm", "second merge");
    const tip = git(other, "rev-parse", "HEAD");
    git(w.repo, "merge", "--ff-only", "clean");
    fs.writeFileSync(path.join(w.wt, "dirty.txt"), "dirty\n");
    const r = rig(w, { disk: true });
    const notes: [string, string][] = [];
    r.deps.notify = (line, level) => void notes.push([line, level]);
    const first = { ...K, n: 8 };
    r.watches.start(first, snap(), null, false, true);
    r.watches.start(K, snap(), null, false, true);
    r.deps.selfFinish = () => selfFinishForClose({
      cwd: w.wt, handoff: w.handoff, sessionId: "child-1", stateDir: w.state, pid: 0, trusted: false,
      status: async (n) => ran({ state: "merged", baseRef: "main", headRefName: n === 7 ? "feat" : "clean", headSha: n === 7 ? w.tip : tip }),
      git: async (a, dir) => git(dir ?? w.wt, ...a), closeScript: py, spawnCleanup: (a) => void r.spawned.push(a),
    }, 7, r.watches.mergedCreatedPrs(), async () => K);
    const req = parentClose(w);
    await r.close(req);
    const reply = replies(r.log);
    assert.match(reply[0], /^PRs #7, #8 merged, closing .*cleanup: not started \(worktree_dirty\)/);
    assert.match(reply[0], /commits or discards the changes/);
    assert.ok(reply[0].includes(w.wt.replace(/\\/g, "/")) || reply[0].includes(w.wt));
    assert.equal(reply.at(-1), `foreman:closed ${req.file}`);
    assert.ok(notes.some(([line, level]) => level === "warning" && line.includes("worktree_dirty") && line.includes("commits or discards")), JSON.stringify(notes));
    assert.deepEqual(fs.readdirSync(w.handoff).filter((n) => n.endsWith(".md")), []);
    assert.match(fs.readFileSync(path.join(w.handoff, "workflow", "result.md"), "utf8"), /## Merge cleanup/);
    assert.equal(r.spawned.length, 1);
    assert.equal(argOf(r.spawned[0], "--branch"), "clean");
    await py(r.spawned[0]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.handoff, "cleanup-2.json"), "utf8")).status, "removed");
    assert.ok(fs.existsSync(w.wt));
    assert.ok(!fs.existsSync(other));
  } finally {
    w.cleanup();
  }
});

for (const state of ["missing", "existing", "same", "unwritable", "linked"] as const) {
  test(`remote merge cleanup appends to the handoff before the closed notice (${state})`, async (t) => {
    const w = world();
    try {
      const mirror = path.join(w.handoff, "result.md");
      const victim = path.join(w.root, "not-the-result.md");
      const result = state === "same" ? mirror : path.join(w.wt, ".workflow", "remote-result.md");
      if (state === "existing" || state === "same") fs.writeFileSync(mirror, "earlier result\n");
      if (state === "unwritable") fs.mkdirSync(mirror);
      if (state === "linked") {
        fs.writeFileSync(victim, "untouched\n");
        try { fs.symlinkSync(victim, mirror); } catch { t.skip("symlinks unavailable"); return; }
      }
      const r = rig(w, { disk: true, report: { ready: true, removed: 0, handover: [], closeLine: "CLOSE: ready" } });
      r.deps.remoteHandoff = w.handoff;
      if (state === "same") r.deps.exists = fs.existsSync;
      const warnings: string[] = [];
      r.deps.notify = (line, level) => { if (level === "warning") warnings.push(line); };
      let atNotice = "";
      r.deps.remoteReply = (kind, arg) => {
        r.remote.push([kind, arg]);
        if (state !== "unwritable" && fs.existsSync(mirror)) atNotice = fs.readFileSync(mirror, "utf8");
        assert.equal(r.spawned.length, 0, "the detached process starts after the notice");
      };
      r.watches.start(K, snap(), null, false, true);
      await r.close({ source: "remote-parent", file: result });
      assert.deepEqual(r.remote, [["closed", "ready"]]);
      assertSpawnedFor(w, r.spawned);
      if (state === "linked" || state === "unwritable") {
        assert.ok(warnings.some((line) => /could not append.*[Rr]esult/.test(line)), warnings.join("\n"));
        if (state === "linked") assert.equal(atNotice, "untouched\n");
      } else {
        assert.equal(atNotice.match(/^## Merge cleanup$/gm)?.length, 1);
        assert.match(atNotice, /removed after this session exits .*cleanup\.json/);
        if (state !== "missing") assert.ok(atNotice.startsWith("earlier result\n"));
      }
    } finally {
      w.cleanup();
    }
  });
}

function remoteMergeRig(w: World, handoff: string) {
  const r = rig(w, { disk: true, fake: true });
  const warnings: string[] = [];
  r.deps.remoteHandoff = handoff;
  r.deps.exists = fs.existsSync;
  r.deps.notify = (line, level) => { if (level === "warning") warnings.push(line); };
  r.watches.start(K, snap(), null, false, true);
  return { ...r, warnings };
}

const APPEND_WARNING = /could not append Merge cleanup to the remote handoff result/;

test("remote merge cleanup cleans the handoff path in an append failure notice", async (t) => {
  const w = world(true);
  t.after(w.cleanup);
  const handoff = path.join(w.root, "missing-\u202e\u2028");
  const r = remoteMergeRig(w, handoff);
  await r.close({ source: "remote-parent", file: path.join(w.wt, ".workflow", "result.md") });
  const warning = r.warnings.find((line) => APPEND_WARNING.test(line)) ?? "";
  assert.ok(warning.includes(path.join(w.root, "missing-??")), warning);
  assert.doesNotMatch(warning, /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u);
  assert.deepEqual(r.remote, [["closed", undefined]]);
});

test("the close notice cleans a handover path returned by Python", async (t) => {
  const w = world(true);
  t.after(w.cleanup);
  const pathFromPython = path.join(w.root, "kept-\n\x1b\u202e\udcff");
  const r = rig(w, { fake: true, report: { ready: false, removed: 0, closeLine: "CLOSE: open", handover: [{ path: pathFromPython, reason: "worktree_remains: leftover" }] } });
  await r.close(parentClose(w));
  assert.ok(r.log.some((line) => line.startsWith("notify:") && line.includes(`handover: ${path.join(w.root, "kept-????")} — worktree_remains: leftover`)));
});

for (const state of ["linked ancestor", "requested alias", "requested real path", "missing result", "missing requested alias"] as const) {
  test(`remote merge cleanup resolves handoff aliases: ${state}`, async (t) => {
    const w = world(true);
    t.after(w.cleanup);
    const alias = path.join(w.root, "handoffs-alias");
    fs.symlinkSync(path.dirname(w.handoff), alias, process.platform === "win32" ? "junction" : "dir");
    const aliasedHandoff = path.join(alias, path.basename(w.handoff));
    const mirror = path.join(w.handoff, "result.md");
    const aliasedMirror = path.join(aliasedHandoff, "result.md");
    const separate = path.join(w.wt, ".workflow", "remote-result.md");
    const file = state === "requested real path" ? mirror : state === "requested alias" || state === "missing requested alias" ? aliasedMirror : separate;
    if (!state.startsWith("missing")) fs.writeFileSync(mirror, "earlier result\n");
    const r = remoteMergeRig(w, state === "requested alias" || state === "missing requested alias" ? w.handoff : aliasedHandoff);
    if (state === "missing requested alias") r.deps.writeStub = () => { throw new Error("stub unavailable"); };
    let atNotice = "";
    r.deps.remoteReply = (kind, arg) => {
      r.remote.push([kind, arg]);
      if (fs.existsSync(mirror)) atNotice = fs.readFileSync(mirror, "utf8");
    };
    await r.close({ source: "remote-parent", file });
    assert.deepEqual(r.remote, [["closed", undefined]]);
    assert.equal((atNotice.match(/^## Merge cleanup$/gm) ?? []).length, 1);
    assert.deepEqual(r.warnings, []);
    if (file !== separate) assert.equal(r.files.has(file), false, "only the guarded append writes the section");
  });
}

for (const state of ["linked handoff directory", "linked result.md", "hard-linked result.md"] as const) {
  test(`remote merge cleanup refuses ${state} without stopping close`, async (t) => {
    const w = world(true);
    t.after(w.cleanup);
    const alias = path.join(w.root, "linked");
    const handoffLink = state === "linked handoff directory";
    fs.symlinkSync(handoffLink ? w.handoff : path.dirname(w.handoff), alias, process.platform === "win32" ? "junction" : "dir");
    const handoff = handoffLink ? alias : path.join(alias, path.basename(w.handoff));
    const file = path.join(w.handoff, "result.md");
    const target = handoffLink ? file : path.join(w.root, "untouched.md");
    fs.writeFileSync(target, "untouched\n");
    if (state === "linked result.md") {
      try { fs.symlinkSync(target, file, "file"); }
      catch (err) {
        if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EPERM") throw err;
        t.skip("file symlinks require Windows Developer Mode or administrator rights");
        return;
      }
    }
    if (state === "hard-linked result.md") fs.linkSync(target, file);
    const r = remoteMergeRig(w, handoff);
    await r.close({ source: "remote-parent", file });
    assert.equal(fs.readFileSync(target, "utf8"), "untouched\n");
    const warning = r.warnings.find((line) => APPEND_WARNING.test(line));
    assert.match(warning ?? "", handoffLink ? /directory is linked/ : /result is not a plain file/);
    assert.deepEqual(r.remote, [["closed", undefined]]);
    assert.ok(r.log.includes("shutdown"));
    assertSpawnedFor(w, r.spawned);
  });
}

for (const state of ["directory replaced", "file replaced", "file created"] as const) {
  test(`remote merge cleanup refuses a handoff race: ${state}`, async (t) => {
    const w = world(true);
    t.after(w.cleanup);
    const mirror = path.join(w.handoff, "result.md");
    if (state !== "file created") fs.writeFileSync(mirror, "untouched\n");
    const open = fs.openSync;
    let raced = false;
    const patch = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (!raced && args[0] === mirror) {
        raced = true;
        if (state === "directory replaced") {
          const moved = `${w.handoff}-moved`;
          fs.renameSync(w.handoff, moved);
          fs.mkdirSync(w.handoff);
          fs.renameSync(path.join(moved, "result.md"), mirror); // the file inode stays the same
        } else {
          if (state === "file replaced") fs.renameSync(mirror, `${mirror}.moved`);
          fs.writeFileSync(mirror, "untouched\n");
        }
      }
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      const r = remoteMergeRig(w, w.handoff);
      await r.close({ source: "remote-parent", file: path.join(w.wt, ".workflow", "remote-result.md") });
      assert.equal(raced, true);
      assert.equal(fs.readFileSync(mirror, "utf8"), "untouched\n");
      assert.ok(r.warnings.some((line) => APPEND_WARNING.test(line)), r.warnings.join("\n"));
      assert.deepEqual(r.remote, [["closed", undefined]]);
      assert.ok(r.log.includes("shutdown"));
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

// ---------------------------------------------------------------- the refusals that protect work stay (item 5)

test("a required archive omission is reported and no detached cleanup is started", async () => {
  const w = world();
  try {
    const outside = path.join(w.root, "outside");
    const link = path.join(w.wt, ".workflow", "node_modules");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const r = rig(w, { disk: true });
    r.watches.start(K, snap(), null, false, true);
    const req = parentClose(w);
    await r.close(req);
    assert.deepEqual(r.spawned, []);
    assertStays(w);
    const refusal = /cleanup: not started \(archive_left_out: 1 links\)/;
    assert.match(fs.readFileSync(req.file, "utf8"), refusal);
    assert.match(replies(r.log)[0], refusal);
  } finally {
    w.cleanup();
  }
});

function assertCleanArchiveRefusal(r: ReturnType<typeof rig>, req: CloseRequest, leftOut: string[]) {
  const left = `workflow archive left out: ${leftOut.join("; ")}`;
  const reason = `cleanup: not started (archive_left_out: ${leftOut.join("; ")})`;
  assert.deepEqual(r.spawned, []);
  const result = fs.readFileSync(req.file, "utf8").split("## Merge cleanup\n")[1];
  const notice = r.log.find((l) => l.startsWith("notify:") && l.includes("workflow archive left out:"))?.slice("notify:".length) ?? "";
  const reply = replies(r.log)[0];
  for (const [surface, text] of [["result.md", result], ["pane notice", notice], ["parent reply", reply]]) {
    assert.ok(text.includes(left), `${surface}: ${JSON.stringify(text)}`);
    assert.ok(text.includes(reason), `${surface}: ${JSON.stringify(text)}`);
    assert.doesNotMatch(text.replaceAll("\n", ""), /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u, surface);
  }
  for (const text of [result, notice]) {
    assert.equal(text.split("\n").filter((line) => line === left).length, 1);
    assert.equal(text.split("\n").filter((line) => line.startsWith(reason)).length, 1);
  }
  assert.doesNotMatch(reply, /\n/);
}

test("an over-cap filename stays on one clean line from Python through the close report", { skip: process.platform === "win32" }, async (t) => {
  const w = world();
  t.after(w.cleanup);
  const filename = path.join(w.wt, ".workflow", "LEDGER-a\nb\x1b[31m\u202ec.log");
  fs.writeFileSync(filename, "");
  fs.truncateSync(filename, 64 * 1024 * 1024 + 1);
  fs.writeFileSync(path.join(w.state, "fable-orch-model-child-1.json"), JSON.stringify({ ledger: filename }));
  fs.writeFileSync(path.join(w.state, "..", "..", "foreman.json"), JSON.stringify({ safety: { ops: { worktreeDisposable: ["*.log"] } } }));
  const left = "1 files over the 64 MiB cap: LEDGER-a?b?[31m?c.log";
  let pythonAnswer = "";
  const r = rig(w, { disk: true, closeScript: async (args) => (pythonAnswer = await py(args)) });
  r.watches.start(K, snap(), null, false, true);
  const req = parentClose(w);
  await r.close(req);
  const out = JSON.parse(pythonAnswer) as { ok: boolean; leftOut: string[]; reason: string };
  assert.deepEqual([out.ok, out.leftOut, out.reason], [false, [left], `archive_left_out: ${left}`]);
  assertCleanArchiveRefusal(r, req, [left]);
  assert.ok(fs.existsSync(filename));
});

test("the adapter cleans an untrusted archive refusal without cutting its long reason", async (t) => {
  const w = world();
  t.after(w.cleanup);
  const last = "1 files whose archive path holds a link";
  const prefix = `1 files over the 64 MiB cap: ${"long-".repeat(16)}`;
  const left = [prefix + "a\nb\x1b[31m\u202ec\u2028d\u2029e\udcff.log", last];
  const answer = { ok: false, leftOut: left, reason: `archive_left_out: ${left.join("; ")}` };
  assert.ok(answer.reason.length > 120);
  const r = rig(w, { disk: true, closeScript: async () => JSON.stringify(answer) });
  r.watches.start(K, snap(), null, false, true);
  const req = parentClose(w);
  await r.close(req);
  assertCleanArchiveRefusal(r, req, [prefix + "a?b?[31m?c?d?e?.log", last]);
});

const refused: [string, (w: World) => void, RigOpts, RegExp][] = [
  ["unmerged commits: the branch tip is ahead of the PR head commit", (w) => {
    fs.writeFileSync(path.join(w.wt, "g.txt"), "more\n");
    git(w.wt, "add", "g.txt");
    git(w.wt, "commit", "-q", "-m", "after the merge");
  }, {}, /not_merged/],
  ["a modified tracked file", (w) => fs.writeFileSync(path.join(w.wt, "f.txt"), "edited\n"), {}, /worktree_dirty/],
  ["an untracked file", (w) => fs.writeFileSync(path.join(w.wt, "new.txt"), "n\n"), {}, /worktree_dirty/],
  ["an ignored file outside the disposable list", (w) => fs.writeFileSync(path.join(w.wt, "secrets.env"), "k=v\n"), {}, /ignored_files: secrets\.env/],
];

for (const [name, mutate, o, reason] of refused) {
  test(`parent close after the merge keeps the worktree and branch: ${name}`, async () => {
    const w = world();
    try {
      const staleTip = w.tip;
      mutate(w);
      const r = rig(w, { ...o, headSha: staleTip });
      r.watches.start(K, snap(), null, false, true);
      await r.close(parentClose(w));
      assert.equal(r.spawned.length, 0);
      assertStays(w);
      const first = replies(r.log)[0];
      assert.ok(first.startsWith("PR #7 merged, closing (") && first.includes("cleanup: not started ("), first);
      assert.match(first, reason);
      assert.ok(replies(r.log).at(-1)!.startsWith("foreman:closed "));
    } finally {
      w.cleanup();
    }
  });
}

// ---------------------------------------------------------------- what the session remembers

const watchesOf = (extra: Partial<ConstructorParameters<typeof PrWatches>[0]> = {}) => {
  const sent: unknown[] = [];
  const merged: unknown[] = [];
  const entries: { watches: WatchRecord[]; merged?: PrKey[] }[] = [];
  let armed: (() => void) | null = null;
  let state: "open" | "merged" | "closed" = "open";
  let polled: WatchSnapshot["state"] = "open";
  const w = new PrWatches({
    storeEntry: storeFromPoll(async () => ({ snap: snap(polled) })),
    send: (m) => void sent.push(m),
    idle: () => true,
    trace: () => undefined,
    intervalMs: () => 5000,
    now: () => 0,
    timers: { set: (fn) => ((armed = fn), 0), clear: () => undefined },
    child: () => true,
    fresh: async () => state,
    onMerged: (i) => void merged.push(i),
    persist: (watches, mergedKeys) => void entries.push({ watches, merged: mergedKeys }),
    ...extra,
  });
  return { w, sent, merged, entries, setState: (s: typeof state) => void (state = s), armed: () => armed, setPolled: (s: WatchSnapshot["state"]) => void (polled = s) };
};

test("the pre-close refresh remembers a merged PR silently, and not a closed one", async () => {
  const m = watchesOf();
  m.w.start(K, snap());
  m.setState("closed");
  await m.w.refresh();
  assert.deepEqual(m.w.mergedPrs(), []);
  m.w.start(K, snap());
  m.setState("merged");
  await m.w.refresh();
  assert.deepEqual(m.w.mergedPrs().map((k) => k.n), [7]);
  assert.equal(m.sent.length, 0);
  assert.equal(m.merged.length, 0);
});

test("the remembered merged PR survives a reload with the watch entry", async () => {
  const m = watchesOf();
  m.w.start(K, snap());
  m.setState("merged");
  await m.w.refresh();
  const last = m.entries.at(-1)!;
  const entry = { type: "custom", customType: PRWATCH_ENTRY, data: { v: 2, piSessionId: "s1", watches: last.watches, ...(last.merged ? { merged: last.merged } : {}) } };
  const again = watchesOf();
  again.w.restore(latestWatches([entry], "s1"));
  assert.deepEqual(again.w.mergedPrs().map((k) => k.n), [7]);
});

test("a session that does not remember merged PRs stores and persists none, on both ways a watch sees the merge", async () => {
  const m = watchesOf({ rememberMerged: () => false });
  m.w.start(K, snap());
  m.setState("merged");
  await m.w.refresh();
  m.w.start(K, snap());
  m.setPolled("merged");
  m.armed()!();
  for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
  assert.equal(m.merged.length, 1, "the watch's merged event fired");
  assert.deepEqual(m.w.mergedPrs(), []);
  assert.ok(m.entries.length > 0, "the watch set was still persisted");
  assert.ok(m.entries.every((e) => (e.merged ?? []).length === 0));
});

test("a session that remembers merged PRs persists them with the watch entry", async () => {
  const m = watchesOf({ rememberMerged: () => true });
  m.w.start(K, snap());
  m.setState("merged");
  await m.w.refresh();
  assert.deepEqual(m.w.mergedPrs().map((k) => k.n), [7]);
  assert.deepEqual(m.entries.at(-1)!.merged?.map((k) => k.n), [7]);
});

// ---------------------------------------------------------------- the result file of a parent's close outlives the worktree

test("a parent's close that starts the cleanup copies the finished result file into the handoff dir and names the copy; result.md stays", async () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.handoff, "result.md"), "own result\n");
    const r = rig(w, { disk: true });
    r.watches.start(K, snap());
    const req = parentClose(w);
    await r.close(req);
    assertSpawnedFor(w, r.spawned);
    const copy = path.join(w.handoff, "result-2.md");
    assert.ok(fs.existsSync(copy), "the copy exists");
    assert.match(fs.readFileSync(copy, "utf8"), /## Merge cleanup/);
    assert.equal(fs.readFileSync(path.join(w.handoff, "result.md"), "utf8"), "own result\n");
    assert.equal(replies(r.log).at(-1), `foreman:closed ${copy}`);
  } finally {
    w.cleanup();
  }
});

test("a parent's close whose cleanup is refused copies nothing and names the original result file", async () => {
  const w = world();
  try {
    fs.writeFileSync(path.join(w.wt, "dirty.txt"), "d\n");
    const r = rig(w, { disk: true });
    r.watches.start(K, snap());
    const req = parentClose(w);
    await r.close(req);
    assert.equal(r.spawned.length, 0);
    assert.deepEqual(fs.readdirSync(w.handoff).filter((n) => n.endsWith(".md")), []);
    assert.equal(replies(r.log).at(-1), `foreman:closed ${req.file}`);
  } finally {
    w.cleanup();
  }
});

test("a failed copy of the result file does not stop the close or the cleanup; the reply names the original and a notice says so", async () => {
  const w = world();
  try {
    const r = rig(w); // the result file is not on disk: the copy fails
    r.watches.start(K, snap());
    const req = parentClose(w);
    await r.close(req);
    assertSpawnedFor(w, r.spawned);
    assert.equal(replies(r.log).at(-1), `foreman:closed ${req.file}`);
    assert.ok(r.log.some((l) => l.startsWith("notify:pi-foreman: could not keep a copy of the result file")), r.log.join("\n"));
    assert.ok(r.log.includes("shutdown"));
  } finally {
    w.cleanup();
  }
});

test("the copied git link files are rewritten in both the native and the forward-slash spelling (Windows git writes C:/x)", () => {
  const from = "C:\\Users\\a\\tpl-1";
  const to = "C:\\Users\\a\\copy-2";
  const text = `gitdir: ${from}\\repo\\.git\\worktrees\\feat\nurl = C:/Users/a/tpl-1/origin.git\n`;
  assert.equal(rewriteRoot(text, from, to, "\\", false), `gitdir: ${to}\\repo\\.git\\worktrees\\feat\nurl = C:/Users/a/copy-2/origin.git\n`);
  assert.equal(rewriteRoot("gitdir: c:/users/a/TPL-1/x", from, to, "\\", true), "gitdir: C:/Users/a/copy-2/x");
  const posix = rewriteRoot("gitdir: /tmp/tpl/x\n", "/tmp/tpl", "/tmp/copy", "/", false);
  assert.equal(posix, "gitdir: /tmp/copy/x\n");
});

test("writeLinkFile replaces an existing longer file: the read-back is the new text alone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-linkfile-"));
  try {
    const f = path.join(dir, ".git");
    fs.writeFileSync(f, "gitdir: /a/much/longer/old/path/that/the/new/text-does-not-reach\n");
    writeLinkFile(f, "gitdir: /b\n");
    assert.equal(fs.readFileSync(f, "utf8"), "gitdir: /b\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
