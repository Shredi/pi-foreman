// Deterministic races at the boundary between the directory listing and the use of an entry.
import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import { git, initRepo, type OpCase, type Patch, sameOp, write } from "./_safeops.ts";

const win = process.platform === "win32";
const dirOf = (cwd: string, dir: string): string => path.join(cwd, "..", "wt", dir);
const noteText = "the only copy\n";
const quoted = JSON.stringify;
const worktree = (...files: string[]): OpCase["setup"] => (cwd) => {
  initRepo(cwd);
  write(cwd, ".gitignore", "junk/\n");
  git(cwd, "commit", "-qam", "ignore junk");
  const wt = dirOf(cwd, "");
  git(cwd, "worktree", "add", "-q", "-b", "feat", wt);
  for (const file of files) write(wt, file, noteText);
};
const request = (archive: boolean, config?: object): Record<string, unknown> => ({ op: "worktree_remove", cwd: ".", args: { path: "../wt" }, ...(archive ? { workflowArchive: "{cwd}/../arch" } : {}), ...(config ? { config } : {}) });

// Native DirEntry.stat on Windows can cache the directory record. Use an explicit real lstat in the archive fixture to pin the case where that look fails or sees a replacement.
const PY_SCAN = `
import contextlib
real_scandir = os.scandir
real_lstat = os.lstat
class Look:
    def __init__(self, e): self.e = e
    def __getattr__(self, name): return getattr(self.e, name)
    def stat(self, *, follow_symlinks): return real_lstat(self.e.path)
`;

/** Runs only after the actual directory iterator has produced its entries. The original methods are restored even when the caller fails. */
function afterList<T>(dir: string, change: () => void, run: () => T): T {
  const { opendirSync } = nodeFs;
  nodeFs.opendirSync = (p, opts) => {
    const opened = opendirSync(p, opts);
    if (path.normalize(String(p)) === dir) {
      const close = opened.closeSync.bind(opened);
      opened.closeSync = () => { close(); change(); };
    }
    return opened;
  };
  syncBuiltinESMExports();
  try {
    return run();
  } finally {
    nodeFs.opendirSync = opendirSync;
    syncBuiltinESMExports();
  }
}

interface Race {
  dir: string;
  name: string;
  caller: string;
  nth?: number;
  back?: "after" | "next";
  replace?: "folder" | "link" | "larger" | "smaller" | "oversize";
  nativeSnapshot?: boolean;
}
function listingRace({ dir, name, caller, nth = 1, back, replace, nativeSnapshot }: Race): Patch {
  return {
    python: `${PY_SCAN}
folder = os.path.join(top, "wt", *${quoted(dir.split("/"))})
source = os.path.join(folder, ${quoted(name)})
hold = os.path.join(top, "hold")
n = 0
def listed(p, snapshot):
    global n
    n += 1
    if ${back === "next" ? `n == ${nth + 1}` : "False"}: os.rename(hold, source)
    with real_scandir(p) as scan: entries = list(scan)
    if n == ${nth}:
        os.rename(source, hold)
        ${replace === "folder" ? `os.mkdir(source); open(os.path.join(source, "new"), "w").write("new")` : replace === "link" ? `os.symlink(os.path.join(top, "other"), source)` : replace === "larger" || replace === "smaller" ? `open(source, "wb").write(b"${replace === "larger" ? "larger replacement" : "new"}")` : replace === "oversize" ? `with open(source, "wb") as grown: grown.truncate(16 * 1024 * 1024 + 1)` : "pass"}
    return ${nativeSnapshot ? "entries" : "[Look(e) for e in entries] if snapshot else entries"}
@contextlib.contextmanager
def held(p):
    try:
        yield listed(p, False)
    finally:
        if ${back === "after" ? `n == ${nth}` : "False"}: os.rename(hold, source)
def scandir(p):
    caller = sys._getframe(1).f_code.co_name
    if caller == ${quoted(caller)} and os.path.normpath(p) == folder:
        return listed(p, True) if caller == "_snapshot_files" else held(p)
    return real_scandir(p)
os.scandir = scandir`,
    port: (root, cwd) => {
      const folder = dirOf(cwd, dir), source = path.join(folder, name), hold = path.join(cwd, "..", "hold");
      let n = 0;
      const fn = { _snapshot_files: "snapshotFiles", offending_ignored: "offendingIgnored", workflow_has_git: "workflowHasGit" }[caller]!;
      const scan = <T>(p: string, read: () => T): T => {
        if (path.normalize(p) !== folder || !new Error().stack?.includes(fn) || ++n < nth) return read();
        if (n === nth + 1 && back === "next") nodeFs.renameSync(hold, source);
        if (n !== nth) return read();
        let moved = false;
        try {
          return afterList(folder, () => {
            nodeFs.renameSync(source, hold);
            moved = true;
            if (replace === "folder") write(source, "new", "new");
            if (replace === "link") nodeFs.symlinkSync(path.join(cwd, "..", "other"), source);
            if (replace === "larger" || replace === "smaller") nodeFs.writeFileSync(source, replace === "larger" ? "larger replacement" : "new");
            if (replace === "oversize") { nodeFs.writeFileSync(source, ""); nodeFs.truncateSync(source, 16 * 1024 * 1024 + 1); }
          }, read);
        } finally {
          if (moved && back === "after") nodeFs.renameSync(hold, source);
        }
      };
      return { scandir: (p) => scan(p, () => root.scandir!(p)), scanNames: (p) => scan(p, () => root.scanNames!(p)) };
    },
  };
}

async function refuses(t: Parameters<typeof sameOp>[0], c: OpCase, reason: string, detail: RegExp, kept: string[], field = "precondition"): Promise<void> {
  let branch = "";
  const run = await sameOp(t, { ...c, index: true, patch: {
    ...c.patch!,
    portEnd: (cwd) => {
      c.patch?.portEnd?.(cwd);
      branch = git(cwd, "branch", "--list", "feat", "--format=%(refname:short)").trim();
    },
  } });
  if (!run) return;
  assert.equal(run.answer[field], reason);
  assert.match(run.answer.message, detail);
  assert.equal(branch, "feat");
  assert.ok(!run.calls.some(({ argv }) => argv[6] === "branch" || (argv[6] === "worktree" && argv[7] === "remove")));
  const paths = run.end.map(([p]) => p);
  for (const name of ["wt", "wt/.git", ...kept]) assert.ok(paths.includes(name), `${name} was lost`);
}

test("archive refuses when a listed note is away for the snapshot that would copy it", async (t) => {
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/note"),
    patch: listingRace({ dir: ".workflow", name: "note", caller: "_snapshot_files", nth: 2, back: "next" }),
  }, "worktree_dirty", /left out: 1 unreadable or special entries; nothing was removed/, ["wt/.workflow/note"]);
});

test("ignored walk keeps a listed leaf while it is away", async (t) => {
  await refuses(t, {
    request: request(false), setup: worktree("junk/note"),
    patch: listingRace({ dir: "junk", name: "note", caller: "offending_ignored", back: "after" }),
  }, "ignored_files", /junk\/note/, ["wt/junk/note"]);
});

test("the listed name .git blocks removal even while the entry is away", async (t) => {
  await refuses(t, {
    request: request(true), setup: (cwd, roots) => {
      worktree(".workflow/note")!(cwd, roots);
      const repo = dirOf(cwd, ".workflow/inner");
      nodeFs.mkdirSync(repo);
      initRepo(repo);
    },
    patch: listingRace({ dir: ".workflow/inner", name: ".git", caller: "workflow_has_git", back: "after" }),
  }, "worktree_dirty", /holds a nested repository: \.workflow\//, ["wt/.workflow/note", "wt/.workflow/inner/.git"]);
});

test("ignored walk names the ignored folder when a listed subfolder goes away", async (t) => {
  await refuses(t, {
    request: request(false), setup: worktree("junk/sub/note"),
    patch: listingRace({ dir: "junk", name: "sub", caller: "offending_ignored" }),
  }, "ignored_files", /junk\/\)/, ["wt/junk", "hold/note"]);
});

test("nested scan refuses when a listed subfolder cannot be walked", async (t) => {
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/sub/note", ".workflow/keep"),
    patch: listingRace({ dir: ".workflow", name: "sub", caller: "workflow_has_git" }),
  }, "worktree_dirty", /untracked \.workflow\/ could not be read/, ["wt/.workflow/keep", "hold/note"]);
});

test("archive refuses when a listed note goes away and does not come back", async (t) => {
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/note", ".workflow/keep"),
    patch: listingRace({ dir: ".workflow", name: "note", caller: "_snapshot_files", nth: 2 }),
  }, "worktree_dirty", /left out: 1 unreadable or special entries; nothing was removed/, ["wt/.workflow/keep", "hold"]);
});

test("ignored walk uses the listed kind even if a leaf becomes a disposable folder", async (t) => {
  await refuses(t, {
    request: request(false, { worktreeDisposable: ["note/"] }), setup: worktree("junk/note"),
    patch: listingRace({ dir: "junk", name: "note", caller: "offending_ignored", replace: "folder" }),
  }, "ignored_files", /junk\/note/, ["wt/junk/note/new", "hold"]);
});

test("archive does not confuse a listed file replaced by a folder with a stable tree", async (t) => {
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/note", ".workflow/keep"),
    // A POSIX stat sees the new folder on the first scan, so replace it on the middle scan there. Windows retains the listed file on the first scan.
    patch: listingRace({ dir: ".workflow", name: "note", caller: "_snapshot_files", nth: win ? 1 : 2, nativeSnapshot: true, replace: "folder" }),
  }, "worktree_dirty", /changed while it was archived; nothing was removed/, ["wt/.workflow/keep", "wt/.workflow/note/new", "hold"]);
});

for (const replace of ["larger", "smaller"] as const) test(`archive copies a required note that became ${replace} before its first live stat`, async (t) => {
  const patch = listingRace({ dir: ".workflow", name: "note", caller: "_snapshot_files", replace });
  const run = await sameOp(t, {
    request: request(true), setup: worktree(".workflow/note"), index: true,
    patch: { ...patch, portEnd(cwd) { assert.equal(nodeFs.readFileSync(path.join(cwd, "../arch/note"), "utf8"), replace === "larger" ? "larger replacement" : "new"); } },
  });
  if (run) assert.deepEqual([run.answer.ok, run.answer.workflowArchive.files], [true, 1]);
});

test("archive refuses when a required note vanished only for the first live stat", async (t) => {
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/note"),
    patch: listingRace({ dir: ".workflow", name: "note", caller: "_snapshot_files", back: "next" }),
  }, "worktree_dirty", /changed while it was archived; nothing was removed/, ["wt/.workflow/note", "arch/note"]);
});

test("archive refuses a changed disposable file even if it is omitted for size", async (t) => {
  await refuses(t, {
    request: request(true, { worktreeDisposable: ["cache/"] }), setup: worktree(".workflow/cache/note", ".workflow/keep"),
    patch: listingRace({ dir: ".workflow/cache", name: "note", caller: "_snapshot_files", nth: 2, replace: "oversize" }),
  }, "worktree_dirty", /changed while it was archived; nothing was removed/, ["wt/.workflow/cache/note", "hold", "arch/keep"]);
});

test("archive keeps a source whose size changed between listing and look during the copy", async (t) => {
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/note", ".workflow/keep"),
    patch: listingRace({ dir: ".workflow", name: "note", caller: "_snapshot_files", nth: 2, nativeSnapshot: true, replace: "larger" }),
  }, "worktree_dirty", /changed while it was archived; nothing was removed/, ["wt/.workflow/note", "hold", "arch/note"]);
});

test("archive refuses when an exempt link changes path even if its count stays the same", async (t) => {
  await refuses(t, {
    request: request(true, { worktreeDisposable: ["cache/"] }), setup: (cwd, roots) => {
      worktree(".workflow/note")!(cwd, roots);
      write(cwd, "../other/data", "target");
      nodeFs.mkdirSync(dirOf(cwd, ".workflow/cache"));
      nodeFs.symlinkSync(win ? path.join(cwd, "../other") : "../../../other", dirOf(cwd, ".workflow/cache/a"), win ? "junction" : "dir");
    },
    patch: {
      python: `
import safe_ops
copy_note = safe_ops._copy_note
def moved(a, b, folder_ident):
    result = copy_note(a, b, folder_ident)
    if os.path.basename(a) == "note":
        folder = os.path.join(top, "wt", ".workflow", "cache")
        os.rename(os.path.join(folder, "a"), os.path.join(folder, "b"))
    return result
safe_ops._copy_note = moved
runpy.run_path = lambda *a, **kw: sys.exit(safe_ops.main())`,
      port: (root, cwd) => ({ writeFile(p, data, opts) {
        root.writeFile(p, data, opts);
        if (path.basename(p) === "note") nodeFs.renameSync(dirOf(cwd, ".workflow/cache/a"), dirOf(cwd, ".workflow/cache/b"));
      } }),
    },
  }, "worktree_dirty", /changed while it was archived; nothing was removed/, ["wt/.workflow/note", "wt/.workflow/cache/b", "other", "arch/note"]);
});

test("archive refuses when a disposable entry is unreadable only in the first or last snapshot", async (t) => {
  await refuses(t, {
    request: request(true, { worktreeDisposable: ["cache/"] }), setup: worktree(".workflow/cache/safe", ".workflow/note"),
    patch: {
      python: `${PY_SCAN}
n = 0
class Failing:
    def __init__(self, p, name): self.path, self.name = os.path.join(p, name), name
    def stat(self, *, follow_symlinks): raise FileNotFoundError(self.path)
def scandir(p):
    global n
    if sys._getframe(1).f_code.co_name != "_snapshot_files" or os.path.basename(p) != "cache": return real_scandir(p)
    n += 1
    with real_scandir(p) as scan: entries = list(scan)
    return entries if n == 2 else entries + [Failing(p, "unreadable-" + str(n))]
os.scandir = scandir`,
      port: (root, cwd) => {
        const cache = dirOf(cwd, ".workflow/cache");
        let n = 0;
        return { scanNames(p) {
          const entries = root.scanNames!(p);
          if (p === cache && new Error().stack?.includes("snapshotFiles") && ++n !== 2) entries.push({ name: `unreadable-${n}`, dir: false, file: true });
          return entries;
        } };
      },
    },
  }, "worktree_dirty", /changed while it was archived; nothing was removed/, ["wt/.workflow/cache/safe", "arch/cache/safe", "wt/.workflow/note"]);
});

test("archive sees a live link where the listing showed a file", { skip: win && "file symlinks need a privilege" }, async (t) => {
  await refuses(t, {
    request: request(true), setup: (cwd, roots) => {
      worktree(".workflow/note", ".workflow/keep")!(cwd, roots);
      write(cwd, "../other", "target");
    },
    patch: listingRace({ dir: ".workflow", name: "note", caller: "_snapshot_files", nth: 2, replace: "link" }),
  }, "worktree_dirty", /left out: 1 links; nothing was removed/, ["wt/.workflow/keep", "wt/.workflow/note", "hold", "other"]);
});

// Swap the queued folder when the next sibling is looked at, before the queued folder's turn.
const PY_LINK = `
def dir_link(dst, src):
    if os.name == "nt":
        import _winapi
        _winapi.CreateJunction(src, dst)
    else:
        os.symlink(src, dst, target_is_directory=True)
`;
const dirLink = (dst: string, src: string): void => nodeFs.symlinkSync(src, dst, win ? "junction" : "dir");

test("archive never lists a queued notes folder swapped for an outside link", async (t) => {
  let listed = 0;
  const run = await sameOp(t, {
    request: request(true, { worktreeDisposable: ["cache/"] }), index: true,
    setup(cwd, roots) {
      worktree(".workflow/cache/original", ".workflow/trigger")!(cwd, roots);
      write(cwd, "../other/data", "outside bytes\n");
    },
    patch: {
      python: `${PY_SCAN}${PY_LINK}
source = os.path.join(top, "wt", ".workflow")
cache = os.path.join(source, "cache")
trigger = os.path.join(source, "trigger")
hold = os.path.join(top, "hold")
n = 0
def scandir(p):
    global n
    if sys._getframe(1).f_code.co_name == "_snapshot_files":
        if p == cache: assert not os.path.lexists(hold), "queued link was listed"
        if p == source:
            n += 1
            with real_scandir(p) as scan: return sorted(scan, key=lambda e: e.name)
    return real_scandir(p)
def lstat(p, *args, **kw):
    if p == trigger and n == 2 and not os.path.lexists(hold):
        os.rename(cache, hold)
        dir_link(cache, os.path.join(top, "other"))
    return real_lstat(p, *args, **kw)
os.scandir, os.lstat = scandir, lstat`,
      port: (root, cwd) => {
        const source = dirOf(cwd, ".workflow"), cache = path.join(source, "cache");
        const hold = path.join(cwd, "../hold");
        let n = 0;
        return {
          scanNames(p) {
            const entries = root.scanNames!(p);
            if (!new Error().stack?.includes("snapshotFiles")) return entries;
            if (p === cache && nodeFs.existsSync(hold)) listed++;
            if (p !== source) return entries;
            n++;
            return entries.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
          },
          lstat(p) {
            if (p === path.join(source, "trigger") && n === 2 && !nodeFs.existsSync(hold)) {
              nodeFs.renameSync(cache, hold);
              dirLink(cache, path.join(cwd, "../other"));
            }
            return root.lstat!(p);
          },
        };
      },
    },
  });
  if (!run) return;
  assert.equal(listed, 0);
  assert.deepEqual([run.answer.ok, run.answer.precondition], [false, "worktree_dirty"]);
  assert.match(run.answer.message, /left out: 1 unreadable or special entries; nothing was removed/);
  assert.ok(run.end.some(([p]) => p === "hold/original"));
  assert.ok(run.end.some(([p, kind]) => p === "wt/.workflow/cache" && kind === "link"));
  assert.ok(run.end.some(([p]) => p === "wt/.git"));
  assert.ok(run.end.some(([p]) => p === "other/data"));
  assert.ok(!run.end.some(([p]) => p === "arch/cache/data"));
});

for (const part of ["subfolder", "root", "file"] as const) test(`archive does not copy a ${part} swapped for an outside link at copy time`, async (t) => {
  const rel = part === "subfolder" ? "sub/note" : "note";
  const entry = part === "subfolder" ? ".workflow/sub" : part === "root" ? ".workflow" : ".workflow/note";
  let triggered = false;
  const run = await sameOp(t, {
    request: request(true), index: true,
    setup(cwd, roots) {
      worktree(`.workflow/${rel}`)!(cwd, roots);
      write(cwd, "../other/note", "outside bytes\n");
    },
    patch: {
      python: `${PY_LINK}
import safe_ops
source = os.path.join(top, "wt", *${quoted(entry.split("/"))})
other = os.path.join(top, "other")
hold = os.path.join(top, "hold")
copy_note = safe_ops._copy_note
def swapped(a, b, ident):
    os.rename(source, hold)
    if ${part === "file" ? 'os.name != "nt"' : "False"}: os.symlink(os.path.join(other, "note"), source)
    else: dir_link(source, other)
    try: return copy_note(a, b, ident)
    finally:
        if os.name == "nt": os.rmdir(source)
        else: os.unlink(source)
        os.rename(hold, source)
safe_ops._copy_note = swapped
runpy.run_path = lambda *a, **kw: sys.exit(safe_ops.main())`,
      port: (root, cwd) => {
        const source = dirOf(cwd, entry), hold = path.join(cwd, "../hold"), other = path.join(cwd, "../other");
        const dest = path.join(cwd, "../arch");
        let swapped = false;
        const restoreAtSnapshot = (p: string): void => {
          if (path.normalize(p) !== dest || !swapped) return;
          if (win) nodeFs.rmdirSync(source);
          else nodeFs.unlinkSync(source);
          nodeFs.renameSync(hold, source);
          swapped = false;
        };
        return {
          mkdirExclusive(p, mode) {
            // `makedirs` also attempts the already existing folder. Swap before it does.
            if (new Error().stack?.includes("archiveWorkflow") && path.normalize(p) === path.dirname(path.join(dest, rel)) && !swapped) {
              triggered = true;
              nodeFs.renameSync(source, hold);
              if (part === "file" && !win) nodeFs.symlinkSync(path.join(other, "note"), source);
              else dirLink(source, other);
              swapped = true;
            }
            root.mkdirExclusive!(p, mode);
          },
          realpath(p) { restoreAtSnapshot(p); return root.realpath(p); },
          realpathRaw(p) { restoreAtSnapshot(p); return root.realpathRaw!(p); },
        };
      },
      portEnd(cwd) {
        const source = dirOf(cwd, entry), hold = path.join(cwd, "../hold");
        if (nodeFs.existsSync(hold)) {
          if (win) nodeFs.rmdirSync(source);
          else nodeFs.unlinkSync(source);
          nodeFs.renameSync(hold, source);
        }
        assert.ok(triggered, "the port reached the fixed copy hook");
        assert.equal(nodeFs.readFileSync(path.join(cwd, "../other/note"), "utf8"), "outside bytes\n");
        assert.ok(!nodeFs.existsSync(path.join(cwd, "../arch", rel)), "outside bytes were archived");
      },
    },
  });
  if (!run) return;
  assert.deepEqual([run.answer.ok, run.answer.precondition], [false, "worktree_dirty"]);
  assert.match(run.answer.message, /left out: 1 files moved or replaced during the copy; nothing was removed/);
  assert.ok(run.end.some(([p]) => p === `wt/.workflow/${rel}`));
  assert.ok(run.end.some(([p]) => p === "wt/.git"));
  assert.ok(!run.calls.some(({ argv }) => argv[6] === "worktree" && argv[7] === "remove"));
});

for (const absent of ["through both outer snapshots", "only in the inner archive"] as const) test(`archive refuses .workflow absent ${absent}`, async (t) => {
  const outer = absent === "through both outer snapshots";
  let triggered = false;
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/note"),
    patch: {
      python: `
import safe_ops
source = os.path.join(top, "wt", ".workflow")
hold = os.path.join(top, "hold")
original = safe_ops.${outer ? "_snapshot_files" : "archive_workflow"}
n = 0
def hidden(*args, **kw):
    global n
    n += 1
    if n == 1: os.rename(source, hold)
    try: return original(*args, **kw)
    finally:
        if n == ${outer ? 2 : 1}: os.rename(hold, source)
safe_ops.${outer ? "_snapshot_files" : "archive_workflow"} = hidden
runpy.run_path = lambda *a, **kw: sys.exit(safe_ops.main())`,
      port: (root, cwd) => {
        const source = dirOf(cwd, ".workflow"), hold = path.join(cwd, "../hold"), dest = path.join(cwd, "../arch");
        let hidden = false;
        const hide = (): void => { nodeFs.renameSync(source, hold); hidden = true; triggered = true; };
        const restore = (): void => { if (hidden) { nodeFs.renameSync(hold, source); hidden = false; } };
        const restoreAtSnapshot = (p: string): void => { if (!outer && path.normalize(p) === dest) restore(); };
        return {
          mkdirExclusive(p, mode) { root.mkdirExclusive!(p, mode); if (outer && path.normalize(p) === dest) hide(); },
          isDir(p) {
            if (!outer && path.normalize(p) === source && new Error().stack?.includes("archiveWorkflow")) hide();
            return root.isDir!(p);
          },
          realpath(p) { restoreAtSnapshot(p); return root.realpath(p); },
          realpathRaw(p) { restoreAtSnapshot(p); return root.realpathRaw!(p); },
          readdir(p) { if (p === path.dirname(source)) restore(); return root.readdir(p); },
        };
      },
      portEnd(cwd) {
        const hold = path.join(cwd, "../hold");
        if (nodeFs.existsSync(hold)) nodeFs.renameSync(hold, dirOf(cwd, ".workflow"));
        assert.ok(triggered, "the port reached the fixed snapshot hook");
      },
    },
  }, "worktree_dirty", /changed while it was archived; nothing was removed/, ["wt/.workflow/note"]);
});

test("cleanup keeps the replacement of a listed empty leftover folder", async (t) => {
  const run = await sameOp(t, {
    request: request(false), setup: worktree(), index: true,
    patch: {
      python: `
import contextlib
inner = subprocess.run
real_scandir = os.scandir
left = os.path.join(top, "wt", "left")
replacement = os.path.join(top, "replacement")
def after_git(args, **kw):
    out = inner(args, **kw)
    if args[7:9] == ["worktree", "remove"] and out.returncode == 0:
        os.makedirs(left)
        os.mkdir(replacement)
    return out
@contextlib.contextmanager
def swapped(p):
    with real_scandir(p) as scan: entries = list(scan)
    os.rename(left, os.path.join(top, "hold"))
    os.rename(replacement, left)
    yield entries
def scandir(p):
    if sys._getframe(1).f_code.co_name == "_clear_worktree_leftovers" and p == left:
        return swapped(p)
    return real_scandir(p)
subprocess.run = after_git
os.scandir = scandir`,
      port: (root, cwd) => {
        const left = dirOf(cwd, "left");
        return { scanNames(p) {
          const entries = root.scanNames!(p);
          if (p === left) {
            nodeFs.renameSync(left, path.join(cwd, "../hold"));
            nodeFs.renameSync(path.join(cwd, "../replacement"), left);
          }
          return entries;
        } };
      },
    },
    afterGit(args, top) {
      if (args[6] !== "worktree" || args[7] !== "remove") return;
      nodeFs.mkdirSync(path.join(top, "wt/left"), { recursive: true });
      nodeFs.mkdirSync(path.join(top, "replacement"));
    },
  });
  if (!run) return;
  assert.ok(run.end.some(([p]) => p === "hold"), "the listed directory was swapped");
  assert.deepEqual([run.answer.ok, run.answer.error], [false, "worktree_remains"]);
  assert.match(run.answer.message, /remaining: left\)/);
  assert.ok(run.end.some(([p, kind]) => p === "wt/left" && kind === "dir"));
  assert.ok(!run.end.some(([p]) => p === "wt/.git"));
});

test("copy reports a missing listed source rather than retrying the failed look", async (t) => {
  const run = await sameOp(t, {
    request: { op: "copy", cwd: ".", args: { src: "d", dst: "out" } },
    setup(cwd) { initRepo(cwd); write(cwd, "d/note", noteText); },
    patch: {
      python: `
import contextlib
real_scandir = os.scandir
source = os.path.join(here, "d", "note")
hold = os.path.join(top, "held")
@contextlib.contextmanager
def held(p):
    with real_scandir(p) as scan: entries = list(scan)
    os.rename(source, hold)
    try: yield entries
    finally: os.rename(hold, source)
def scandir(p):
    return held(p) if sys._getframe(1).f_code.co_name == "_scan" else real_scandir(p)
os.scandir = scandir`,
      port: (root, cwd) => {
        const source = path.join(cwd, "d", "note"), hold = path.join(cwd, "..", "held");
        let pending = false;
        let triggered = false;
        const firstLook = <T>(run: () => T): T => {
          const { lstatSync } = nodeFs;
          Object.assign(nodeFs, { lstatSync: (p: Parameters<typeof lstatSync>[0], opts?: nodeFs.StatOptions) => {
            if (!pending || triggered || path.normalize(String(p)) !== source) return lstatSync(p, opts);
            triggered = true;
            nodeFs.renameSync(source, hold);
            try { return lstatSync(p, opts); }
            finally { nodeFs.renameSync(hold, source); }
          } });
          syncBuiltinESMExports();
          try { return run(); }
          finally { Object.assign(nodeFs, { lstatSync }); syncBuiltinESMExports(); }
        };
        return {
          readdir: (p) => { const names = root.readdir(p); if (path.resolve(p) === path.dirname(source)) pending = true; return names; },
          scandir: (p) => firstLook(() => root.scandir!(p)),
          lstat: (p) => firstLook(() => root.lstat!(p)),
        };
      },
    },
  });
  if (!run) return;
  assert.equal(run.answer.error, "os_error");
  assert.match(run.answer.message, /No such file|cannot find the file/i);
  assert.ok(run.end.some(([p]) => p === "cwd/d/note"));
  assert.ok(!run.end.some(([p]) => p === "cwd/out"));
});

// shutil uses a file descriptor for the POSIX listing; on Windows it uses a path. Act on the one disposable folder on both.
function duringRemoval(change: "replace" | "gone" | "miss" | "unreadable", name = "note"): Patch {
  return {
    python: `
import shutil  # selects its fd implementation before os.scandir is wrapped
real_scandir = os.scandir
source = os.path.join(top, "wt", "dist", ${quoted(name)})
hold = os.path.join(top, "hold")
class Listed:
    def __init__(self, p):
        with real_scandir(p) as scan: self.entries = iter(list(scan))
        ${change === "miss" || change === "unreadable" ? "pass  # No stat of the leaf is required to unlink it." : "os.rename(source, hold)"}
        ${change === "replace" ? `os.mkdir(source); open(os.path.join(source, "new"), "w").write("new")` : "pass"}
    def __enter__(self): return self
    def __exit__(self, *_): pass
    def __iter__(self): return self
    def __next__(self): return next(self.entries)
def scandir(p):
    target = isinstance(p, int) or os.path.normpath(p) == os.path.dirname(source)
    return Listed(p) if target else real_scandir(p)
os.scandir = scandir`,
    port: (root, cwd) => ({ rmtree: (p, step, ids) => {
      const folder = dirOf(cwd, "dist"), source = path.join(folder, name), hold = path.join(cwd, "..", "hold");
      const { lstatSync } = nodeFs;
      try {
        return afterList(folder, () => {
          if (change === "replace" || change === "gone") nodeFs.renameSync(source, hold);
          if (change === "replace") write(source, "new", "new");
          if (change !== "miss" && change !== "unreadable") return;
          Object.assign(nodeFs, { lstatSync: (at: Parameters<typeof lstatSync>[0], opts?: nodeFs.StatOptions) => {
            if (path.normalize(String(at)) !== source) return lstatSync(at, opts);
            Object.assign(nodeFs, { lstatSync });
            syncBuiltinESMExports();
            if (change === "unreadable") throw Object.assign(new Error("stat failed"), { code: "EIO", path: source });
            nodeFs.renameSync(source, hold);
            try { return lstatSync(at, opts); }
            finally { nodeFs.renameSync(hold, source); }
          } });
          syncBuiltinESMExports();
        }, () => root.rmtree!(p, step, ids));
      } finally {
        Object.assign(nodeFs, { lstatSync });
        syncBuiltinESMExports();
      }
    } }),
  };
}

test("rmtree does not walk a new folder that replaced a listed leaf", async (t) => {
  await refuses(t, {
    request: request(false), setup: worktree("dist/note"), patch: duringRemoval("replace"),
  }, "os_error", /Is a directory|Operation not permitted|Access is denied/i, ["wt/dist/note/new", "hold"], "error");
});

for (const change of ["miss", "gone", "unreadable"] as const) test(`rmtree unlinks the listed leaf or ignores a genuinely gone entry (${change})`, { skip: win && change === "unreadable" }, async (t) => {
  const run = await sameOp(t, { request: request(false), setup: worktree("dist/note"), index: true, patch: duringRemoval(change) });
  if (!run) return;
  assert.equal(run.answer.branchDeleted, true);
  assert.ok(!run.end.some(([p]) => p === "wt"));
  assert.equal(run.end.some(([p]) => p === "hold"), change === "gone");
});

test("rmtree visits a listed folder that was away only for the first look", async (t) => {
  const run = await sameOp(t, { request: request(false), setup: worktree("dist/sub/note"), index: true, patch: duringRemoval("miss", "sub") });
  if (!run) return;
  assert.equal(run.answer.branchDeleted, true);
  assert.ok(!run.end.some(([p]) => p === "wt"));
});

test("one failed archive stat does not discard the readable siblings from the listing", async (t) => {
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/unreadable", ".workflow/note"),
    patch: {
      python: `${PY_SCAN}
class Unreadable(Look):
    def stat(self, *, follow_symlinks): raise OSError(5, "stat failed", self.e.path)
def scandir(p):
    if sys._getframe(1).f_code.co_name != "_snapshot_files": return real_scandir(p)
    with real_scandir(p) as scan:
        return [Unreadable(e) if e.name == "unreadable" else e for e in scan]
os.scandir = scandir`,
      port: (root, cwd) => {
        const fail = (): never => { throw Object.assign(new Error("stat failed"), { code: "EIO" }); };
        return {
          scandir: (p) => path.normalize(p) === dirOf(cwd, ".workflow") ? fail() : root.scandir!(p),
          lstat: (p) => path.normalize(p) === dirOf(cwd, ".workflow/unreadable") ? fail() : root.lstat!(p),
        };
      },
    },
  }, "worktree_dirty", /left out: 1 unreadable or special entries; nothing was removed/, ["wt/.workflow/note", "wt/.workflow/unreadable", "arch/note"]);
});

test("archive refuses a character device reported by DirEntry.stat (no device created)", async (t) => {
  await refuses(t, {
    request: request(true), setup: worktree(".workflow/device", ".workflow/note"),
    patch: {
      python: `${PY_SCAN}
import types
class Device(Look):
    def is_file(self, *, follow_symlinks): return False
    def stat(self, *, follow_symlinks): return types.SimpleNamespace(st_mode=stat.S_IFCHR | 0o600)
def scandir(p):
    if sys._getframe(1).f_code.co_name != "_snapshot_files": return real_scandir(p)
    with real_scandir(p) as scan:
        return [Device(e) if e.name == "device" else e for e in scan]
os.scandir = scandir`,
      port: (root, cwd) => ({
        scanNames: (p) => root.scanNames!(p).map((e) => path.normalize(p) === dirOf(cwd, ".workflow") && e.name === "device" ? { ...e, file: false } : e),
        lstat: (p) => ({ ...root.lstat!(p), ...(path.normalize(p) === dirOf(cwd, ".workflow/device") ? { kind: "other" } : {}) }),
      }),
    },
  }, "worktree_dirty", /left out: 1 unreadable or special entries; nothing was removed/, ["wt/.workflow/note", "wt/.workflow/device"]);
});
