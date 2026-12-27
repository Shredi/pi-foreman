// Entries of every kind the running OS knows (links, junctions, foreign reparse marks, mounted volumes, FIFOs), made in throw-away folders, and one Python
// beside them. Used by the OS probe (safeops-os-probe.test.ts) and by the comparison of the FileRoot members with Python (fsroot-ops.test.ts).
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const SCRIPTS = path.resolve(import.meta.dirname, "../../../scripts");
export const WIN = process.platform === "win32";
export type Json = Record<string, unknown>;

/** The row cannot run here: no rights, or not on this OS. */
export class NotProven extends Error {}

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
/** The interpreter `py` runs: call it with the answer of `needPython` first. */
export const usePython = (executable: string): void => { python = executable; };
/** Runs inline Python in `cwd` and returns the JSON it prints; an uncaught Python error fails the row. */
export function py(cwd: string, code: string, ...args: string[]): Json {
  if (!python) throw new Error("no Python set: call usePython with the answer of needPython first");
  const r = spawnSync(python, ["-X", "utf8", "-E", "-s", "-c", PRELUDE + code, SCRIPTS, ...args], { cwd, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`python exit ${r.status}: ${r.error?.message ?? r.stderr}`);
  return JSON.parse(r.stdout) as Json;
}

// The name, not the message, when there is no code: a message can hold a path.
export const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? (e as Error).name;
export function attempt(f: () => void): { code: string | null } {
  try {
    f();
    return { code: null };
  } catch (e) {
    return { code: codeOf(e) };
  }
}

type Kinds = Pick<fs.Stats, "isFile" | "isDirectory" | "isSymbolicLink" | "isFIFO" | "isSocket">;
export const kindOf = (s: Kinds): string =>
  s.isSymbolicLink() ? "link" : s.isDirectory() ? "folder" : s.isFile() ? "file" : s.isFIFO() ? "fifo" : s.isSocket() ? "socket" : "other";
export const PY_KIND = `
def kind(mode):
    for name, f in (("link", stat.S_ISLNK), ("folder", stat.S_ISDIR), ("file", stat.S_ISREG), ("fifo", stat.S_ISFIFO), ("socket", stat.S_ISSOCK)):
        if f(mode):
            return name
    return "other"
`;

/** Every entry below `dir` with its kind; a link is a leaf, a file shows its content. Seen by Node for both sides. */
export function tree(dir: string, prefix = ""): Record<string, string> {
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

export type Kind = "file" | "read-only-file" | "folder" | "empty-folder" | "read-only-folder" | "read-only-file-link" | "read-only-folder-link" | "read-only-junction" | "file-link" | "folder-link" | "dangling-link" | "junction" | "marked-file" | "marked-folder" | "fifo" | "socket";

/** Creates `name` in `dir`; a system that does not know the kind or refuses it makes the row not proven. */
export function make(dir: string, name: string, kind: Kind): void {
  const p = path.join(dir, name);
  if (kind === "read-only-file-link" || kind === "read-only-folder-link" || kind === "read-only-junction") {
    if (!WIN) throw new NotProven("only Windows has the read-only mark on a link");
    make(dir, name, kind.slice("read-only-".length) as Kind);
    // The mark of the link itself, not of its target (os.lchmod exists on Windows since Python 3.13).
    const { marked } = py(dir, `
os.lchmod(sys.argv[2], 0o444)
out({"marked": bool(os.lstat(sys.argv[2]).st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)})`, name);
    if (!marked) throw new NotProven("the link did not take the read-only mark");
    return;
  }
  if (!WIN && (kind === "junction" || kind.startsWith("marked"))) throw new NotProven("exists only on Windows");
  if (WIN && (kind === "fifo" || kind === "socket")) throw new NotProven("exists only on POSIX");
  try {
    switch (kind) {
      case "file": case "read-only-file": case "marked-file":
        fs.writeFileSync(p, name);
        if (kind === "read-only-file") fs.chmodSync(p, 0o444);
        break;
      case "folder": case "empty-folder": case "read-only-folder": case "marked-folder":
        fs.mkdirSync(p);
        if (kind === "read-only-folder") fs.chmodSync(p, 0o555);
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

/**
 * Python takes off the read-only marks and removes a link or a marked entry first: Node may be unable to look at a marked one. Without an interpreter
 * (a test that never called `usePython`) there is none of these: `make` needs Python for them.
 */
function clean(dir: string): void {
  if (WIN && python) py(dir, `
for top, dirs, files in os.walk("."):
    for name in dirs + files:
        attempt(lambda: os.lchmod(os.path.join(top, name), 0o666))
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
export function inTemp<T>(f: (dir: string) => T): T {
  const dir = mkTestTmp("pf-osprobe-");
  try {
    return f(dir);
  } finally {
    clean(dir);
  }
}

/** `inTemp` for an asynchronous `f`. */
export async function inTempAsync<T>(f: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkTestTmp("pf-osprobe-");
  try {
    return await f(dir);
  } finally {
    clean(dir);
  }
}

const mountvol = (...args: string[]): string => spawnSync("mountvol", args, { encoding: "utf8", windowsHide: true }).stdout?.trim() ?? "";

/** Asked of Python's lstat, not of an exit code: any reparse tag means that the mount is there. */
const mounted = (dir: string): boolean => py(dir, `out({"tag": os.lstat("entry").st_reparse_tag if os.path.lexists("entry") else 0})`).tag !== 0;

/** Removes the mount point, then the empty folders. A mount that stays makes the test fail with its name; its folder stays in place. */
function unmount(dir: string, inner: string): void {
  let at = path.join(dir, inner);
  const p = path.join(at, "entry");
  if (fs.existsSync(at) && mounted(at)) mountvol(p, "/D");
  if (fs.existsSync(at) && mounted(at)) throw new Error(`could not remove the mount point ${p}; the folder stays, remove it with: mountvol ${p} /D`);
  if (fs.existsSync(p)) fs.rmdirSync(p);
  for (; at !== dir; at = path.dirname(at)) if (fs.existsSync(at)) fs.rmdirSync(at);
  if (fs.existsSync(dir)) fs.rmdirSync(dir);
}

function mount(volume: string, inner: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-osprobe-mount-"));
  const p = path.join(dir, inner, "entry");
  fs.mkdirSync(p, { recursive: true });
  mountvol(p, volume);
  if (mounted(path.dirname(p))) return dir;
  unmount(dir, inner);
  throw new NotProven("mountvol could not mount the volume (no rights?)");
}

/**
 * Mounts a volume at `<own temp folder>/<inner>/entry` for `f`. Nothing here lists or deletes below the mount point, and the clean-up has no
 * recursive delete: the folder lies outside the run's temp root, which its owner removes recursively at the end.
 */
export function withMount<T>(volume: string, f: (dir: string) => T, inner = ""): T {
  const dir = mount(volume, inner);
  try {
    return f(dir);
  } finally {
    unmount(dir, inner);
  }
}

/** `withMount` for an asynchronous `f`. */
export async function withMountAsync(volume: string, f: (dir: string) => Promise<void>, inner = ""): Promise<void> {
  const dir = mount(volume, inner);
  try {
    await f(dir);
  } finally {
    unmount(dir, inner);
  }
}

/** A small virtual disk of the test's own, with a drive letter that `hide` takes away: what a wrong delete could reach there belongs to the test. Only on CI: it needs administrator rights. */
export async function withOwnDisk(f: (disk: { volume: string; drive: string; hide: () => void }) => Promise<void>): Promise<void> {
  if (!WIN) throw new NotProven("exists only on Windows");
  if (!process.env.CI) throw new NotProven("makes a virtual disk: only on CI");
  const letter = "ZYXWVUTSRQPONMLKJIHG".split("").find((c) => !fs.existsSync(`${c}:\\`));
  if (!letter) throw new NotProven("no free drive letter");
  const dir = mkTestTmp("pf-osprobe-disk-");
  const file = path.join(dir, "disk.vhd");
  const run = (...lines: string[]): string | null => {
    const script = path.join(dir, "script.txt");
    fs.writeFileSync(script, lines.join("\r\n"));
    const r = spawnSync("diskpart", ["/s", script], { encoding: "utf8", windowsHide: true });
    return r.status === 0 ? null : `diskpart exit ${r.status}: ${r.error?.message ?? r.stdout}`;
  };
  const drive = `${letter}:\\`;
  try {
    // A script stops at its first error, so nothing here can reach a disk other than the new file.
    const failed = run(`create vdisk file="${file}" maximum=64 type=expandable`, `select vdisk file="${file}"`, "attach vdisk", "create partition primary", "format fs=ntfs quick", `assign letter=${letter}`);
    if (failed) throw new NotProven(failed);
    const volume = mountvol(drive, "/L");
    if (!volume.startsWith("\\\\?\\Volume{")) throw new NotProven("the new disk has no volume name");
    await f({ volume, drive, hide: () => {
      mountvol(drive, "/D");
      if (fs.existsSync(drive)) throw new NotProven("the drive letter could not be removed");
    } });
  } finally {
    if (fs.existsSync(file)) {
      const left = run(`select vdisk file="${file}"`, "detach vdisk");
      if (left) console.error(`virtual disk left at ${file}: ${left}`);
    }
    clean(dir);
  }
}

/** The volume of the temp folder, or the first other drive that has one. */
export function volumeOf(which: "same volume" | "other volume"): string {
  if (!WIN) throw new NotProven("exists only on Windows");
  const own = path.parse(fs.realpathSync.native(os.tmpdir())).root.toUpperCase();
  const drives = which === "same volume" ? [own] : "CDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((c) => `${c}:\\`).filter((d) => d !== own && fs.existsSync(d));
  const found = drives.map((d) => mountvol(d, "/L")).find((v) => v.startsWith("\\\\?\\Volume{"));
  if (!found) throw new NotProven(`no ${which} to mount`);
  return found;
}
