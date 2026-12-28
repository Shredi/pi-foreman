// Twins of test_safe_ops_workflow_cleanup.py and the archive library cases from the close tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { LoneSurrogatePathError } from "../paritykit.ts";
import { archiveWorkflow, disposableArchiveReport, offendingIgnored, SNAPSHOT_CAP } from "../safeops-archive.ts";
import { needPython } from "./_parity.ts";
import { SCRIPTS } from "./_pylib.ts";
import { git, unreadable, withFs, worktreeRig, write, type WorktreeRig } from "./_safeops.ts";

const win = process.platform === "win32";
const posix = { skip: win && "needs POSIX links, names or special files" };
const windows = { skip: !win && "junctions exist only on Windows" };
const MiB = 1024 * 1024;
const WORKFLOW = ".workflow/";
const request = (r: WorktreeRig, patterns?: string[]) => ({ workflowArchive: dest(r), ...(patterns ? { config: { worktreeDisposable: patterns } } : {}) });
const dest = (r: WorktreeRig) => path.join(r.tmp, "archive");
const note = (r: WorktreeRig, rel: string, text?: string): void => r.put(WORKFLOW + rel, text);
const at = (r: WorktreeRig, rel: string): string => path.join(r.wt, ".workflow", rel);
const evidence = "keep outside\n";

function noteLink(r: WorktreeRig, rel: string, kind: "file" | "dir" | "junction" = win ? "junction" : "dir") {
  const outside = path.join(r.tmp, "outside");
  write(outside, "data.txt", evidence);
  const target = path.join(outside, "data.txt");
  const link = at(r, rel);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(kind === "file" ? target : outside, link, kind);
  return { link, target };
}

// The link rules apply whether Git aggregates ignored or untracked .workflow/ entries.
async function inBoth(t: TestContext, run: (r: WorktreeRig) => Promise<void>): Promise<void> {
  for (const ignore of ["", ".workflow/\n"]) {
    const r = worktreeRig(t, { ignore });
    note(r, "note.md", "keep in archive\n");
    await run(r);
  }
}

async function linkRule(t: TestContext, rel: string, patterns: string[], allowed: boolean, kind?: "file" | "dir" | "junction"): Promise<void> {
  await inBoth(t, async (r) => {
    const { link, target } = noteLink(r, rel, kind);
    if (allowed) {
      const answer = await r.opRemoved(request(r, patterns));
      assert.deepEqual(answer.workflowArchive.leftOutDisposable, [WORKFLOW + rel]);
      assert.equal(fs.readFileSync(path.join(dest(r), "note.md"), "utf8"), "keep in archive\n");
      assert.equal(fs.existsSync(link), false);
    } else {
      assert.match(await r.opRefused("worktree_dirty", request(r, patterns)), /archive left out: 1 links/);
      assert.ok(fs.lstatSync(link).isSymbolicLink());
    }
    assert.equal(fs.existsSync(path.join(dest(r), rel)), false);
    assert.equal(fs.readFileSync(target, "utf8"), evidence);
  });
}

test("test_archive_remove_unlinks_file_symlink", posix, (t) => linkRule(t, "node_modules/pkg/link", ["node_modules/"], true, "file"));
test("test_archive_remove_unlinks_folder_symlink", posix, (t) => linkRule(t, "node_modules/pkg/link", ["node_modules/"], true, "dir"));
test("test_archive_remove_unlinks_junction", windows, (t) => linkRule(t, "node_modules/pkg/link", ["node_modules/"], true, "junction"));
test("test_link_outside_disposable_folder_blocks_both_paths", (t) => linkRule(t, "link", ["node_modules/"], false));
test("test_file_pattern_does_not_exempt_a_link_directly_in_workflow", (t) => linkRule(t, "run.log", ["*.log"], false));
test("test_file_pattern_does_not_exempt_a_link_in_an_ordinary_subfolder", (t) => linkRule(t, "notes/run.log", ["*.log"], false));
test("test_anchored_file_pattern_does_not_exempt_a_link", (t) => linkRule(t, "run.log", [".workflow/run.log"], false));
test("test_folder_pattern_does_not_exempt_a_link_with_that_name", (t) => linkRule(t, "node_modules", ["node_modules/"], false));
test("test_link_directly_inside_a_disposable_folder_is_exempt", (t) => linkRule(t, "node_modules/run.log", ["node_modules/"], true));
test("test_link_nested_below_a_disposable_folder_is_exempt", (t) => linkRule(t, "node_modules/pkg/run.log", ["node_modules/"], true));
test("test_link_inside_a_disposable_folder_matched_by_an_anchored_pattern_is_exempt", (t) => linkRule(t, "cache/run.log", [".workflow/cache/"], true));

// Use stable sizes at the FileRoot boundary for omissions: no large payload is written or read.
function sizes(r: WorktreeRig, sizes: Record<string, number>): void {
  const byPath = new Map(Object.entries(sizes).map(([rel, size]) => [at(r, rel), size]));
  const { lstat } = r.io.fs;
  r.io = withFs(r.io, { lstat(p) {
    const stat = lstat!(p);
    const size = byPath.get(p);
    return size === undefined ? stat : { ...stat, size };
  } });
}

test("test_file_pattern_still_exempts_a_regular_file", (t) => inBoth(t, async (r) => {
  note(r, "run.log");
  sizes(r, { "run.log": 16 * MiB }); // note.md takes the first bytes of the shared budget
  const out = await r.opRemoved(request(r, ["*.log"]));
  assert.deepEqual(out.workflowArchive.leftOutDisposable, [".workflow/run.log"]);
  assert.equal(fs.existsSync(path.join(dest(r), "run.log")), false);
}));

function sparseNote(r: WorktreeRig, rel: string, size: number): void {
  note(r, rel, "");
  fs.truncateSync(at(r, rel), size);
}

test("test_large_package_folder_does_not_spend_the_notes_budget", async (t) => {
  const r = worktreeRig(t);
  sparseNote(r, "aaa/node_modules/pkg/large.bin", 17 * MiB);
  note(r, "aaa/node_modules/pkg/tiny.js", "tiny\n");
  note(r, "notes.md", "session note\n");
  const out = await r.opRemoved(request(r));
  assert.deepEqual(out.workflowArchive.leftOutDisposable, [".workflow/aaa/node_modules/pkg/large.bin"]);
  assert.equal(fs.existsSync(path.join(dest(r), "aaa/node_modules/pkg/large.bin")), false);
  assert.equal(fs.readFileSync(path.join(dest(r), "notes.md"), "utf8"), "session note\n");
  assert.ok(fs.statSync(path.join(dest(r), "aaa/node_modules/pkg/tiny.js")).isFile());
});

test("test_note_over_64_mib_still_blocks_and_is_named", async (t) => {
  const r = worktreeRig(t);
  sparseNote(r, "note.bin", 64 * MiB + 1);
  assert.match(await r.opRefused("worktree_dirty", request(r)), /over the 64 MiB cap: note\.bin/);
  assert.equal(fs.existsSync(path.join(dest(r), "note.bin")), false);
  assert.equal(SNAPSHOT_CAP, 64 * MiB);
});

test("test_notes_over_16_mib_fit_and_disposable_files_wait", async (t) => {
  const r = worktreeRig(t);
  sparseNote(r, "z-note.bin", 17 * MiB);
  note(r, "node_modules/cache");
  const out = await r.opRemoved(request(r));
  assert.deepEqual(out.workflowArchive.leftOutDisposable, [".workflow/node_modules/cache"]);
  assert.equal(fs.statSync(path.join(dest(r), "z-note.bin")).size, 17 * MiB);
});

test("test_patterns_are_relative_to_worktree_not_workflow", async (t) => {
  const r = worktreeRig(t);
  note(r, ".pi/tasks/run.log");
  note(r, "tmp/pkg/cache.bin");
  sizes(r, { "tmp/pkg/cache.bin": 16 * MiB });
  const out = await r.opRemoved(request(r, [".pi/tasks/", "tmp/"]));
  assert.deepEqual(out.workflowArchive.leftOutDisposable, [".workflow/tmp/pkg/cache.bin"]);
  assert.ok(fs.existsSync(path.join(dest(r), ".pi/tasks/run.log")));
  assert.equal(fs.existsSync(path.join(dest(r), "tmp/pkg/cache.bin")), false);
});

test("test_bound_ledger_then_notes_then_disposable_use_one_budget", async (t) => {
  const r = worktreeRig(t);
  note(r, "z-ledger.md", "ll");
  note(r, "a/node_modules/pkg/cache", "cc");
  note(r, "b-note.md", "nnn");
  // Five small required bytes leave one of the first 16 MiB for disposable files.
  const budget = { left: 48 * MiB + 6 };
  const result = await archiveWorkflow(r.io, r.wt, dest(r), { ledger: at(r, "z-ledger.md"), budget });
  assert.deepEqual([...result.copied.keys()], [".workflow/z-ledger.md", ".workflow/b-note.md"]);
  assert.deepEqual(result.leftOut, []);
  assert.deepEqual(result.leftOutDisposable, [".workflow/a/node_modules/pkg/cache"]);
  assert.equal(budget.left, 48 * MiB + 1);
});

async function unreadableArchive(t: TestContext): Promise<void> {
  const r = worktreeRig(t, { ignore: ".workflow/\n" });
  note(r, "node_modules/pkg/locked/data");
  r.io = unreadable(r.io, at(r, "node_modules/pkg/locked"));
  assert.match(await r.opRefused("worktree_dirty", request(r)), /1 unreadable or special entries/);
  assert.ok(fs.existsSync(at(r, "node_modules/pkg/locked/data")));
}

test("test_unreadable_entry_in_disposable_folder_is_recorded_and_blocks_remove", unreadableArchive);
test("test_unreadable_directory_inside_disposable_folder_blocks", unreadableArchive);
test("test_link_named_like_disposable_folder_blocks", (t) => linkRule(t, "node_modules", ["node_modules/"], false));

test("test_renamed_disposable_link_refuses_on_a_changed_snapshot", async (t) => {
  const r = worktreeRig(t, { ignore: ".workflow/\n" });
  note(r, "note.md");
  const { link, target } = noteLink(r, "node_modules/a/link");
  const moved = at(r, "node_modules/a/moved");
  const root = r.io.fs;
  r.io = withFs(r.io, { writeFile(p, data, opts) {
    root.writeFile(p, data, opts);
    if (p === path.join(dest(r), "note.md")) fs.renameSync(link, moved);
  } });
  const out = await r.op(request(r)); // the fixture itself changes the worktree this time
  assert.equal(out.precondition, "worktree_dirty");
  assert.match(out.message, /changed while it was archived/);
  assert.ok(fs.lstatSync(moved).isSymbolicLink());
  assert.equal(fs.readFileSync(target, "utf8"), evidence);
});

test("an unreadable path changing names still invalidates the archive", async (t) => {
  const r = worktreeRig(t, { ignore: ".workflow/\n" });
  note(r, "note.md");
  for (const name of ["one", "two"]) fs.mkdirSync(at(r, name));
  const { scanNames } = r.io.fs;
  let snapshot = 0;
  r.io = withFs(r.io, { scanNames(p) {
    if (p === at(r, "") && fs.existsSync(dest(r))) snapshot++;
    if ((snapshot === 1 && p === at(r, "one")) || (snapshot === 3 && p === at(r, "two"))) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
    return scanNames!(p);
  } });
  assert.match(await r.opRefused("worktree_dirty", request(r)), /changed while it was archived/);
  assert.equal(snapshot, 3);
});

const settings = ".pi/settings.json";
const plain = '{"packages":[".."]}';
const override = { source: "npm:package", extensions: [], skills: [], prompts: [], themes: [] };
const developed = (t: TestContext) => worktreeRig(t, { ignore: ".pi/\n" });

test("test_exact_generated_shape_is_allowed_even_without_a_trailing_newline", async (t) => {
  const r = developed(t);
  r.put(settings, plain);
  assert.deepEqual((await r.check()).withGit, [".pi/"]);
  await r.opRemoved();
});

test("test_individually_ignored_settings_at_the_64_kib_limit_are_allowed", async (t) => {
  const r = worktreeRig(t, { ignore: "/.pi/settings.json\n" });
  r.put(".pi/tracked.md");
  r.commit(".pi/tracked.md");
  git(r.repo, "merge", "--ff-only", "feat");
  r.put(settings, plain.padEnd(64 * 1024));
  assert.deepEqual((await r.check()).withGit, [settings]);
});

test("test_override_form_is_allowed_for_remote_and_native_sources", async (t) => {
  const r = developed(t);
  for (const source of ["npm:package", path.join(r.tmp, "installed")]) {
    r.put(settings, JSON.stringify({ packages: ["..", { ...override, source }] }) + "\n");
    assert.equal((await r.check()).branch, "feat");
  }
});

test("test_other_settings_shapes_remain_protected", async (t) => {
  const r = developed(t);
  for (const bad of [
    '{"packages":[".."],"theme":"dark"}', '{"packages":["..","npm:other"]}', '{"packages":[".."',
    '{"packages":[".."],"pack\\u0061ges":[".."]}', plain.padEnd(64 * 1024 + 1), '{"packages":["../other"]}',
    JSON.stringify({ packages: [override, ".."] }), JSON.stringify({ packages: ["..", { ...override, extensions: ["x"] }] }),
    JSON.stringify({ packages: ["..", { ...override, source: 42 }] }), JSON.stringify({ packages: ["..", { ...override, extra: [] }] }),
    JSON.stringify({ packages: ["..", { ...override, themes: undefined, extra: [] }] }),
  ]) {
    r.put(settings, bad);
    assert.deepEqual((await r.refused("ignored_files")).files, [settings], bad.slice(0, 100));
  }
});

test("test_settings_link_and_nested_settings_are_protected", posix, async (t) => {
  const r = worktreeRig(t, { ignore: ".pi/\nsub/\n" });
  write(r.tmp, "outside/settings.json", plain);
  fs.mkdirSync(path.join(r.wt, ".pi"));
  fs.symlinkSync(path.join(r.tmp, "outside/settings.json"), path.join(r.wt, settings));
  r.put("sub/.pi/settings.json", plain);
  assert.deepEqual((await r.refused("ignored_files")).files?.sort(), [settings, "sub/.pi/settings.json"]);
  assert.equal(fs.readFileSync(path.join(r.tmp, "outside/settings.json"), "utf8"), plain);
});

test("a generated settings file outside the root .pi is not exempt", async (t) => {
  const r = worktreeRig(t, { ignore: "sub/\n" });
  r.put("sub/.pi/settings.json", plain);
  assert.deepEqual((await r.refused("ignored_files")).files, ["sub/.pi/settings.json"]);
});

test("a generated file below a linked .pi is not exempt", async (t) => {
  const r = developed(t);
  write(r.tmp, "outside/settings.json", plain);
  fs.symlinkSync(path.join(r.tmp, "outside"), path.join(r.wt, ".pi"), win ? "junction" : "dir");
  assert.deepEqual(await offendingIgnored(r.io, r.wt, settings, [], []), [settings]);
});

test("test_untracked_and_tracked_settings_keep_previous_rule", async (t) => {
  const r = worktreeRig(t, { ignore: "" });
  r.put(settings, plain);
  await r.opRefused("worktree_dirty");
  r.commit(settings);
  git(r.repo, "merge", "--ff-only", "feat");
  assert.deepEqual((await r.check()).withGit, []);
  r.put(settings, plain + "\n");
  await r.opRefused("worktree_dirty");
});

async function boundArchive(t: TestContext, blocked: "cap" | "link"): Promise<void> {
  const r = worktreeRig(t);
  note(r, "LEDGER-x.md", "ledger\n");
  note(r, "LEDGER-x.log", "log\n".repeat(8));
  if (blocked === "link") {
    fs.mkdirSync(dest(r));
    fs.symlinkSync(r.repo, path.join(dest(r), "LEDGER-x.log"), win ? "junction" : "dir");
  }
  const result = await archiveWorkflow(r.io, r.wt, dest(r), {
    ledger: at(r, "LEDGER-x.md"), budget: { left: blocked === "cap" ? 16 : SNAPSHOT_CAP }, patterns: ["*.log"],
  });
  assert.deepEqual(result.leftOut, [blocked === "cap" ? "1 files over the 64 MiB cap: LEDGER-x.log" : "1 files whose archive path holds a link"]);
  assert.deepEqual(result.leftOutDisposable, []);
  assert.equal(fs.readFileSync(at(r, "LEDGER-x.log"), "utf8"), "log\n".repeat(8));
}

test("test_over_cap_bound_ledger_log_blocks_under_custom_pattern", (t) => boundArchive(t, "cap"));
test("test_linked_archive_path_for_bound_ledger_log_blocks_under_custom_pattern", (t) => boundArchive(t, "link"));

test("test_over_cap_name_is_clean_in_the_remove_refusal", posix, async (t) => {
  const r = worktreeRig(t);
  const name = "big-a\nb\x1b[31m\u202ec\u2028d.bin";
  note(r, name);
  sizes(r, { [name]: 64 * MiB + 1 });
  assert.match(await r.opRefused("worktree_dirty", request(r)), /archive left out: 1 files over the 64 MiB cap: big-a\?b\?\[31m\?c\?d\.bin; nothing was removed\)$/);
});

const surrogateName = "big-\udcff.bin";
const ordinaryName = "big-safe.bin";

test("test_over_cap_name_with_a_surrogate_is_clean_in_the_selfclean_answer", async (t) => {
  const r = worktreeRig(t);
  note(r, ordinaryName, "x".repeat(32));
  const folder = at(r, "");
  // Python supplies (rel, size, mtime) after the scan. The port has no snapshot seam; this listing and its
  // look-ups produce the same record from an ordinary file. No native look-up is given the reported name,
  // including the check for an existing destination link before the budget check.
  const source = `${folder}${path.sep}${surrogateName}`; // Bun can replace the surrogate in node:path.join.
  const target = `${dest(r)}${path.sep}${surrogateName}`;
  const physical = (p: string): string => p === source ? at(r, ordinaryName) : p === target ? path.join(dest(r), ordinaryName) : p;
  const root = r.io.fs;
  r.io = withFs(r.io, {
    scanNames: (p) => root.scanNames!(p).map((e) => p === folder && e.name === ordinaryName ? { ...e, name: surrogateName } : e),
    lstat: (p) => root.lstat!(physical(p)),
    realpath: (p) => root.realpath!(physical(p)),
    realpathRaw: (p) => root.realpathRaw!(physical(p)),
  });
  const budget = { left: 16 };
  const result = await archiveWorkflow(r.io, r.wt, dest(r), { budget });
  assert.deepEqual(result.leftOut, ["1 files over the 64 MiB cap: big-?.bin"]);
  assert.deepEqual([result.files, budget.left], [0, 16]);
  assert.equal(fs.existsSync(dest(r)), false);
});

// Probe the exact UTF-16 spelling with Python's wide filesystem APIs. Remove any such entries in
// Python too: Node may decode their names lossy when the test rig is removed.
const PY_SURROGATE = String.raw`
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import safe_ops
req = json.load(sys.stdin)
name = "big-\udcff.bin"
wt = Path(req["args"]["path"])
src = wt / ".workflow" / name
copy = Path(req["workflowArchive"]) / name
calls, real_git = [], safe_ops.git
def git(args, *a, **kw):
    if args[:2] == ["worktree", "remove"]: calls.append(args[:2])
    return real_git(args, *a, **kw)
try:
    try:
        src.write_bytes(b"keep")
    except (OSError, UnicodeError) as e:
        print(json.dumps({"created": False, "type": type(e).__name__, "winerror": getattr(e, "winerror", None), "errno": getattr(e, "errno", None)}))
    else:
        if src.name not in [p.name for p in src.parent.iterdir()]:
            print(json.dumps({"created": False, "type": "name did not round-trip"}))
        else:
            safe_ops.git = git
            answer = safe_ops.handle(req)
            print(json.dumps({"created": True, "ok": answer.get("ok"), "refusal": answer.get("precondition") or answer.get("error"),
                "worktree": wt.exists(), "source": src.is_file(), "copied": copy.is_file() and copy.read_bytes() == b"keep", "calls": calls}))
finally:
    for p in (src, copy):
        if p.is_file(): p.unlink()
`;

test("Windows refuses a scanned lone surrogate before deleting anything in worktree_remove", { skip: !win }, async (t) => {
  for (const name of [surrogateName, "big-\ud800.bin", "big-\udc00.bin"]) {
    const r = worktreeRig(t, { ignore: ".workflow/\n" });
    note(r, ordinaryName, "keep");
    const folder = at(r, "");
    const before = r.branches();
    const calls: string[][] = [];
    const { spawn, fs: root } = r.io;
    r.io = withFs({ ...r.io, spawn(cmd, args, opts) { calls.push([...args]); return spawn(cmd, args, opts); } }, {
      scanNames: (p) => root.scanNames!(p).map((e) => p === folder && e.name === ordinaryName ? { ...e, name } : e),
      rmtree: () => assert.fail("no recursive delete before the refusal"),
      unlink: () => assert.fail("no unlink before the refusal"),
      rmdirEntry: () => assert.fail("no rmdir before the refusal"),
    });
    await assert.rejects(() => r.op(request(r)), (e) => e instanceof LoneSurrogatePathError && e.message.endsWith(JSON.stringify(`${folder}${path.sep}${name}`)));
    assert.ok(calls.some((args) => args[6] === "ls-files"), "reached the archive check");
    assert.ok(!calls.some((args) => args[6] === "worktree" && args[7] === "remove"));
    assert.ok(fs.existsSync(path.join(r.wt, ".git")));
    assert.equal(fs.readFileSync(at(r, ordinaryName), "utf8"), "keep");
    assert.deepEqual(r.branches(), before);
    assert.ok(before.includes("feat"));
  }

  const python = await needPython(t);
  if (!python) return;
  const r = worktreeRig(t, { ignore: ".workflow/\n" });
  fs.mkdirSync(at(r, ""));
  const result = JSON.parse(execFileSync(python.executable, ["-X", "utf8", "-E", "-s", "-c", PY_SURROGATE, SCRIPTS], {
    cwd: r.repo, env: r.io.env, encoding: "utf8", timeout: 60_000,
    input: JSON.stringify({ op: "worktree_remove", cwd: r.repo, args: { path: r.wt }, ...request(r) }),
  }));
  const branch = r.branches().includes("feat");
  t.diagnostic(`Python Windows surrogate probe: ${JSON.stringify({ ...result, branch })}`);
  if (result.created && result.ok) {
    assert.deepEqual([result.worktree, result.source, branch, result.copied, result.calls], [false, false, false, true, [["worktree", "remove"]]]);
  } else if (result.created) {
    // Record a native refusal and its effects rather than assume that Windows accepted every later call.
    assert.equal(typeof result.refusal, "string");
  } else {
    assert.equal(typeof result.type, "string");
    assert.ok(branch);
  }
});

test("test_omitted_file_and_link_inside_disposable_folder_do_not_block", async (t) => {
  const r = worktreeRig(t, { ignore: ".workflow/\n" });
  note(r, "node_modules/cache");
  sizes(r, { "node_modules/cache": 16 * MiB + 1 });
  const { target } = noteLink(r, "node_modules/link");
  const answer = await r.opRemoved(request(r));
  assert.deepEqual(answer.workflowArchive.leftOutDisposable, [".workflow/node_modules/cache", ".workflow/node_modules/link"]);
  assert.equal(fs.readFileSync(target, "utf8"), evidence);
});

test("test_only_socket_and_fifo_do_not_block", posix, async (t) => {
  const r = worktreeRig(t, { ignore: ".workflow/\n" });
  fs.mkdirSync(at(r, ""));
  execFileSync("mkfifo", [at(r, "pipe")]);
  // A relative name fits under the platform's socket path limit even in a long test temp path.
  execFileSync(process.execPath, ["-e", "require('node:net').createServer().listen('app.sock', () => process.exit(0))"], { cwd: at(r, "") });
  assert.ok(fs.lstatSync(at(r, "app.sock")).isSocket());
  const result = await archiveWorkflow(r.io, r.wt, dest(r));
  assert.deepEqual([result.files, result.special, result.leftOut], [0, 2, []]);
  await r.opRemoved(request(r));
});

test("test_the_cap_is_shared_by_both_snapshots_of_one_close", async (t) => {
  const r = worktreeRig(t);
  note(r, "LEDGER.md", "# l\n");
  note(r, "a.bin", "a".repeat(10));
  const other = path.join(r.tmp, "other");
  write(other, ".workflow/b.bin", "b".repeat(10));
  const budget = { left: 18 };
  const first = await archiveWorkflow(r.io, r.wt, dest(r), { budget });
  const second = await archiveWorkflow(r.io, other, path.join(r.tmp, "archive-cwd"), { budget });
  assert.deepEqual([first.files, second.files, budget.left], [2, 0, 4]);
  assert.deepEqual(second.leftOut, ["1 files over the 64 MiB cap: b.bin"]);
});

test("test_bound_ledger_group_survives_disposable_budget_spent_by_first_snapshot", async (t) => {
  const r = worktreeRig(t);
  sparseNote(r, "node_modules/pkg/data", 16 * MiB);
  const other = path.join(r.tmp, "other");
  for (const rel of ["bound/round.md", "bound/round.done.md", "bound/round.log", "unbound.log"]) write(other, WORKFLOW + rel, "x\n");
  const patterns = ["node_modules/", "bound/", "*.log"];
  const budget = { left: SNAPSHOT_CAP };
  const first = await archiveWorkflow(r.io, r.wt, dest(r), { budget, patterns });
  const next = await archiveWorkflow(r.io, other, path.join(r.tmp, "archive-cwd"), { budget, patterns, ledger: path.join(other, WORKFLOW, "bound/round.md") });
  assert.equal(first.bytes, 16 * MiB);
  assert.equal(fs.statSync(path.join(dest(r), "node_modules/pkg/data")).size, 16 * MiB);
  assert.deepEqual(next.leftOut, []);
  assert.deepEqual(next.leftOutDisposable, [".workflow/unbound.log"]);
  assert.deepEqual([...next.copied.keys()], [".workflow/bound/round.done.md", ".workflow/bound/round.log", ".workflow/bound/round.md"]);
});

test("disposable archive report samples three cleaned names and counts the rest", () => {
  assert.deepEqual(disposableArchiveReport([]), {});
  assert.deepEqual(disposableArchiveReport(["a\nb", "b", "c", "d", "e"]), { leftOutDisposable: ["a?b", "b", "c"], leftOutDisposableMore: 2 });
});
