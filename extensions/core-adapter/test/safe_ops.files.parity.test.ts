// Live parity of `move` and `copy` of safe_ops.py: answer, exit code, files, kinds, modes, link targets, empty folders, kept times and the ordered git calls with the tree
// at each. A case with `patch` changes the folder, or lets a call fail, at the same point on both sides.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import type { EntryOps } from "../fsroot-ops.ts";
import { needPython } from "./_parity.ts";
import { git, initRepo, type OpCase, type OpRun, type Patch, sameOp, write } from "./_safeops.ts";

const win = process.platform === "win32";
/** Permission bits stop nobody here. */
const noRights = win || process.getuid?.() === 0;

type Check = (run: OpRun) => void;
type Skip = "posix" | "rights" | "raw names" | "windows";
interface Named extends OpCase {
  check: Check;
  /** What the running system must have for the case. */
  needs?: Skip;
}
const missing: Record<Skip, string | false> = {
  "posix": win && "not on Windows: links need a privilege there, and it has no such entry",
  "rights": noRights && "permission bits stop nobody here",
  "raw names": process.platform !== "linux" && "the file system takes no such name",
  "windows": !win && "only Windows has device names",
};
const cases = (group: string, table: Record<string, Named>): void => {
  for (const [name, c] of Object.entries(table)) {
    test(`${group}: ${name}`, { skip: c.needs ? missing[c.needs] : false }, async (t: TestContext) => {
      const run = await sameOp(t, { index: group.startsWith("move") && !c.unwrapped, ...c });
      if (run) c.check(run);
    });
  }
};
const did = (action: string, more: Record<string, unknown> = {}): Check => ({ answer }) => {
  assert.deepEqual([answer.ok, answer.action], [true, action], JSON.stringify(answer));
  for (const [k, v] of Object.entries(more)) assert.deepEqual(answer[k], v);
};
const refused = (name: string, detail?: RegExp): Check => ({ answer }) => {
  assert.deepEqual([answer.ok, answer.precondition], [false, name], JSON.stringify(answer));
  if (detail) assert.match(answer.message, detail);
};
const error = (name: string, detail?: RegExp): Check => ({ answer }) => {
  assert.deepEqual([answer.ok, answer.error], [false, name], JSON.stringify(answer));
  if (detail) assert.match(answer.message, detail);
};
const both = (...checks: Check[]): Check => (run) => checks.forEach((c) => c(run));
/** The paths below the working folder at the end. */
const left = (run: OpRun): string[] => run.end.filter(([p]) => p.startsWith("cwd/")).map(([p]) => p.slice("cwd/".length));
const gone = (...names: string[]): Check => (run) => names.forEach((n) => assert.ok(!left(run).some((p) => p === n || p.startsWith(`${n}/`)), `${n} is there`));
const there = (...names: string[]): Check => (run) => names.forEach((n) => assert.ok(left(run).includes(n), `${n} is missing: ${left(run).join(" ")}`));
const gitCalls = (...first: string[]): Check => ({ calls }) => assert.deepEqual(calls.map((c) => c.argv[6]), first);

const ask = (op: "move" | "copy") => (src: string, dst: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({ op, args: { src, dst }, cwd: ".", ...more });
const move = ask("move");
const copy = ask("copy");
const withRepo = (...more: ((cwd: string) => void)[]) => (cwd: string): void => {
  initRepo(cwd);
  for (const f of more) f(cwd);
};
const file = (rel: string, text = "x\n", mode?: number) => (cwd: string): void => {
  write(cwd, rel, text);
  if (mode !== undefined) fs.chmodSync(path.join(cwd, rel), mode);
};
const folder = (rel: string, mode?: number) => (cwd: string): void => {
  fs.mkdirSync(path.join(cwd, rel), { recursive: true });
  if (mode !== undefined) fs.chmodSync(path.join(cwd, rel), mode);
};
const link = (rel: string, target: string) => (cwd: string): void => fs.symlinkSync(target, path.join(cwd, rel));
const fifo = (rel: string) => (cwd: string): void => void execFileSync("mkfifo", [path.join(cwd, rel)]);
/** Times the comparison sees; for folders last, the inner ones first. */
const old = (...rels: string[]) => (cwd: string): void => rels.forEach((rel, i) => fs.utimesSync(path.join(cwd, rel), 1_000_000_000 + i, 1_000_000_000.25 + i * 10));
const committed = (...rels: string[]) => (cwd: string): void => {
  for (const rel of rels) write(cwd, rel, `${rel}\n`);
  git(cwd, "add", "-f", "--", ...rels);
  git(cwd, "commit", "-q", "-m", "more");
};
const none = (): void => {};

/** `os.link` as on a file system without hard links. */
const NO_LINKS: Patch = {
  python: `
def no_link(a, b):
    raise PermissionError(1, "Operation not permitted")
os.link = no_link`,
  port: () => ({ link: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } }),
};
/** `rel` appears right before the first call of the changing function. */
const appears = (py: "link" | "rename" | "mkdir", member: "link" | "renameEntry" | "mkdirExclusive", rel: string, text = "theirs"): Patch => ({
  python: `
real_${py} = os.${py}
def ${py}(*a, **kw):
    if str(a[-1]).replace(os.sep, "/").endswith(${JSON.stringify(`/${rel}`)}):
        os.${py} = real_${py}
        with open(os.path.join(here, ${JSON.stringify(rel)}), "w") as f:
            f.write(${JSON.stringify(text)})
    return real_${py}(*a, **kw)
os.${py} = ${py}`,
  port: (root, cwd) => {
    let open = true;
    return {
      [member]: (...a: Parameters<EntryOps[typeof member]>) => {
        if (open && a.some((x) => typeof x === "string" && x.replaceAll("\\", "/").endsWith(`/${rel}`))) {
          open = false;
          fs.writeFileSync(path.join(cwd, rel), text);
        }
        return (root[member] as (...x: typeof a) => void)(...a);
      },
    };
  },
});
/** The copy of a file starts: `python` and `port` run right before the source `rel` is opened. */
const atOpen = (rel: string, python: string, port: (p: string) => void): Patch => ({
  python: `
real_open = os.open
def open_src(p, *a, **kw):
    if str(p).replace(os.sep, "/").endswith(${JSON.stringify(rel)}):
        os.open = real_open
        with hook():
            ${python}
    return real_open(p, *a, **kw)
os.open = open_src`,
  port: (root, _cwd, hook) => ({
    copyExclusive(...args) {
      if (args[0].replaceAll("\\", "/").endsWith(rel)) hook(() => port(args[0]));
      return root.copyExclusive!(...args);
    },
  }),
});
/** Two patches in one. */
const and = (a: Patch, b: Patch): Patch => ({
  python: a.python + b.python,
  port: (root, cwd, hook) => {
    const first = { ...root, ...a.port(root, cwd, hook) };
    return { ...first, ...b.port(first, cwd, hook) };
  },
  portEnd: (cwd) => [a, b].forEach((x) => x.portEnd?.(cwd)),
});
/** The entry has the mode `bits` while the operation runs: before and after it the test reads all files. */
const locked = (rel: string, bits: number): Patch => {
  let before = 0;
  return {
    python: `
closed = os.path.join(here, ${JSON.stringify(rel)})
atexit.register(os.chmod, closed, stat.S_IMODE(os.lstat(closed).st_mode))
os.chmod(closed, ${bits})`,
    port: (_root, cwd) => {
      before = fs.lstatSync(path.join(cwd, rel)).mode & 0o7777;
      fs.chmodSync(path.join(cwd, rel), bits);
      return {};
    },
    portEnd: (cwd) => fs.chmodSync(path.join(cwd, rel), before),
  };
};
const NO_SPACE = `raise OSError(28, "No space left on device")`;
const full = (): never => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
const statFails = (rel: string): Patch => ({
  python: `
import shutil
real_stat = shutil.copystat
def copystat(a, b, **kw):
    if str(b).replace(os.sep, "/").endswith(${JSON.stringify(rel)}):
        ${NO_SPACE}
    return real_stat(a, b, **kw)
shutil.copystat = copystat`,
  port: (root) => ({
    copyStat(...args) {
      if (args[1].replaceAll("\\", "/").endsWith(rel)) full();
      root.copyStat!(...args);
    },
  }),
});

/** A folder with content, an empty folder, modes and old times. */
const nested = withRepo(
  file("d/b.txt", "bb"), file("d/a.sh", "#!/bin/sh\n", 0o755), file("d/Z.txt", "Z"), file("d/sub/deep/c.txt", "c"), file("d/sub/empty.txt", ""), folder("d/none"),
  file("d/ro.txt", "ro", 0o444), file("d/ü 😀.txt", "u"), folder("d/sub", 0o750), old("d/b.txt", "d/a.sh", "d/sub/deep/c.txt", "d/sub/deep", "d/none", "d/sub", "d"),
);

cases("move", {
  "a tracked file": { request: move("tracked.txt", "moved.txt"), setup: withRepo(old("tracked.txt")), check: both(did("git_mv", { src: "tracked.txt", dst: "moved.txt" }), gitCalls("rev-parse", "ls-files", "status", "mv"), gone("tracked.txt")) },
  "a tracked folder with an ignored file": { request: move("sub", "neu"), setup: withRepo(committed("sub/a.txt", "sub/in/b.txt"), file("sub/x.log")), check: both(did("git_mv"), there("neu/x.log", "neu/in/b.txt"), gone("sub")) },
  "a tracked folder with an untracked file": { request: move("sub", "neu"), setup: withRepo(committed("sub/a.txt"), file("sub/new.txt")), check: both(refused("src_dirty"), there("sub/new.txt")) },
  "a tracked file with changes": { request: move("tracked.txt", "moved.txt"), setup: withRepo(file("tracked.txt", "two\n")), check: refused("src_dirty", /the tracked source has uncommitted changes/) },
  "a tracked file with a staged change": { request: move("tracked.txt", "moved.txt"), setup: withRepo(file("tracked.txt", "two\n"), (cwd) => void git(cwd, "add", "tracked.txt")), check: refused("src_dirty") },
  "a tracked file of a folder below": { request: move("a.txt", "../c.txt", { cwd: "sub" }), setup: withRepo(committed("sub/a.txt")), check: did("git_mv", { src: path.join("sub", "a.txt"), dst: "c.txt" }) },
  "a tracked link": { request: move("l", "m"), setup: withRepo(link("l", "tracked.txt"), (cwd) => { git(cwd, "add", "l"); git(cwd, "commit", "-q", "-m", "l"); }), needs: "posix", check: both(did("git_mv"), there("m")) },
  "a locked index: git mv fails": { request: move("tracked.txt", "moved.txt"), setup: withRepo(file(".git/index.lock", "")), check: both(error("git_failed", /^git_failed: git mv: /), there("tracked.txt"), gone("moved.txt")) },
  "a tracked folder into itself": { request: move("sub", "sub/in"), setup: withRepo(committed("sub/a.txt")), check: both(error("git_failed"), there("sub/a.txt")) },
  "an untracked file": { request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt", "x", 0o640), old("a.txt")), check: both(did("rename_file"), gitCalls("rev-parse", "ls-files"), gone("a.txt"), there("b.txt")) },
  "an ignored file with a name git could read as a pattern": { request: move("[a]*.log", "ü 😀.log"), setup: withRepo(...(win ? [file("[a].log")] : [file("[a]*.log")])), needs: "posix", check: did("rename_file") },
  "a read-only file": { request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt", "x", 0o444)), check: win ? error("os_error") : did("rename_file") },
  "a file into another folder, absolute paths": { request: move("{cwd}/a.txt", "{cwd}/sub/b.txt"), setup: withRepo(file("a.txt"), folder("sub")), check: did("rename_file", { src: "a.txt", dst: path.join("sub", "b.txt") }) },
  "an untracked folder": { request: move("d", "e"), setup: nested, check: both(did("rename_dir"), gone("d"), there("e/none", "e/sub/deep/c.txt")) },
  "an untracked folder into itself": { request: move("d", "d/e"), setup: withRepo(file("d/a.txt")), check: both(error("os_error"), there("d/a.txt")) },
  "a file link": { request: move("l", "m"), setup: withRepo(link("l", "tracked.txt")), needs: "posix", check: both(did("rename_link"), gone("l"), there("m")) },
  "a folder link": { request: move("l", "m"), setup: withRepo(folder("d"), link("l", "d")), needs: "posix", check: both(did("rename_link"), there("m", "d")) },
  "a dangling link": { request: move("l", "m"), setup: withRepo(link("l", "nowhere")), needs: "posix", check: did("rename_link") },
  "a link out of the workspace": { request: move("l", "m"), setup: withRepo(link("l", "../repo")), needs: "posix", check: both(refused("outside_workspace"), there("l")) },
  "a named pipe": { request: move("p", "q"), setup: withRepo(fifo("p")), needs: "posix", check: did("rename_link") },
  "onto a file": { request: move("tracked.txt", "b.txt"), setup: withRepo(file("b.txt")), check: both(refused("dst_exists", /b\.txt already exists/), there("tracked.txt")) },
  "onto an empty folder": { request: move("d", "e"), setup: withRepo(file("d/a.txt"), folder("e")), check: refused("dst_exists") },
  "onto a dangling link": { request: move("tracked.txt", "l"), setup: withRepo(link("l", "nowhere")), needs: "posix", check: refused("dst_exists") },
  "a missing source": { request: move("nope", "b"), check: refused("src_missing") },
  "without git, inside the folder": { request: move("a.txt", "b.txt"), setup: file("a.txt"), check: both(did("rename_file"), gitCalls("rev-parse", "rev-parse", "ls-files")) },
  "without git, a folder": { request: move("d", "e"), setup: file("d/a.txt"), check: did("rename_dir") },
  "roots in the request do not count": { request: move("tracked.txt", "{cwd}/../repo/b", { srcRoots: ["{cwd}/../repo"], dstRoots: ["{cwd}/../repo"] }), check: refused("outside_workspace") },
  "a folder nobody may write": { request: move("d/a.txt", "b.txt"), setup: withRepo(file("d/a.txt"), folder("d", 0o555)), needs: "rights", check: both(error("os_error", /Permission denied/), there("d/a.txt")) },
  "from a folder nobody may write, a folder": { request: move("d/in", "e"), setup: withRepo(file("d/in/a.txt"), folder("d", 0o555)), needs: "rights", check: error("os_error", /Permission denied: '.*' -> '.*'/) },
  "unwrapped": { request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt")), unwrapped: true, check: did("rename_file") },
});

/** The folder `e` appears right before the second question whether it is there. */
const APPEARS_LATE: Patch = {
  python: `
real_lexists = os.path.lexists
asked = []
def lexists(p):
    if os.path.basename(p) == "e":
        asked.append(p)
        if len(asked) == 2:
            os.mkdir(p)
    return real_lexists(p)
os.path.lexists = lexists`,
  port: (root) => {
    let asked = 0;
    return { lexists: (p) => {
      if (path.basename(p) === "e" && ++asked === 2) fs.mkdirSync(p);
      return root.lexists!(p);
    } };
  },
};
/** The times of `in/b` cannot be set, nor can the file be removed again. */
const STUCK: Patch = {
  python: `
import shutil
inner = os.path.join(here, "in")
atexit.register(os.chmod, inner, 0o755)
def copystat(a, b, **kw):
    os.chmod(inner, 0o555)
    ${NO_SPACE}
shutil.copystat = copystat`,
  port: (_root, cwd) => ({ copyStat: () => {
    fs.chmodSync(path.join(cwd, "in"), 0o555);
    full();
  } }),
  portEnd: (cwd) => fs.chmodSync(path.join(cwd, "in"), 0o755),
};

cases("move, the folder changes or a call fails", {
  "the target of a folder appears after the first look": { request: move("d", "e"), setup: withRepo(file("d/a.txt")), patch: APPEARS_LATE, check: both(refused("dst_exists", /appeared before the move/), there("d/a.txt", "e")) },
  "no hard links": { request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt", "x".repeat(1_100_000), 0o640), old("a.txt")), patch: NO_LINKS, check: both(did("rename_file"), gone("a.txt"), there("b.txt")) },
  "no hard links, and the target appears": {
    request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt")),
    patch: and(NO_LINKS, atOpen("/a.txt", `open(os.path.join(here, "b.txt"), "x").close()`, (p) => fs.writeFileSync(path.join(path.dirname(p), "b.txt"), "", { flag: "wx" }))),
    check: both(refused("dst_exists", /appeared before the move/), there("a.txt", "b.txt")),
  },
  "no hard links, and the copy fails": { request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt")), patch: and(NO_LINKS, statFails("/b.txt")), check: both(error("os_error", /No space left/), there("a.txt"), gone("b.txt")) },
  "no hard links, a source nobody may read": { request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt")), patch: and(NO_LINKS, locked("a.txt", 0o000)), needs: "rights", check: both(error("os_error", /Permission denied: '.*a\.txt'/), there("a.txt"), gone("b.txt")) },
  "the target of a file appears": { request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt")), patch: appears("link", "link", "b.txt"), check: both(refused("dst_exists", /appeared before the move/), there("a.txt", "b.txt")) },
  "a file appears where a folder goes": { request: move("d", "e"), setup: withRepo(file("d/a.txt")), patch: appears("rename", "renameEntry", "e"), needs: "posix", check: both(error("os_error", /Not a directory: '.*' -> '.*'/), there("d/a.txt", "e")) },
  "a file appears where a link goes: it is replaced, as rename does": { request: move("l", "m"), setup: withRepo(link("l", "tracked.txt")), patch: appears("rename", "renameEntry", "m"), needs: "posix", check: did("rename_link") },
});

cases("copy", {
  "a file": { request: copy("a.txt", "b.txt"), setup: withRepo(file("a.txt", "data", 0o640), old("a.txt")), check: both(did("copy_file", { bytes: 4, src: "a.txt", dst: "b.txt" }), gitCalls("rev-parse"), there("a.txt", "b.txt")) },
  "an empty file": { request: copy("a", "b"), setup: withRepo(file("a", "")), check: did("copy_file", { bytes: 0 }) },
  "a file of several blocks": { request: copy("a", "b"), setup: withRepo(file("a", "0123456789".repeat(250_000))), check: did("copy_file", { bytes: 2_500_000 }) },
  "a read-only file": { request: copy("a", "b"), setup: withRepo(file("a", "x", 0o444)), check: did("copy_file") },
  "an executable tracked file with changes": { request: copy("tracked.txt", "b"), setup: withRepo(file("tracked.txt", "new", 0o755)), check: did("copy_file") },
  "a folder": { request: copy("d", "e"), setup: nested, check: both(did("copy_dir", { files: 7 }), there("d/none", "e/none", "e/sub/deep/c.txt")) },
  "an empty folder": { request: copy("d", "e"), setup: withRepo(folder("d", 0o700), old("d")), check: did("copy_dir", { files: 0 }) },
  "a folder into itself": { request: copy("d", "d/e"), setup: withRepo(file("d/a.txt"), file("d/in/b.txt")), check: both(did("copy_dir", { files: 2 }), there("d/e/in/b.txt"), gone("d/e/e")) },
  "a folder with a repository inside": { request: copy("d", "e"), setup: withRepo(file("d/.git/config", "c")), check: did("copy_dir", { files: 1 }) },
  "a folder with more entries than run at once": { request: copy("d", "e"), setup: withRepo((cwd) => { for (let i = 0; i < 300; i++) write(cwd, `d/${i % 7}/f${i}`, String(i)); }), check: did("copy_dir", { files: 300 }) },
  "special mode bits": { request: copy("d", "e"), setup: withRepo(file("d/a", "x", 0o4750), folder("d/in", 0o1777), folder("d", 0o2755)), needs: "posix", check: did("copy_dir") },
  "without git, inside the folder": { request: copy("d", "e"), setup: file("d/a.txt"), check: did("copy_dir") },
  "a missing source": { request: copy("nope", "b"), check: refused("src_missing") },
  "onto a file": { request: copy("tracked.txt", "b"), setup: withRepo(file("b")), check: refused("dst_exists") },
  "onto a dangling link": { request: copy("tracked.txt", "l"), setup: withRepo(link("l", "nowhere")), needs: "posix", check: refused("dst_exists") },
  "a link": { request: copy("l", "b"), setup: withRepo(link("l", "tracked.txt")), needs: "posix", check: refused("src_symlink", /the source is a symlink or junction/) },
  "a dangling link": { request: copy("l", "b"), setup: withRepo(link("l", "nowhere")), needs: "posix", check: refused("src_symlink") },
  "a link inside": { request: copy("d", "e"), setup: withRepo(file("d/a.txt"), folder("d/in"), link("d/in/l", "../a.txt")), needs: "posix", check: both(refused("src_symlink", /a symlink or junction: in.l/), gone("e")) },
  "a named pipe": { request: copy("p", "q"), setup: withRepo(fifo("p")), needs: "posix", check: refused("src_not_regular", /neither a regular file nor a directory/) },
  "a named pipe inside": { request: copy("d", "e"), setup: withRepo(folder("d"), fifo("d/p")), needs: "posix", check: both(refused("src_not_regular", /a special file: p/), gone("e")) },
  "a link and a pipe inside: the first by code point counts": { request: copy("d", "e"), setup: withRepo(folder("d"), fifo("d/～"), link("d/\u{1f600}", "x")), needs: "posix", check: refused("src_not_regular") },
  "a source nobody may read": { request: copy("a", "b"), setup: withRepo(file("a")), patch: locked("a", 0o000), needs: "rights", check: both(error("os_error", /Permission denied: '.*a'/), gone("b")) },
  "a target folder nobody may write": { request: copy("tracked.txt", "d/b"), setup: withRepo(folder("d", 0o555)), needs: "rights", check: error("os_error", /Permission denied: '.*d.b'/) },
  "a folder, the target folder nobody may write": { request: copy("s", "d/b"), setup: withRepo(file("s/a"), folder("d", 0o555)), needs: "rights", check: error("os_error", /Permission denied: '.*d.b'/) },
  "a file inside nobody may read": { request: copy("d", "e"), setup: withRepo(file("d/a"), file("d/b"), folder("d/c")), patch: locked("d/b", 0o000), needs: "rights", check: both(error("copy_failed", /Permission denied: '.*b' \(partial copy rolled back\)/), gone("e"), there("d/a")) },
  "the top folder nobody may list": { request: copy("d", "e"), setup: withRepo(file("d/a")), patch: locked("d", 0o311), needs: "rights", check: both(error("os_error", /Permission denied: '.*d\/'/), gone("e")) },
  "a folder inside nobody may list": { request: copy("d", "e"), setup: withRepo(file("d/in/a")), patch: locked("d/in", 0o000), needs: "rights", check: both(error("os_error", /Permission denied: '.*in'/), gone("e")) },
  "a folder inside whose entries nobody may look at": { request: copy("d", "e"), setup: withRepo(file("d/in/b"), file("d/in/a")), patch: locked("d/in", 0o444), needs: "rights", check: both(error("os_error", /Permission denied: '.*in\/a'/), gone("e")) },
  "a folder nobody may write is copied as such": { request: copy("d", "e"), setup: withRepo(file("d/in/a"), folder("d/in", 0o555), folder("d", 0o555)), needs: "posix", check: did("copy_dir") },
  "unwrapped": { request: copy("tracked.txt", "b.txt"), unwrapped: true, check: did("copy_file") },
});

const ten = withRepo(file("d/a", "0123456789"), file("d/in/b", "0123456789"));
const capped = (config: unknown, src = "d"): Record<string, unknown> => copy(src, "e", { config });
cases("copy, the size cap", {
  "a file over it": { request: capped({ copyMaxBytes: 9 }, "d/a"), setup: ten, check: both(refused("size_cap", /larger than copyMaxBytes \(9\)/), gone("e")) },
  "a file of just that size": { request: capped({ copyMaxBytes: 10 }, "d/a"), setup: ten, check: did("copy_file") },
  "a folder over it": { request: capped({ copyMaxBytes: 19 }), setup: ten, check: both(refused("size_cap", /\(19\)/), gone("e")) },
  "a folder of just that size": { request: capped({ copyMaxBytes: 20 }), setup: ten, check: did("copy_dir") },
  "zero": { request: capped({ copyMaxBytes: 0 }), setup: ten, check: refused("size_cap") },
  "zero, an empty file": { request: capped({ copyMaxBytes: 0 }, "a"), setup: withRepo(file("a", "")), check: did("copy_file") },
  "in a whole config": { request: capped({ safety: { ops: { copyMaxBytes: 5 } } }), setup: ten, check: refused("size_cap") },
  "a value of another type is the default": { request: capped({ copyMaxBytes: true }), setup: ten, check: did("copy_dir") },
  "a negative one is the default": { request: capped({ copyMaxBytes: -1 }), setup: ten, check: did("copy_dir") },
  "more than a double can count": { request: `{"op":"copy","cwd":".","args":{"src":"d","dst":"e"},"config":{"copyMaxBytes":${"9".repeat(40)}}}`, setup: ten, check: did("copy_dir") },
  "the first refusal by name counts: the cap before a later link": { request: capped({ copyMaxBytes: 5 }), setup: withRepo(file("d/a", "0123456789"), link("d/b", "a")), needs: "posix", check: refused("size_cap") },
});

/** `<top>/extra` with files, `<top>/other`, and a link to the first. */
const extra = withRepo((cwd) => {
  const top = path.dirname(cwd);
  for (const rel of ["repo/own/plan.md", "repo/own/sub/r.md", "repo/foreign/plan.md", "repo/own/.git/x"]) write(top, rel, "x\n");
  if (!win) fs.symlinkSync("own", path.join(top, "repo", "alias"));
});
const own = "{cwd}/../repo/own";
const roots = (src: string, dst: string, more: Record<string, unknown>): Record<string, unknown> => copy(src, dst, more);
cases("copy, extra roots", {
  "from srcRoots": { request: roots(`${own}/plan.md`, "p.md", { srcRoots: [own] }), setup: extra, check: did("copy_file", { dst: "p.md" }) },
  "a folder from srcRoots": { request: roots(`${own}/sub`, "s", { srcRoots: [own] }), setup: extra, check: did("copy_dir") },
  "from a root that is a link": { request: roots(`${own}/plan.md`, "p.md", { srcRoots: ["{cwd}/../repo/alias"] }), setup: extra, needs: "posix", check: did("copy_file") },
  "a pinned root is taken as it is": { request: roots(`${own}/plan.md`, "p.md", { pinnedSrcRoots: ["{cwd}/../repo/alias"] }), setup: extra, needs: "posix", check: refused("outside_workspace") },
  "a pinned root need not be a folder": { request: roots(`${own}/plan.md`, "p.md", { pinnedSrcRoots: ["{cwd}/../nope", own] }), setup: extra, check: did("copy_file") },
  "a root that is no folder is left out": { request: roots(`${own}/plan.md`, "p.md", { srcRoots: ["{cwd}/../nope", own] }), setup: extra, check: did("copy_file") },
  "another folder": { request: roots("{cwd}/../repo/foreign/plan.md", "p.md", { srcRoots: [own], pinnedSrcRoots: [] }), setup: extra, check: refused("outside_workspace") },
  "the root itself": { request: roots(own, "p", { srcRoots: [own] }), setup: extra, check: refused("outside_workspace") },
  "inside .git of a root": { request: roots(`${own}/.git/x`, "p", { srcRoots: [own] }), setup: extra, check: refused("inside_git_dir") },
  "to dstRoots": { request: roots("tracked.txt", `${own}/t.txt`, { dstRoots: [own] }), setup: extra, check: did("copy_file", { src: "tracked.txt" }) },
  "dstRoots do not allow a source, nor srcRoots a target": { request: roots(`${own}/plan.md`, `${own}/q.md`, { srcRoots: [own] }), setup: extra, check: refused("outside_workspace", /dst resolves/) },
  "null is none": { request: roots("tracked.txt", "b", { srcRoots: null, dstRoots: null, pinnedSrcRoots: null }), check: did("copy_file") },
  ...Object.fromEntries((["srcRoots", "pinnedSrcRoots", "dstRoots"] as const).flatMap((key) => [["a text", "/x"], ["a relative path", ["x"]], ["an empty text", [""]], ["a NUL", ["/a\0"]], ["a number inside", ["{cwd}", 1]], ["an object", {}], ["false", false]].map(([what, value]) =>
    [`${key}: ${what as string}`, { request: roots("nope", "b", { [key as string]: value, cwd: "nope" }), setup: none, check: refused("bad_request", new RegExp(`${key} must be a list of absolute paths`)) }] as const))),
});

cases("copy, the folder changes or a call fails", {
  "the target of a file appears": { request: copy("a", "b"), setup: withRepo(file("a")), patch: atOpen("/a", `open(os.path.join(here, "b"), "x").close()`, (p) => fs.writeFileSync(path.join(path.dirname(p), "b"), "", { flag: "wx" })), check: both(refused("dst_exists", /appeared before the copy/), there("b")) },
  "the target of a folder appears": { request: copy("d", "e"), setup: ten, patch: appears("mkdir", "mkdirExclusive", "e"), check: both(refused("dst_exists", /appeared before the copy/), there("e")) },
  "a file grows past the cap": { request: capped({ copyMaxBytes: 12 }, "d/a"), setup: ten, patch: atOpen("/a", `open(p, "a").write("more")`, (p) => fs.appendFileSync(p, "more")), check: both(error("size_cap", /grew past/), gone("e")) },
  "a file inside grows past the rest of the cap": { request: capped({ copyMaxBytes: 22 }), setup: ten, patch: atOpen("in/b", `open(p, "a").write("more")`, (p) => fs.appendFileSync(p, "more")), check: both(error("size_cap", /^size_cap: the source grew/), gone("e")) },
  "a file inside becomes a link": { request: copy("d", "e"), setup: ten, patch: atOpen("in/b", `os.unlink(p); os.symlink("../a", p)`, (p) => { fs.unlinkSync(p); fs.symlinkSync("../a", p); }), needs: "posix", check: both(error("copy_failed", /Too many levels of symbolic links: '.*in\/b'/), gone("e")) },
  "a file inside is gone": { request: copy("d", "e"), setup: ten, patch: atOpen("in/b", `os.unlink(p)`, (p) => fs.unlinkSync(p)), check: both(error("copy_failed", /rolled back/), gone("e")) },
  "a copy that fails and cannot be removed: the first error counts": { request: copy("a", "in/b"), setup: withRepo(file("a"), folder("in", 0o755)), patch: STUCK, needs: "rights", check: both(error("os_error", /No space left/), there("in/b")) },
  "a target inside appears": {
    request: copy("d", "e"), setup: ten, patch: atOpen("in/b", `open(os.path.join(here, "e", "in", "b"), "x").close()`, (p) => fs.writeFileSync(p.replace(/d([\\/]in[\\/]b)$/, "e$1"), "", { flag: "wx" })),
    check: both(error("copy_failed", /exists/), there("e/in/b"), gone("e/a")), // what somebody else made stays, with its folders
  },
  "the mode and times of a file cannot be set": { request: copy("d", "e"), setup: ten, patch: statFails("e/in/b"), check: both(error("copy_failed", /No space left on device \(partial/), gone("e")) },
  "the times of a folder cannot be set": { request: copy("d", "e"), setup: ten, patch: statFails("e/in"), check: both(error("copy_failed", /No space left on device \(partial/), gone("e")) },
  "an entry goes while the source is looked at": {
    request: copy("d", "e"), setup: ten, patch: {
      python: `
import contextlib
real_scandir = os.scandir
def scandir(p):
    seen = list(real_scandir(p))
    if any(e.name == "a" for e in seen):
        os.unlink(os.path.join(p, "a"))
    return contextlib.nullcontext(seen)
os.scandir = scandir`,
      port: (root) => ({ readdir: (p) => {
        const seen = root.readdir(p);
        if (seen.includes("a")) fs.unlinkSync(path.join(p, "a"));
        return seen;
      } }),
    },
    check: both(error("os_error", win ? /WinError 2/ : /No such file or directory: '.*\/a'/), gone("e")),
  },
});

/** What takes the place of the folder: a link to a folder outside the checkout (but inside the parity sandbox, so the identity check has to refuse it), a link to the
 * folder itself under its new name ("away": moved into that outside folder), or that outside folder itself. `aged`, a folder below the moved one, gets an old time. */
type Swap = "outside" | "itself" | "away" | "plain";
function swapHolding(cwd: string, rel: string, to: Swap = "outside", aged?: string): void {
  const p = path.join(cwd, rel);
  const other = path.join(cwd, "..", "outside");
  const saved = to === "away" ? path.join(other, "saved") : `${p}-saved`;
  fs.renameSync(p, saved);
  if (to === "plain") fs.renameSync(other, p);
  else fs.symlinkSync(to === "outside" ? other : saved, p, win ? "junction" : "dir");
  if (aged) fs.utimesSync(path.join(saved, aged), 1_000_000_000, 1_000_000_000);
}
const SWAP_HOLDING = `
@hook()
def swap_holding(rel, to="outside", aged=None):
    p = os.path.normpath(os.path.join(here, rel))  # mklink reads a forward slash as a switch
    outside = os.path.join(os.path.dirname(here), "outside")
    saved = os.path.join(outside, "saved") if to == "away" else p + "-saved"
    os.rename(p, saved)
    if to == "plain":
        os.rename(outside, p)
        return
    if to != "outside":
        outside = saved
    if sys.platform == "win32":
        import subprocess
        result = real(["cmd.exe", "/d", "/c", "mklink", "/J", p, outside], capture_output=True)
        result.check_returncode()
    else:
        os.symlink(outside, p)
    if aged:
        os.utime(os.path.join(saved, os.path.normpath(aged)), (1_000_000_000, 1_000_000_000))
`;
const outside = (...files: string[]) => (cwd: string): void => {
  const top = path.join(cwd, "..", "outside");
  fs.mkdirSync(top);
  for (const f of files) write(top, f, "foreign");
};
const changed = (rel: string): Check => ({ answer }) => assert.deepEqual(answer, {
  ok: false, error: "copy_failed",
  message: `copy_failed: the destination changed during the copy: ${rel} (entries that could not be checked were left in place)`,
});
const outsideHas = (...files: string[]): Check => ({ end }) => {
  assert.deepEqual(end.filter(([p, kind]) => p.startsWith("outside/") && kind === "file").map(([p]) => p).sort(), files.map((f) => `outside/${f}`).sort());
};
/** Nothing was created in these folders at any time, also not something the rollback removed again: each still has the time `old` gave it. */
const untouched = (...folders: string[]): Check => ({ end }) => folders.forEach((f) => assert.ok(end.some(([p, kind, , time]) => p === f && kind === "dir" && time), `${f} was changed`));

/** The swap comes while the source is listed: after the first look at the holding folder, before the first `mkdir` and its check. */
function swapInScan(src: string, hold: string): Patch {
  return {
    python: SWAP_HOLDING + `
import contextlib
real_scandir = os.scandir
def scandir(p):
    if os.path.relpath(p, here).replace(os.sep, "/") != ${JSON.stringify(src)}:
        return real_scandir(p)
    seen = list(real_scandir(p))
    swap_holding(${JSON.stringify(hold)})
    return contextlib.nullcontext(seen)
os.scandir = scandir`,
    port: (root, cwd, hook) => ({ readdir(p) {
      const seen = root.readdir(p);
      if (path.relative(cwd, p).replaceAll("\\", "/") === src) hook(() => swapHolding(cwd, hold));
      return seen;
    } }),
  };
}
/** The swap comes right after the named folder was made, before the first look at it. */
function swapAfterMkdir(rel: string, hold: string): Patch {
  return {
    python: SWAP_HOLDING + `
real_mkdir = os.mkdir
def mkdir(p, *a, **kw):
    real_mkdir(p, *a, **kw)
    if os.path.relpath(p, here).replace(os.sep, "/") == ${JSON.stringify(rel)}:
        swap_holding(${JSON.stringify(hold)})
os.mkdir = mkdir`,
    port: (root, cwd, hook) => ({ mkdirExclusive(...args) {
      root.mkdirExclusive!(...args);
      if (path.relative(cwd, args[0]).replaceAll("\\", "/") === rel) hook(() => swapHolding(cwd, hold));
    } }),
  };
}
/** The swap comes after a file was copied and both its files are closed (Windows renames no folder with an open file below it); the source `lost` can go at the same point. */
function swapAfterFile(rel: string, hold: string, to?: Swap, lost?: string, aged?: string): Patch {
  return {
    python: SWAP_HOLDING + `
import safe_ops
real_copy = safe_ops._exclusive_copy_file
def copy_and_swap(a, b, *args, **kw):
    out = real_copy(a, b, *args, **kw)
    if os.path.relpath(b, here).replace(os.sep, "/") == ${JSON.stringify(rel)}:
        ${lost ? `with hook(): os.rename(os.path.normpath(os.path.join(here, ${JSON.stringify(lost)})), os.path.join(here, "lost"))` : "pass"}
        swap_holding(${JSON.stringify(hold)}, ${JSON.stringify(to ?? "outside")}, ${aged ? JSON.stringify(aged) : "None"})
    return out
safe_ops._exclusive_copy_file = copy_and_swap
runpy.run_path = lambda *a, **kw: sys.exit(safe_ops.main())`,
    port: (root, cwd, hook) => ({ copyExclusive(...args) {
      const n = root.copyExclusive!(...args);
      if (path.relative(cwd, args[1]).replaceAll("\\", "/") === rel) hook(() => {
        if (lost) fs.renameSync(path.join(cwd, lost), path.join(cwd, "lost"));
        swapHolding(cwd, hold, to, aged);
      });
      return n;
    } }),
  };
}
/** The swap comes right after the last look of the path checks: the holding folder is first noted when it already lies behind the link. */
function swapAfterChecks(rel: string, hold: string): Patch {
  return {
    python: SWAP_HOLDING + `
real_lexists = os.path.lexists
def lexists(p):
    found = real_lexists(p)
    if os.path.relpath(p, here).replace(os.sep, "/") == ${JSON.stringify(rel)}:
        os.path.lexists = real_lexists
        swap_holding(${JSON.stringify(hold)})
    return found
os.path.lexists = lexists`,
    port: (root, cwd, hook) => {
      let open = true;
      return { lexists(p) {
        const found = root.lexists!(p);
        if (open && path.relative(cwd, p).replaceAll("\\", "/") === rel) {
          open = false;
          hook(() => swapHolding(cwd, hold));
        }
        return found;
      } };
    },
  };
}
function swapAndFail(rel: string, hold: string, to?: Swap, aged?: string): Patch {
  return {
    python: SWAP_HOLDING + `
import shutil
real_meta = shutil.copystat
def copy_and_fail(a, b, **kw):
    if os.path.relpath(b, here).replace(os.sep, "/") == ${JSON.stringify(rel)}:
        swap_holding(${JSON.stringify(hold)}, ${JSON.stringify(to ?? "outside")}, ${aged ? JSON.stringify(aged) : "None"})
        ${NO_SPACE}
    return real_meta(a, b, **kw)
shutil.copystat = copy_and_fail`,
    port: (root, cwd, hook) => ({ copyExclusive(...args) {
      return root.copyExclusive!.apply({ ...root, copyStat(...facts: Parameters<NonNullable<typeof root.copyStat>>) {
        if (path.relative(cwd, facts[1]).replaceAll("\\", "/") === rel) {
          hook(() => swapHolding(cwd, hold, to, aged));
          full();
        }
        root.copyStat!(...facts);
      } }, args);
    } }),
  };
}

cases("copy destination identity", {
  "T7: a swap before a later file create": {
    request: copy("src", "out"), setup: withRepo(file("src/a"), file("src/b"), outside()),
    patch: swapAfterFile("out/a", "out"), check: both(changed("out/b"), outsideHas()),
  },
  "T7: a swap before the first mkdir": {
    request: copy("src", "hold/out"), setup: withRepo(file("src/a"), folder("hold"), outside(), old("../outside")),
    patch: swapInScan("src", "hold"), check: both(changed("hold/out"), outsideHas(), untouched("outside")),
  },
  "T7: a swap before a later mkdir": {
    request: copy("src", "out"), setup: withRepo(file("src/a"), folder("src/sub"), outside(), old("../outside")),
    patch: swapAfterFile("out/a", "out"), check: both(changed("out/sub"), outsideHas(), untouched("outside")),
  },
  "T7: a swap after first mkdir before its look": {
    request: copy("src", "hold/out"), setup: withRepo(file("src/a"), folder("hold"), outside(), folder("../outside/out"), old("../outside/out")),
    patch: swapAfterMkdir("hold/out", "hold"), check: both(changed("hold/out"), outsideHas(), untouched("outside/out")),
  },
  "T7: a swap after later mkdir before its look": {
    request: copy("src", "out"), setup: withRepo(file("src/sub/a"), outside(), folder("../outside/sub"), old("../outside/sub")),
    patch: swapAfterMkdir("out/sub", "out"), check: both(changed("out/sub"), outsideHas(), untouched("outside/sub")),
  },
  "T7: a swap before folder times": {
    request: copy("src", "out"), setup: withRepo(file("src/sub/a"), outside(), folder("../outside/sub"), old("../outside/sub")),
    patch: swapAfterFile("out/sub/a", "out"), check: both(changed("out/sub"), outsideHas()),
  },
  "T7: a swap before folder times, and the source folder is gone: the swap counts": {
    request: copy("src", "out"), setup: withRepo(file("src/sub/a"), outside(), folder("../outside/sub")),
    patch: swapAfterFile("out/sub/a", "out", "outside", "src/sub"), check: both(changed("out/sub"), outsideHas()),
  },
  "T7: another plain folder before the times of the top folder": {
    request: copy("src", "out"), setup: withRepo(file("src/a"), outside("keep"), old("../outside")),
    patch: swapAfterFile("out/a", "out", "plain"), check: both(changed("out"), there("out/keep", "out-saved/a")),
  },
  "T7: the folder itself behind a link before a later file": {
    request: copy("src", "out"), setup: withRepo(file("src/a"), file("src/b"), outside()),
    patch: swapAfterFile("out/a", "out", "itself"), check: both(changed("out/b"), there("out-saved/a"), gone("out-saved/b")),
  },
  "T7: the folder itself behind a link before a later mkdir": {
    request: copy("src", "out"), setup: withRepo(file("src/a"), folder("src/sub"), outside()),
    patch: swapAfterFile("out/a", "out", "itself"), check: both(changed("out/sub"), gone("out-saved/sub")),
  },
  "T7: the folder itself behind a link before folder times": {
    request: copy("src", "out"), setup: withRepo(file("src/sub/a"), outside()),
    patch: swapAfterFile("out/sub/a", "out", "itself"), check: both(changed("out/sub"), there("out-saved/sub", "out-saved/sub/a")), // no delete goes through the link, not even for the own file
  },
  "T7: a target below a link inside the workspace still works": {
    request: copy("src", "alias/out"), setup: withRepo(file("src/sub/a", "a", 0o640), folder("src/sub", 0o750), old("src/sub/a", "src/sub", "src"), folder("hold"),
      (cwd) => fs.symlinkSync(path.join(cwd, "hold"), path.join(cwd, "alias"), win ? "junction" : "dir")),
    check: both(did("copy_dir", { dst: path.join("hold", "out"), files: 1 }), there("hold/out/sub/a")),
  },
  "T8: rollback behind a link to the folder itself deletes nothing": {
    request: copy("src", "hold/out"), setup: withRepo(file("src"), folder("hold"), outside()),
    patch: swapAndFail("hold/out", "hold", "itself"), check: both(changed("hold/out"), there("src", "hold-saved/out")),
  },
  "T8: rollback leaves foreign entries but removes the own sibling": {
    request: copy("src", "out"), setup: withRepo(file("src/a"), file("src/sub/a"), file("src/sub/z"), folder("src/sub/empty"), outside("a", "z"), folder("../outside/empty")),
    patch: swapAndFail("out/sub/z", "out/sub"), check: both(changed("out/sub/z"), outsideHas("a", "z"), gone("out/a")),
  },
  "T8: single-file rollback leaves the foreign entry": {
    request: copy("src", "hold/out"), setup: withRepo(file("src"), folder("hold"), outside("out")),
    patch: swapAndFail("hold/out", "hold"), check: both(changed("hold/out"), outsideHas("out"), there("src", "hold-saved/out")),
  },
  "T14: a dangling link appears at the exclusive copy target": {
    request: copy("src", "out"), setup: withRepo(file("src"), outside(), folder("../outside/hole")),
    patch: atOpen("/src", `exec(${JSON.stringify(`
hole = os.path.join(os.path.dirname(here), "outside", "hole")
if sys.platform == "win32":
    real(["cmd.exe", "/d", "/c", "mklink", "/J", os.path.join(here, "out"), hole], capture_output=True, check=True)
else:
    os.symlink(hole, os.path.join(here, "out"))
os.rmdir(hole)
`)})`, (p) => {
      const hole = path.join(path.dirname(p), "..", "outside", "hole");
      fs.symlinkSync(hole, path.join(path.dirname(p), "out"), win ? "junction" : "dir");
      fs.rmdirSync(hole);
    }),
    check: both(refused("dst_exists", /appeared before the copy/), there("out"), outsideHas()),
  },
});
cases("move destination identity", {
  "T8: fallback rollback leaves the foreign entry and keeps the source": {
    request: move("src", "hold/out"), setup: withRepo(file("src"), folder("hold"), outside("out")),
    patch: and(NO_LINKS, swapAndFail("hold/out", "hold")), check: both(changed("hold/out"), outsideHas("out"), there("src", "hold-saved/out")),
  },
});

// A folder above the holding one is moved away and linked back: the path leads to the same folder as before, but no longer as its own real path.
for (const [where, to, saved] of [["inside the worktree", "itself", "cwd/out-saved"], ["outside it", "away", "outside/saved"]] as const) {
  /** At the end these are the only entries below the holding folder behind the link, which nobody changed in between. */
  const kept = (hold: string, ...names: string[]): Check => both(untouched(`${saved}/${hold}`), ({ end }) => {
    const below = `${saved}/${hold}/`;
    assert.deepEqual(end.filter(([p]) => p.startsWith(below)).map(([p]) => p.slice(below.length)).sort(), names);
  });
  cases(`an ancestor moved ${where} and linked back`, {
    "before a later file": {
      request: copy("src", "out"), setup: withRepo(file("src/sub/a"), file("src/sub/b"), outside()),
      patch: swapAfterFile("out/sub/a", "out", to, undefined, "sub"), check: both(changed("out/sub/b"), kept("sub", "a")),
    },
    "two levels up, before a later file": {
      request: copy("src", "out"), setup: withRepo(file("src/x/y/a"), file("src/x/y/b"), outside()),
      patch: swapAfterFile("out/x/y/a", "out", to, undefined, "x/y"), check: both(changed("out/x/y/b"), kept("x/y", "a")),
    },
    "before a later mkdir": {
      request: copy("src", "out"), setup: withRepo(file("src/sub/a"), folder("src/sub/d"), outside()),
      patch: swapAfterFile("out/sub/a", "out", to, undefined, "sub"), check: both(changed("out/sub/d"), kept("sub", "a")),
    },
    "before folder times": {
      request: copy("src", "out"), setup: withRepo(file("src/sub/deep/a"), outside()),
      patch: swapAfterFile("out/sub/deep/a", "out", to, undefined, "sub/deep"), check: both(changed("out/sub/deep"), kept("sub/deep", "a")),
    },
    "before a rollback": {
      request: copy("src", "out"), setup: withRepo(file("src/sub/a"), file("src/sub/b"), outside()),
      patch: swapAndFail("out/sub/b", "out", to, "sub"), check: both(changed("out/sub/b"), kept("sub", "a", "b")),
    },
  });
}
for (const [name, request, linkless] of [["move without hard links", move("src/a", "hold/sub/out"), true], ["copy of a file", copy("src/a", "hold/sub/out"), false],
  ["copy of a folder", copy("src", "hold/sub/out"), false]] as const) {
  const swap = swapAfterChecks("hold/sub/out", "hold");
  cases("an ancestor swapped before the holding folder is first noted", {
    [name]: {
      request, setup: withRepo(file("src/a"), folder("hold/sub"), outside(), folder("../outside/sub"), old("../outside/sub")),
      patch: linkless ? and(NO_LINKS, swap) : swap, check: both(changed("hold/sub/out"), outsideHas(), untouched("outside/sub"), there("src/a")),
    },
  });
}

// The folder is moved away, then the step that puts something in its place fails: the operation answers "the destination changed", as after a whole swap.
for (const [where, patch] of [["after a file", swapAfterFile("out/sub/z", "out/sub", "plain")], ["at a file that fails", swapAndFail("out/sub/z", "out/sub", "plain")]] as const) {
  test(`a swap ${where} that stops half way fails the case with the hook's error, on both sides`, async (t) => {
    if (!(await needPython(t))) return;
    await assert.rejects(sameOp(t, { request: copy("src", "out"), setup: withRepo(file("src/sub/z")), patch }), {
      message: /^Python patch hook failed: FileNotFoundError: .*\nTypeScript patch hook failed: Error: ENOENT: .*$/,
    });
  });
}

const RAW = Buffer.from([0x63, 0xe9]); // "c" and a byte that is not UTF-8
const rawFile = (rel: string) => (cwd: string): void => {
  fs.mkdirSync(path.join(cwd, rel), { recursive: true });
  fs.writeFileSync(Buffer.concat([Buffer.from(`${path.join(cwd, rel)}/`), RAW]), "raw");
  fs.writeFileSync(path.join(cwd, rel, "c�"), "alias");
};
cases("names that are not UTF-8", {
  "a file is copied": { request: copy("d/c\udce9", "d/x\udce9"), setup: withRepo(rawFile("d")), needs: "raw names", check: did("copy_file", { bytes: 3 }) },
  "a folder with one is copied": { request: copy("d", "e"), setup: withRepo(rawFile("d")), needs: "raw names", check: did("copy_dir", { files: 2 }) },
  "an untracked file goes to such a name": { request: move("a.txt", "x\udce9"), setup: withRepo(file("a.txt")), needs: "raw names", check: did("rename_file") },
  "an error names it": { request: copy("d", "e"), setup: withRepo(rawFile("d")), needs: "raw names", patch: atOpen("c\udce9", "os.unlink(p)", (p) => fs.unlinkSync(Buffer.concat([Buffer.from(`${path.dirname(p)}/`), RAW]))), check: both(error("copy_failed", /udce9/), gone("e")) },
});

const uncaught: Check = (run) => {
  assert.equal(run.exit, 1);
  assert.match(run.stderr, /^UnicodeEncodeError/);
};
cases("a target no file can have", {
  "a file is moved": { request: move("a.txt", "x\ud800"), setup: withRepo(file("a.txt")), needs: "posix", check: both(uncaught, there("a.txt")) },
  "a file is copied": { request: copy("a.txt", "x\ud800"), setup: withRepo(file("a.txt")), needs: "posix", check: uncaught },
  "a folder is copied": { request: copy("d", "x\ud800"), setup: withRepo(file("d/a")), needs: "posix", check: uncaught },
  "a folder is moved": { request: move("d", "x\ud800"), setup: withRepo(file("d/a")), needs: "posix", check: uncaught },
});

// `abspath` of a path that ends in a device name is the device (`\\\\.\\nul`), which lies in no workspace; Node would open a file of that name instead.
const deviceRefusal = (what: "src" | "dst"): Check => both(refused("outside_workspace", new RegExp(`${what} resolves outside`)), gitCalls("rev-parse"));
for (const [op, request] of [["move", move], ["copy", copy]] as const) {
  cases(`${op}, a device name of Windows`, {
    ...Object.fromEntries(["nul", "NUL", "nul.", "Nul . "].flatMap((name): [string, Named][] => [
      [`onto ${JSON.stringify(name)}`, { request: request("a.txt", name), setup: withRepo(file("a.txt")), needs: "windows", check: both(deviceRefusal("dst"), there("a.txt"), gone("nul")) }],
      [`from ${JSON.stringify(name)}`, { request: request(name, "b.txt"), needs: "windows", check: both(deviceRefusal("src"), gone("b.txt")) }],
    ])),
    "a folder onto it": { request: request("d", "nul"), setup: withRepo(file("d/a")), needs: "windows", check: both(deviceRefusal("dst"), there("d/a")) },
    "as the folder of the target": { request: request("tracked.txt", "nul/b.txt"), needs: "windows", check: both(refused("dst_parent_missing"), gitCalls("rev-parse")) },
    "as the folder of the source": { request: request("nul/a.txt", "b.txt"), needs: "windows", check: both(refused("src_missing"), gitCalls("rev-parse")) },
  });
}

test("the patches of the cases reach Python", async (t) => {
  if (!(await needPython(t))) return;
  await assert.rejects(sameOp(t, { request: move("a.txt", "b.txt"), setup: withRepo(file("a.txt")), patch: { ...appears("link", "link", "b.txt"), port: () => ({}) } }));
});
