// What Node and Python 3.13 do for the same file situation on the running OS (step 09, before the safe-ops port relies on it).
// Each row prints one line `SAFEOPS-PROBE {json}`; cut them out of a log with: grep -o 'SAFEOPS-PROBE {.*}' | cut -c15-
// (node's TAP reporter doubles a backslash, so rows hold none on purpose: relative names and error codes, never a path).
// The test asserts only that a row ran. A row that could not run prints `notProven` with the reason and is skipped, never passed.
// The recorded outputs are fixtures/safeops-os-probe.<os>.jsonl.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { needPython } from "./_parity.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPTS = path.resolve(import.meta.dirname, "../../../scripts");
const WIN = process.platform === "win32";
type Json = Record<string, unknown>;

/** The row cannot run here: no rights, or not on this OS. */
class NotProven extends Error {}

const PRELUDE = `
import errno, json, os, stat, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
def out(v):
    print(json.dumps(v))
def attempt(f):
    try:
        f()
    except OSError as e:
        return {"code": errno.errorcode.get(e.errno, str(e.errno)), "winerror": getattr(e, "winerror", None), "text": e.strerror}
    return {"code": None}
`;

let python = "";
/** Runs inline Python in `cwd` and returns the JSON it prints; an uncaught Python error fails the row. */
function py(cwd: string, code: string, ...args: string[]): Json {
  const r = spawnSync(python, ["-X", "utf8", "-E", "-s", "-c", PRELUDE + code, SCRIPTS, ...args], { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`python exit ${r.status}: ${r.error?.message ?? r.stderr}`);
  return JSON.parse(r.stdout) as Json;
}

// The name, not the message, when there is no code: a message can hold a path.
const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? (e as Error).name;
function attempt(f: () => void): { code: string | null } {
  try {
    f();
    return { code: null };
  } catch (e) {
    return { code: codeOf(e) };
  }
}

type Kinds = Pick<fs.Stats, "isFile" | "isDirectory" | "isSymbolicLink" | "isFIFO" | "isSocket">;
const kindOf = (s: Kinds): string =>
  s.isSymbolicLink() ? "link" : s.isDirectory() ? "folder" : s.isFile() ? "file" : s.isFIFO() ? "fifo" : s.isSocket() ? "socket" : "other";
const PY_KIND = `
def kind(mode):
    for name, f in (("link", stat.S_ISLNK), ("folder", stat.S_ISDIR), ("file", stat.S_ISREG), ("fifo", stat.S_ISFIFO), ("socket", stat.S_ISSOCK)):
        if f(mode):
            return name
    return "other"
`;

/** Every entry below `dir` with its kind; a link is a leaf, a file shows its content. Seen by Node for both sides. */
function tree(dir: string, prefix = ""): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    try {
      const kind = kindOf(fs.lstatSync(p));
      found[prefix + name] = kind === "file" ? `file with ${fs.readFileSync(p, "utf8")}` : kind;
      if (kind === "folder") Object.assign(found, tree(p, `${prefix}${name}/`));
    } catch (e) {
      found[prefix + name] = `unreadable ${codeOf(e)}`;
    }
  }
  return found;
}

// A mark of our own: a tag without Microsoft's bit needs a GUID and no rights, and no driver on the system handles it.
const MARK = `
import ctypes, struct, uuid
from ctypes import wintypes as w
k = ctypes.WinDLL("kernel32", use_last_error=True)
k.CreateFileW.restype = w.HANDLE
k.CreateFileW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
k.DeviceIoControl.argtypes = [w.HANDLE, w.DWORD, w.LPVOID, w.DWORD, w.LPVOID, w.DWORD, ctypes.POINTER(w.DWORD), w.LPVOID]
k.CloseHandle.argtypes = [w.HANDLE]
data = b"pf-probe"
buf = struct.pack("<LHH", 0x00000ABC, len(data), 0) + uuid.UUID("6f1c3f0e-5a0b-4d57-9a55-0c8f5b7d2e11").bytes_le + data
# GENERIC_WRITE, every share mode, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
h = k.CreateFileW(sys.argv[2], 0x40000000, 7, None, 3, 0x02200000, None)
if h == w.HANDLE(-1).value:
    out({"failed": "CreateFileW %d" % ctypes.get_last_error()})
else:
    ok = k.DeviceIoControl(h, 0x000900A4, buf, len(buf), None, 0, ctypes.byref(w.DWORD()), None)  # FSCTL_SET_REPARSE_POINT
    err = ctypes.get_last_error()
    k.CloseHandle(h)
    out({"failed": None if ok else "FSCTL_SET_REPARSE_POINT %d" % err})
`;

type Kind = "file" | "read-only-file" | "folder" | "empty-folder" | "file-link" | "folder-link" | "dangling-link" | "junction" | "marked-file" | "marked-folder" | "fifo" | "socket";

/** Creates `name` in `dir`; a system that does not know the kind or refuses it makes the row not proven. */
function make(dir: string, name: string, kind: Kind): void {
  const p = path.join(dir, name);
  if (!WIN && (kind === "junction" || kind.startsWith("marked"))) throw new NotProven("exists only on Windows");
  if (WIN && (kind === "fifo" || kind === "socket")) throw new NotProven("exists only on POSIX");
  try {
    switch (kind) {
      case "file": case "read-only-file": case "marked-file":
        fs.writeFileSync(p, name);
        if (kind === "read-only-file") fs.chmodSync(p, 0o444);
        break;
      case "folder": case "empty-folder": case "marked-folder":
        fs.mkdirSync(p);
        if (kind === "folder") fs.writeFileSync(path.join(p, "inside"), "inside");
        break;
      case "file-link":
        fs.writeFileSync(path.join(dir, "target-file"), "target");
        fs.symlinkSync("target-file", p, "file");
        break;
      case "folder-link": case "junction":
        fs.mkdirSync(path.join(dir, "target-folder"));
        fs.writeFileSync(path.join(dir, "target-folder", "inside"), "inside");
        if (kind === "junction") fs.symlinkSync(path.join(dir, "target-folder"), p, "junction");
        else fs.symlinkSync("target-folder", p, "dir");
        break;
      case "dangling-link":
        fs.symlinkSync("missing", p, "file");
        break;
      case "fifo": case "socket": {
        const made = py(dir, `
import socket
out(attempt(lambda: os.mkfifo(sys.argv[2]) if sys.argv[3] == "fifo" else socket.socket(socket.AF_UNIX).bind(sys.argv[2])))`, name, kind);
        if (made.code !== null) throw new NotProven(`could not create a ${kind}: ${JSON.stringify(made.code)}`);
        break;
      }
    }
  } catch (e) {
    if (e instanceof NotProven || (e as NodeJS.ErrnoException).code === undefined) throw e;
    throw new NotProven(`could not create a ${kind}: ${codeOf(e)}`);
  }
  if (kind.startsWith("marked")) {
    const { failed } = py(dir, MARK, name);
    if (failed !== null) throw new NotProven(`could not set the reparse mark: ${failed as string}`);
  }
}

/** Python removes a link or a marked entry first: Node may be unable to look at a marked one. */
function clean(dir: string): void {
  if (WIN) py(dir, `
for name in ("entry", "src", "dst"):
    if os.path.lexists(name) and os.lstat(name).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        attempt(lambda: os.unlink(name) if attempt(lambda: os.rmdir(name))["code"] else None)
out({})`);
  try {
    rmTestTmp(dir);
  } catch (e) {
    // A left folder on a Windows runner must not hide the row.
    if (!WIN) throw e;
    console.error(`temp folder left: ${codeOf(e)}`);
  }
}

/** A fresh folder for `f`. */
function inTemp<T>(f: (dir: string) => T): T {
  const dir = mkTestTmp("pf-osprobe-");
  try {
    return f(dir);
  } finally {
    clean(dir);
  }
}

interface Row { node: Json; python: Json; same: boolean }

/** Prints the row and settles its test. */
function row(name: string, run: () => Row): void {
  test(`os probe: ${name}`, async (t) => {
    const info = await needPython(t);
    if (!info) return;
    python = info.executable;
    const bun = process.versions.bun;
    const on = { os: process.platform, ...(bun ? { bun } : { node: process.versions.node }), python: info.version };
    const print = (v: Json): void => console.log(`SAFEOPS-PROBE ${JSON.stringify({ row: name, on, ...v }, (_k, x: unknown) => (typeof x === "bigint" ? `${x}n` : x))}`);
    let result: Row;
    try {
      result = run();
    } catch (e) {
      if (!(e instanceof NotProven)) throw e;
      print({ notProven: e.message });
      t.skip(`not proven: ${e.message}`);
      return;
    }
    print({ ...result });
    assert.ok(result.node && result.python);
  });
}

/** The same operation by Node and by Python, each in its own fresh folder: the error and what is there afterwards. */
function operation(name: string, setup: (dir: string) => void, node: (at: (n: string) => string) => void, code: string): void {
  row(name, () => {
    const mine = inTemp((dir) => {
      setup(dir);
      return { ...attempt(() => node((n) => path.join(dir, n))), after: tree(dir) };
    });
    const theirs = inTemp((dir) => {
      setup(dir);
      return { ...py(dir, `out(attempt(lambda: ${code}))`), after: tree(dir) } as { code?: unknown; after: Json };
    });
    return { node: mine, python: theirs, same: mine.code === theirs.code && isDeepStrictEqual(mine.after, theirs.after) };
  });
}

for (const onto of ["file", "dangling-link"] as const) {
  operation(`hard link onto ${onto}`, (d) => { make(d, "src", "file"); make(d, "dst", onto); },
    (at) => fs.linkSync(at("src"), at("dst")), `os.link("src", "dst")`);
  operation(`exclusive create onto ${onto}`, (d) => make(d, "dst", onto),
    (at) => fs.closeSync(fs.openSync(at("dst"), "wx")), `open("dst", "xb").close()`);
}

for (const src of ["file", "folder", "file-link", "folder-link", "junction"] as const) {
  for (const onto of ["file", "empty-folder"] as const) {
    operation(`rename ${src} onto ${onto}`, (d) => { make(d, "src", src); make(d, "dst", onto); },
      (at) => fs.renameSync(at("src"), at("dst")), `os.rename("src", "dst")`);
  }
}

operation("unlink read-only-file", (d) => make(d, "entry", "read-only-file"), (at) => fs.unlinkSync(at("entry")), `os.unlink("entry")`);
for (const kind of ["file-link", "folder-link", "junction", "marked-file", "marked-folder"] as const) {
  operation(`unlink ${kind}`, (d) => make(d, "entry", kind), (at) => fs.unlinkSync(at("entry")), `os.unlink("entry")`);
  operation(`rmdir ${kind}`, (d) => make(d, "entry", kind), (at) => fs.rmdirSync(at("entry")), `os.rmdir("entry")`);
}

/** What each side can know about `dir`/entry without opening it. `fields` adds every number of Node's lstat. */
function look(dir: string, fields: boolean): Row {
  const p = path.join(dir, "entry");
  const node: Json = { dirent: kindOf(fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.name === "entry")!), readlink: attempt(() => void fs.readlinkSync(p)).code ?? "ok" };
  try {
    const st = fs.lstatSync(p, { bigint: true });
    node.kind = kindOf(st);
    node.devOfParent = st.dev === fs.lstatSync(dir, { bigint: true }).dev;
    if (fields) Object.assign(node, { lstat: Object.fromEntries(Object.entries(fs.lstatSync(p))), lstatBigint: Object.fromEntries(Object.entries(st)) });
  } catch (e) {
    node.kind = `unreadable ${codeOf(e)}`;
  }
  const theirs = py(dir, `${PY_KIND}
import safe_ops
st = os.lstat("entry")
out({"kind": kind(st.st_mode), "devOfParent": st.st_dev == os.lstat(".").st_dev, "isLink": safe_ops.is_link("entry"), "ismount": os.path.ismount("entry"),
     "attributes": getattr(st, "st_file_attributes", None), "reparseTag": getattr(st, "st_reparse_tag", None)})`);
  return { node, python: theirs, same: node.kind === theirs.kind && node.devOfParent === theirs.devOfParent };
}

for (const kind of ["file", "folder", "file-link", "folder-link", "junction", "marked-file", "marked-folder", "fifo", "socket"] as const) {
  row(`lstat ${kind}`, () => inTemp((dir) => {
    make(dir, "entry", kind);
    return look(dir, kind.startsWith("marked"));
  }));
}

row("directory order", () => inTemp((dir) => {
  for (const n of ["b", "a", "C", "d", "10", "9", "_x", "é", "Z", "y.txt", ".dot", "~t"]) fs.writeFileSync(path.join(dir, n), "");
  const opened: string[] = [];
  const handle = fs.opendirSync(dir);
  for (let e = handle.readSync(); e; e = handle.readSync()) opened.push(e.name);
  handle.closeSync();
  const node = { readdir: fs.readdirSync(dir), opendir: opened };
  const theirs = py(dir, `out({"listdir": os.listdir("."), "scandir": [e.name for e in os.scandir(".")]})`);
  return { node, python: theirs, same: isDeepStrictEqual(node.readdir, theirs.listdir) };
}));

const mountvol = (...args: string[]): string => spawnSync("mountvol", args, { encoding: "utf8", windowsHide: true }).stdout?.trim() ?? "";

/** Asked of Python's lstat, not of an exit code: any reparse tag means that the mount is there. */
const mounted = (dir: string): boolean => py(dir, `out({"tag": os.lstat("entry").st_reparse_tag if os.path.lexists("entry") else 0})`).tag !== 0;

/** Removes the mount point, then the two empty folders. A mount that stays makes the test fail with its name; its folder stays in place. */
function unmount(dir: string): void {
  const p = path.join(dir, "entry");
  if (mounted(dir)) mountvol(p, "/D");
  if (mounted(dir)) throw new Error(`could not remove the mount point ${p}; the folder stays, remove it with: mountvol ${p} /D`);
  if (fs.existsSync(p)) fs.rmdirSync(p);
  fs.rmdirSync(dir);
}

/**
 * Mounts a volume at `<own temp folder>/entry` for `f`. Nothing here lists or deletes below the mount point, and the clean-up has no
 * recursive delete: the folder lies outside the run's temp root, which its owner removes recursively at the end.
 */
function withMount<T>(volume: string, f: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-osprobe-mount-"));
  fs.mkdirSync(path.join(dir, "entry"));
  try {
    mountvol(path.join(dir, "entry"), volume);
    if (!mounted(dir)) throw new NotProven("mountvol could not mount the volume (no rights?)");
    return f(dir);
  } finally {
    unmount(dir);
  }
}

for (const which of ["same volume", "other volume"] as const) {
  /** The volume of the temp folder, or the first other drive that has one. */
  const volume = (): string => {
    if (!WIN) throw new NotProven("exists only on Windows");
    const own = path.parse(fs.realpathSync.native(os.tmpdir())).root.toUpperCase();
    const drives = which === "same volume" ? [own] : "CDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((c) => `${c}:\\`).filter((d) => d !== own && fs.existsSync(d));
    const found = drives.map((d) => mountvol(d, "/L")).find((v) => v.startsWith("\\\\?\\Volume{"));
    if (!found) throw new NotProven(`no ${which} to mount`);
    return found;
  };
  row(`lstat mounted ${which}`, () => withMount(volume(), (dir) => look(dir, true)));
  /**
   * A delete of the mount point. On the same volume a file of our own, beside the mount point, is on the mounted volume too: it is read through the mount
   * first, so its survival proves that the delete takes the mount point and not what the volume holds. The other volume is never read, written or listed.
   */
  const deletes = (name: string, node: (p: string) => void, code: string): void => row(`${name} mounted ${which}`, () => {
    const id = volume();
    const side = (act: (dir: string) => Json): Json => withMount(id, (dir) => {
      const file = path.join(dir, "kept");
      try {
        const proof: Json = {};
        if (which === "same volume") {
          fs.writeFileSync(file, "kept");
          const real = fs.realpathSync.native(dir);
          proof.seenThroughMount = fs.readFileSync(path.join(dir, "entry", path.relative(path.parse(real).root, real), "kept"), "utf8") === "kept";
        }
        // Only the entry itself is looked at afterwards.
        const result: Json = { ...act(dir), after: attempt(() => void fs.lstatSync(path.join(dir, "entry"))).code ?? "still there", ...proof };
        if (which === "same volume") {
          result.fileStays = fs.existsSync(file) && fs.readFileSync(file, "utf8") === "kept";
          assert.deepEqual([result.seenThroughMount, result.fileStays], [true, true], "the file on the mounted volume must be there before and after");
        }
        return result;
      } finally {
        fs.rmSync(file, { force: true });
      }
    });
    const mine = side((dir) => attempt(() => node(path.join(dir, "entry"))));
    const theirs = side((dir) => py(dir, `out(attempt(lambda: ${code}))`));
    return { node: mine, python: theirs, same: mine.code === theirs.code && mine.after === theirs.after };
  });
  deletes("rmdir", fs.rmdirSync, `os.rmdir("entry")`);
  deletes("unlink", fs.unlinkSync, `os.unlink("entry")`);
}
