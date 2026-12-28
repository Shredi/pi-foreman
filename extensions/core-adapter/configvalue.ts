// Python value helpers of the foreman_config.py port (step 08 of the ts move): `.get` / `.items` / `list()` / `str.join` / `sorted` on the JSON values of a config
// (value model of pyjson.ts: dict = Map, int = bigint, float = number), each with the exception Python raises for a value of the wrong type (`PyUncaught`: the
// program ends with exit 1 and the exception line). Plus `pathlib`-style path text (posix flavour) and the file probes of the port (a path outside the file
// root counts as missing; a path with a NUL character as Python treats it). Pure functions over `io.fs`. Temporary migration code.
//
// Exports (step 10 imports them with the core module): typeName, isDict, isList, isInt, isNum, orDict, get, orGet, items, pyList, pyJoin, clone, uncaughtOS,
// P (pathlib join), pname, pparent, pparents, isFileP, isDirP, realpathP, cmpCodePoints.
import { PyUncaught, PyOSError, PyUnicodeDecodeError, pyRepr } from "./pytext.ts";
import { ValueError, type PyDict, type PyValue } from "./pyjson.ts";
import { isDir, isFile, lexists, realpath, type CompatRoot } from "./fsroot-compat.ts";
import { ntOpenName, ntpath, ntRealpathUnresolved } from "./pynorm.ts";
import { rawPath as path } from "./rawpath.ts";

export type V = PyValue;
export type D = PyDict;

export const isDict = (v: V | undefined): v is D => v instanceof Map;
export const isList = (v: V | undefined): v is V[] => Array.isArray(v);
export const isInt = (v: V | undefined): v is bigint => typeof v === "bigint";
/** int or float, not a bool (the `isinstance(v, (int, float)) and not isinstance(v, bool)` of the Python). */
export const isNum = (v: V | undefined): v is bigint | number => typeof v === "bigint" || typeof v === "number";

/** `type(v).__name__`. */
export function typeName(v: V | undefined): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "bigint") return "int";
  if (typeof v === "number") return "float";
  if (typeof v === "string") return "str";
  return Array.isArray(v) ? "list" : "dict";
}

/** `x or {}`: a falsy value is the empty dict, anything else stays (a non-dict stays a non-dict, and the next `.get` raises). */
export function orDict(v: V | undefined): V {
  if (v === null || v === undefined || v === false || v === 0n || v === 0 || v === "") return new Map();
  if (Array.isArray(v) && v.length === 0) return new Map();
  if (v instanceof Map && v.size === 0) return v;
  return v;
}

const attr = (v: V | undefined, name: string): PyUncaught => new PyUncaught("AttributeError", `'${typeName(v)}' object has no attribute '${name}'`);

/** `x.get(key, default)`: AttributeError for a non-dict, TypeError for an unhashable key (a list or dict); `default` is null (None) when not given. */
export function get(x: V | undefined, key: V, dflt: V = null): V {
  if (!(x instanceof Map)) throw attr(x, "get");
  if (Array.isArray(key) || key instanceof Map) throw new PyUncaught("TypeError", `unhashable type: '${typeName(key)}'`);
  if (typeof key !== "string") return dflt;
  const v = x.get(key);
  return v === undefined ? dflt : v;
}

/** Read an optional member in a shape that has not been validated yet. */
export const mapGet = (x: V, key: string): V => (isDict(x) ? x.get(key) ?? null : null);

/** `(x or {}).get(key, default)`. */
export const orGet = (x: V | undefined, key: V, dflt: V = null): V => get(orDict(x), key, dflt);

/** `x.items()` of a dict (AttributeError otherwise): a snapshot of the pairs. */
export function items(x: V | undefined): [string, V][] {
  if (!(x instanceof Map)) throw attr(x, "items");
  return [...x];
}

/** `list(v)`: a list copies, a str gives its characters, a dict its keys; anything else is not iterable (TypeError). */
export function pyList(v: V | undefined): V[] {
  if (Array.isArray(v)) return [...v];
  if (typeof v === "string") return Array.from(v);
  if (v instanceof Map) return [...v.keys()];
  throw new PyUncaught("TypeError", `'${typeName(v)}' object is not iterable`);
}

/** `sep.join(list)`: every item must be a str. */
export function pyJoin(sep: string, list: readonly V[]): string {
  for (let i = 0; i < list.length; i++) {
    if (typeof list[i] !== "string") throw new PyUncaught("TypeError", `sequence item ${i}: expected str instance, ${typeName(list[i])} found`);
  }
  return (list as string[]).join(sep);
}

/** `copy.deepcopy(v)`. */
export function clone(v: V): V {
  if (Array.isArray(v)) return v.map(clone);
  if (v instanceof Map) {
    const out: D = new Map();
    for (const [k, e] of v) out.set(k, clone(e));
    return out;
  }
  return v;
}

/** Order of `str` by code point (what Python's `<` does; JavaScript's default sort compares UTF-16 units). */
export function cmpCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

/** Python's `ValueError` family as the port throws it (`ValueError`, `JSONDecodeError`, `UnicodeDecodeError`, a `PyUncaught` of those names). */
export function isValueError(e: unknown): boolean {
  if (e instanceof ValueError || e instanceof PyUnicodeDecodeError) return true;
  return e instanceof PyUncaught && (e.type === "ValueError" || e.type === "UnicodeDecodeError" || e.type === "JSONDecodeError");
}

const OS_CLASS: Record<string, string> = {
  "[Errno 2]": "FileNotFoundError",
  "[Errno 13]": "PermissionError",
  "[Errno 1]": "PermissionError",
  "[Errno 21]": "IsADirectoryError",
  "[Errno 20]": "NotADirectoryError",
  "[Errno 17]": "FileExistsError",
};

/** An OSError no handler of the program catches: the program ends with its class name and text (`FileNotFoundError: [Errno 2] ...`). */
export function uncaughtOS(e: PyOSError): PyUncaught {
  const m = /^(\[Errno \d+\])/.exec(e.message);
  return new PyUncaught((m && OS_CLASS[m[1]!]) || "OSError", e.message);
}

// ---------------------------------------------------------------------------------------------------------------------------------- pathlib (posix)

/** `str(Path(a, b, ...))` for the posix flavour: the parts joined (an absolute part restarts), empty and `.` parts dropped, `..` kept, `//` kept, `/` + `/` once. */
export function P(...segs: string[]): string {
  let joined = "";
  for (const s of segs) {
    if (s.startsWith("/")) joined = s;
    else if (joined === "" || joined.endsWith("/")) joined += s;
    else joined += `/${s}`;
  }
  const root = joined.startsWith("//") && !joined.startsWith("///") ? "//" : joined.startsWith("/") ? "/" : "";
  const parts = joined.split("/").filter((x) => x !== "" && x !== ".");
  const body = parts.join("/");
  return body === "" ? (root === "" ? "." : root) : root + body;
}

const rootOf = (p: string): string => (p.startsWith("//") && !p.startsWith("///") ? "//" : p.startsWith("/") ? "/" : "");
const partsOf = (p: string): string[] => p.split("/").filter((x) => x !== "" && x !== ".");

/** `Path(p).name`. */
export const pname = (p: string): string => {
  const parts = partsOf(P(p));
  return parts.length === 0 ? "" : parts[parts.length - 1]!;
};

/** `str(Path(p).parent)`. */
export function pparent(p: string): string {
  const n = P(p);
  const parts = partsOf(n);
  if (parts.length === 0) return n;
  return parts.length === 1 ? (rootOf(n) === "" ? "." : rootOf(n)) : rootOf(n) + parts.slice(0, -1).join("/");
}

/** `[str(x) for x in Path(p).parents]`. */
export function pparents(p: string): string[] {
  const out: string[] = [];
  let cur = P(p);
  for (;;) {
    const up = pparent(cur);
    if (up === cur) return out;
    out.push(up);
    cur = up;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------- pathlib (platform flavour)

/** `str(PureWindowsPath(a, b, ...))`: parts joined (an absolute or drive part restarts), `/` read as `\`, empty and `.` parts dropped, `..` kept. */
function ntP(...segs: string[]): string {
  const [drive, root, tail] = ntpath.splitroot(segs.length === 0 ? "" : ntpath.join(segs[0]!, ...segs.slice(1)));
  const anchor = drive.replace(/\//g, "\\") + (root === "" ? "" : "\\");
  const body = tail.split(/[\\/]+/).filter((x) => x !== "" && x !== ".").join("\\");
  return body === "" ? (anchor === "" ? "." : anchor) : anchor + body;
}

/** `[str(x) for x in PureWindowsPath(p).parents]`. */
function ntParents(p: string): string[] {
  const n = ntP(p);
  const [drive, root, tail] = ntpath.splitroot(n);
  const anchor = drive + root;
  const parts = tail.split("\\").filter((x) => x !== "");
  const out: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) out.push(i === 0 ? (anchor === "" ? "." : anchor) : anchor + parts.slice(0, i).join("\\"));
  return out;
}

/** `Path(p).name` of the Windows flavour: the last part below the anchor ("" for none). */
function ntName(p: string): string {
  const tail = ntpath.splitroot(ntP(p))[2].split("\\").filter((x) => x !== "" && x !== ".");
  return tail.length === 0 ? "" : tail[tail.length - 1]!;
}

/** The pathlib of a `sys.platform`: `join` = `str(Path(...))`, `name`, `parent`, `parents`, `same` = `Path.__eq__` (case-insensitive on Windows), `parts` below a root. */
export function pathlibFor(platform: string): {
  join: (...segs: string[]) => string;
  name: (p: string) => string;
  parent: (p: string) => string;
  parents: (p: string) => string[];
  same: (a: string, b: string) => boolean;
  partsBelow: (target: string, root: string) => string[];
} {
  const nt = platform === "win32";
  const join = nt ? ntP : P;
  const fold = (s: string): string => (nt ? s.toLowerCase() : s);
  const split = (s: string): string[] => (nt ? ntpath.splitroot(s)[2].split(/[\\/]+/) : s.split("/")).filter((x) => x !== "");
  return {
    join,
    name: nt ? ntName : pname,
    parent: nt ? (p) => ntParents(p)[0] ?? ntP(p) : pparent,
    parents: nt ? ntParents : pparents,
    same: (a, b) => fold(join(a)) === fold(join(b)),
    partsBelow: (target, root) => split(target).slice(split(root).length),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------- file probes

/**
 * The name `realpath` asks a Windows file root for: the open name (`openName`) when a component it changed exists under its stripped name, else the path as written (no
 * file system answers for the stripped one either, and Python keeps the text of a path that does not exist, probe5: `C:\a\.git.` stays).
 */
const realOpenName = (fs: CompatRoot, p: string): string => {
  const n = openName(fs, p);
  if (n === p) return p;
  const q = p.replace(/\//g, "\\");
  const f = ntpath.splitroot(q);
  const pre = f[0] + f[1];
  const raw = q.slice(pre.length).split("\\");
  const cut = n.slice(pre.length).split("\\");
  let acc = pre;
  for (let i = 0; i < cut.length; i++) {
    acc += (i > 0 ? "\\" : "") + cut[i];
    if (raw[i] !== cut[i] && lexists(fs, acc)) return n;
  }
  return p;
};

/** The name a Windows file root is asked for: Win32 trims trailing periods and spaces before it opens a name (`ntOpenName`), so the root, the links and the guards see the trimmed one. */
export const openName = (fs: CompatRoot, p: string): string => {
  if (!/^[A-Za-z]:|\\/.test(fs.root) || !ntpath.isabs(p)) return p;
  const n = ntOpenName(p);
  if (n === null) throw new Error(`file access outside the sandbox: ${p}`); // a component of nothing but periods and spaces: refused like a path the root cannot place
  return n;
};

const sandbox = (e: unknown): boolean => e instanceof Error && e.message.startsWith("file access outside the sandbox: ");
/** Step 05's FileRoot also refuses a path with a lone surrogate Node cannot be given (`LoneSurrogatePathError`, matched by name: a value import would pull the kit's `node:fs` into the port): nothing is known about it, so it is refused like a sandbox escape. */
const refused = (e: unknown): boolean => sandbox(e) || (e instanceof Error && e.name === "LoneSurrogatePathError");

/** `Path.is_file()`: false on a NUL character (ValueError caught by pathlib) and for a path outside the file root (nothing exists there). */
export function isFileP(fs: CompatRoot, p: string): boolean {
  if (p.includes("\0")) return false;
  try {
    return isFile(fs, openName(fs, p));
  } catch (e) {
    if (refused(e)) return false;
    throw e;
  }
}

/** `Path.is_dir()`, same rules as `isFileP`. */
export function isDirP(fs: CompatRoot, p: string): boolean {
  if (p.includes("\0")) return false;
  try {
    return isDir(fs, openName(fs, p));
  } catch (e) {
    if (refused(e)) return false;
    throw e;
  }
}

/** `isFileP` that answers null instead of false for a path the file root refuses as outside it (a config layer there must not count as missing). */
export function isFileStrictP(fs: CompatRoot, p: string): boolean | null {
  if (p.includes("\0")) return false;
  try {
    return isFile(fs, openName(fs, p));
  } catch (e) {
    if (sandbox(e)) return null;
    if (refused(e)) return false;
    throw e;
  }
}

/** `isDirP` that answers null for a path outside the file root, like `isFileStrictP`. */
export function isDirStrictP(fs: CompatRoot, p: string): boolean | null {
  if (p.includes("\0")) return false;
  try {
    return isDir(fs, openName(fs, p));
  } catch (e) {
    if (sandbox(e)) return null;
    if (refused(e)) return false;
    throw e;
  }
}

/**
 * The `os.path.realpath(p)` text of a Windows path the file root cannot place, else null. Node's `path.win32.resolve` is what the file root runs on a path: it keeps a path that is
 * already absolute and normal (and drops the separator that ends a path with a tail), but it moves an empty-server UNC path (`\\\x\y`: three or more leading separators) onto the cwd's
 * drive, reads `\\srv` and `\\` as a path on that drive, and drops the root separator of `\\?\C:\`. Nothing is there to ask for such a path (no file system answers for it, so
 * every `_getfinalpathname` of it fails), so it is never given to the file root and gets what CPython's `_getfinalpathname_nonstrict` makes of a path that does not exist
 * (`ntRealpathUnresolved`), which also keeps it outside any workspace.
 */
export function ntUnplaced(p: string, abspath: (p: string) => string): string | null {
  const n = ntpath.normpath(p);
  const q = ntpath.isabs(n) ? n : ntpath.normpath(ntpath.join(abspath("."), n)); // `.` and `..` are left in `n`, and Node's answer has none
  if (!ntpath.isabs(q)) return null; // a drive-relative `D:x` joined onto another drive's cwd: the file root answers for it
  const r = path.win32.resolve("C:\\", q);
  if (r === q || (q.endsWith("\\") && ntpath.splitroot(q)[2] !== "" && r === q.slice(0, -1))) return null;
  return ntRealpathUnresolved(q);
}

/**
 * `os.path.realpath(p)`: a NUL character is the ValueError of CPython's lstat on posix, and on Windows (ntpath.realpath, gh-106242) the path as it is, made
 * absolute and normalised; a path outside the file root is kept as written, made absolute and normalised. That is the lexical answer only: the root cannot see a link
 * there, so a caller that decides on the result (trace.dir, scratchDir, the workspace root) uses `realpathStrictP`, which refuses such a path.
 * `abspath` is the caller's lexical absolute form.
 */
export function realpathP(fs: CompatRoot, p: string, abspath: (p: string) => string, platform: string): string {
  if (p.includes("\0")) {
    if (platform === "win32") return abspath(p);
    throw new PyUncaught("ValueError", "lstat: embedded null character in path");
  }
  if (platform === "win32") {
    const unplaced = ntUnplaced(p, abspath);
    if (unplaced !== null) return unplaced;
  }
  try {
    return realpath(fs, platform === "win32" ? realOpenName(fs, ntpath.isabs(p) ? p : abspath(p)) : p);
  } catch (e) {
    if (sandbox(e)) return abspath(p);
    throw e;
  }
}

/**
 * True when the absolute path `abs` lies at or below the root of the file root (a path the root can answer for; outside it every member throws). The root is a
 * resolved name; the comparison is by spelling (case-folded on Windows). The production root is the drive root (`board.ts`), so every path on the drive is inside
 * whatever its spelling; a short 8.3 spelling can only miss a root that is a sub-directory, and then `FileRoot.resolve` refuses it too (it checks the same spelling).
 */
export function inFileRoot(fs: CompatRoot, abs: string): boolean {
  const win = /^[A-Za-z]:|\\/.test(fs.root);
  const m = win ? path.win32 : path.posix;
  const fold = (x: string): string => (win ? x.toLowerCase() : x);
  const under = (x: string): boolean => {
    const rel = m.relative(fold(m.resolve(fs.root)), fold(m.resolve(x)));
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + m.sep) && !m.isAbsolute(rel));
  };
  return under(abs);
}

/**
 * `realpathP` that tells a refusal from an answer: null when the root refuses the path, whether it lies inside the root (a link whose target is not valid UTF-8 or
 * leaves the root) or outside it (the root cannot see the links there, so no realpath is known; the lexical form could be a different place). The only paths kept as
 * written are those `ntUnplaced` models. Each caller takes the stricter outcome for null.
 */
export function realpathStrictP(fs: CompatRoot, p: string, abspath: (p: string) => string, platform: string): string | null {
  if (p.includes("\0")) {
    if (platform === "win32") return abspath(p);
    throw new PyUncaught("ValueError", "lstat: embedded null character in path");
  }
  if (platform === "win32") {
    const unplaced = ntUnplaced(p, abspath);
    if (unplaced !== null) return unplaced;
  }
  try {
    return realpath(fs, platform === "win32" ? realOpenName(fs, ntpath.isabs(p) ? p : abspath(p)) : p);
  } catch (e) {
    if (!refused(e)) throw e;
    return null;
  }
}

/** `os.path.lexists` that answers null (a refusal) instead of false for a path inside the file root that the root refuses. */
export function lexistsStrictP(fs: CompatRoot, p: string): boolean | null {
  if (p.includes("\0")) return false;
  try {
    return lexists(fs, openName(fs, p));
  } catch (e) {
    if (!refused(e)) throw e;
    return inFileRoot(fs, p) ? null : false;
  }
}

export { pyRepr };
