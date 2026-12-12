// Python path text semantics (step 08 of the ts move): `safe_ops.norm` (scripts/safe_ops.py:139-142, with CASE_INSENSITIVE at :60) and the `os.path` pieces
// a port needs for it and for `absolutize_role_files` (foreman_config.py): isabs, join, normpath, normcase, abspath. Pure functions; no I/O: the cwd and the
// platform are arguments. Step 09 imports this module. Target: CPython 3.13.
//
// Exports:
//   PathFlavour               "posix" | "nt"
//   PyPath                    { isabs, join, normpath, normcase, abspath(p, cwd), splitroot }
//   posixpath, ntpath         the two flavours (`os.path` of a POSIX host, of Windows)
//   pyPathFor(platform)       ntpath for "win32", posixpath otherwise (what `os.path` is on that sys.platform)
//   isCaseInsensitive(platform)  `CASE_INSENSITIVE`: platform is "win32" or "darwin"
//   norm(p, { cwd, platform })   `os.path.normcase(os.path.abspath(p))`, then `.lower()` when case insensitive
//
// On a Windows host (process.platform) `ntpath.abspath` models GetFullPathNameW (ntAbspath: drive-relative paths, the UNC / drive prefix, folded separators, trailing
// spaces and dots) and `ntpath.normcase` lowers with step 05's winLowercase (LCMapStringEx); on other hosts abspath is `join(cwd, p)` then normpath and normcase is
// `str.lower`. Not matched: DOS device names (`nul`). Strings are indexed by code point where Python does.

import { winLowercase } from "./pypath.ts";

export type PathFlavour = "posix" | "nt";

export interface PyPath {
  readonly flavour: PathFlavour;
  isabs(p: string): boolean;
  /** `join(a, *rest)`. */
  join(a: string, ...rest: string[]): string;
  normpath(p: string): string;
  normcase(p: string): string;
  /** `abspath(p)` with `cwd` as `os.getcwd()`. */
  abspath(p: string, cwd: string): string;
  /** `splitroot(p)`: [drive, root, tail]. */
  splitroot(p: string): [string, string, string];
}

/** The last code point of a non-empty string. */
const lastCp = (s: string): string => {
  const cs = Array.from(s);
  return cs[cs.length - 1]!;
};

// ---------------------------------------------------------------------------------------------------------------------------------- posixpath

function posixSplitroot(p: string): [string, string, string] {
  if (!p.startsWith("/")) return ["", "", p];
  if (p.startsWith("//") && !p.startsWith("///")) return ["", "//", p.slice(2)];
  return ["", "/", p.slice(1)];
}

function posixNormpath(p: string): string {
  if (p === "") return ".";
  let initial = 0;
  if (p.startsWith("/")) {
    initial = 1;
    if (p.startsWith("//") && !p.startsWith("///")) initial = 2;
  }
  const comps: string[] = [];
  for (const c of p.split("/")) {
    if (c === "" || c === ".") continue;
    if (c !== ".." || (initial === 0 && comps.length === 0) || (comps.length > 0 && comps[comps.length - 1] === "..")) comps.push(c);
    else if (comps.length > 0) comps.pop();
  }
  const out = "/".repeat(initial) + comps.join("/");
  return out === "" ? "." : out;
}

function posixJoin(a: string, ...rest: string[]): string {
  let path = a;
  for (const b of rest) {
    if (b.startsWith("/")) path = b;
    else if (path === "" || path.endsWith("/")) path += b;
    else path += `/${b}`;
  }
  return path;
}

export const posixpath: PyPath = {
  flavour: "posix",
  isabs: (p) => p.startsWith("/"),
  join: posixJoin,
  normpath: posixNormpath,
  normcase: (p) => p,
  abspath: (p, cwd) => posixNormpath(p.startsWith("/") ? p : posixJoin(cwd, p)),
  splitroot: posixSplitroot,
};

// ---------------------------------------------------------------------------------------------------------------------------------- ntpath

/** `ntpath.splitroot` (the pure-Python version; indexes are code points). */
function ntSplitroot(p: string): [string, string, string] {
  const cs = Array.from(p);
  const at = (i: number): string => cs[i] ?? "";
  const head = (n: number): string => cs.slice(0, n).join("");
  const norm = cs.map((c) => (c === "/" ? "\\" : c));
  const find = (from: number): number => {
    for (let i = from; i < norm.length; i++) if (norm[i] === "\\") return i;
    return -1;
  };
  if (norm[0] === "\\") {
    if (norm[1] === "\\") {
      const start = norm.slice(0, 8).join("").toUpperCase() === "\\\\?\\UNC\\" ? 8 : 2;
      const index = find(start);
      if (index === -1) return [p, "", ""];
      const index2 = find(index + 1);
      if (index2 === -1) return [p, "", ""];
      return [head(index2), at(index2), cs.slice(index2 + 1).join("")];
    }
    return ["", at(0), cs.slice(1).join("")];
  }
  if (norm[1] === ":") {
    if (norm[2] === "\\") return [head(2), at(2), cs.slice(3).join("")];
    return [head(2), "", cs.slice(2).join("")];
  }
  return ["", "", p];
}

function ntIsabs(s: string): boolean {
  const head = Array.from(s).slice(0, 3).join("").replace(/\//g, "\\");
  const cs = Array.from(head);
  return (cs[1] === ":" && cs[2] === "\\") || head.startsWith("\\\\");
}

function ntJoin(path: string, ...paths: string[]): string {
  let [rd, rr, rp] = ntSplitroot(path);
  for (const p of paths) {
    const [pd, pr, pp] = ntSplitroot(p);
    if (pr) {
      if (pd || !rd) rd = pd;
      rr = pr;
      rp = pp;
      continue;
    }
    if (pd && pd !== rd) {
      if (pd.toLowerCase() !== rd.toLowerCase()) {
        rd = pd;
        rr = pr;
        rp = pp;
        continue;
      }
      rd = pd;
    }
    if (rp && !"\\/".includes(lastCp(rp))) rp += "\\";
    rp += pp;
  }
  if (rp && !rr && rd && !":\\/".includes(lastCp(rd))) return `${rd}\\${rp}`;
  return rd + rr + rp;
}

function ntNormpath(path: string): string {
  const p = path.replace(/\//g, "\\");
  const [drive, root, tail] = ntSplitroot(p);
  const prefix = drive + root;
  const comps = tail.split("\\");
  let i = 0;
  while (i < comps.length) {
    if (comps[i] === "" || comps[i] === ".") comps.splice(i, 1);
    else if (comps[i] === "..") {
      if (i > 0 && comps[i - 1] !== "..") {
        comps.splice(i - 1, 2);
        i--;
      } else if (i === 0 && root) comps.splice(i, 1);
      else i++;
    } else i++;
  }
  if (!prefix && comps.length === 0) comps.push(".");
  return prefix + comps.join("\\");
}

/** What a Windows host adds to `ntpath.abspath`: CPython calls `GetFullPathNameW`, other hosts run the pure-Python `_abspath_fallback`. */
export interface NtHost {
  readonly win32: boolean;
  /** Environment holding the per-drive working directories `=Z:` (Windows sets one per drive a process has changed directory on). */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Split a full path text (separators `\\`) into the prefix GetFullPathNameW never touches and the rest; null for a `\\.\` / `\\?\` device path (it only trims the end of the last component, see `ntDeviceFullPath`). */
function fullPrefix(s: string): { prefix: string; body: string } | null {
  if (s.startsWith("\\\\")) {
    if (/^\\\\[.?](\\|$)/.test(s)) return null;
    // `\\server\share`: the prefix ends at the end of the share part, which may be empty (`\\c:\` then `\n`: the separator after it folds into the prefix's own)
    let i = s.indexOf("\\", 2);
    if (i !== -1) {
      i++;
      const j = s.indexOf("\\", i);
      i = j === -1 ? s.length : j;
    } else i = s.length;
    return { prefix: s.slice(0, i), body: s.slice(i) };
  }
  const cs = Array.from(s.slice(0, 4));
  if (cs[1] === ":") {
    const n = cs[0]!.length + 1;
    return { prefix: s.slice(0, n), body: s.slice(n) };
  }
  return { prefix: "", body: s };
}

/** GetFullPathNameW on an inner (not last) component: one trailing period goes unless the rest of the component ends in a period too (`a.` is `a`, `a .` is `a `, `a..` stays; `.` and `..` keep their meaning). */
function ntInnerTrim(c: string): string {
  return c.length > 1 && c.endsWith(".") && !c.endsWith("..") ? c.slice(0, -1) : c;
}

/** A `\\?\` / `\\.\` device path (already normalised) as GetFullPathNameW leaves it: its last component (the one after the last separator, wherever the splitroot ends) loses trailing spaces and dots (a component of nothing else goes whole, its separator stays). */
function ntDeviceFullPath(s: string): string {
  const at = s.lastIndexOf("\\") + 1;
  const [d, r] = ntSplitroot(s);
  const pre = (d + r).length;
  if (at > pre) s = s.slice(0, pre) + s.slice(pre, at).split("\\").map(ntInnerTrim).join("\\") + s.slice(at);
  const last = s.slice(at).replace(/[ .]+$/, "");
  return last === "" && at < s.length ? s.slice(0, at) : s.slice(0, at) + last;
}

/**
 * GetFullPathNameW on an absolute path text: runs of separators fold to one, `.` goes, `..` removes a component but never reaches into the prefix (`C:`, `\\server\share`),
 * and trailing spaces and dots of the last component go (a component of nothing else goes whole, its separator stays). A device path (`\\?\`, `\\.\`) is not folded (`ntDeviceFullPath`).
 */
function ntFullPath(s: string): string {
  const f = fullPrefix(s.replace(/\//g, "\\"));
  if (f === null) return ntDeviceFullPath(ntNormpath(s));
  const comps: string[] = [];
  for (const c of f.body.split("\\")) {
    if (c === "" || c === ".") continue;
    if (c === "..") comps.pop();
    else comps.push(c);
  }
  for (let i = 0; i < comps.length - 1; i++) comps[i] = ntInnerTrim(comps[i]!);
  let keepSep = false;
  if (comps.length > 0) {
    const last = comps[comps.length - 1]!.replace(/[ .]+$/, "");
    if (last === "") {
      comps.pop();
      keepSep = true;
    } else comps[comps.length - 1] = last;
  }
  // A bare `\\server` or `\\server\share` ends in its last component, which loses trailing spaces and dots like any other (an inner server or share part keeps them).
  if (comps.length === 0 && f.body === "" && f.prefix.startsWith("\\\\")) {
    const at = f.prefix.lastIndexOf("\\") + 1;
    const last = f.prefix.slice(at).replace(/[ .]+$/, "");
    if (last !== "") return f.prefix.slice(0, at) + last;
    if (at < f.prefix.length) return f.prefix.slice(0, at); // a last part of nothing else goes whole, its separator stays
  }
  const isDrive = f.prefix !== "" && !f.prefix.startsWith("\\\\");
  const sep = comps.length > 0 || keepSep || isDrive || f.body.endsWith("\\") ? "\\" : "";
  return f.prefix + (f.prefix.endsWith("\\") ? "" : sep) + comps.join("\\") + (keepSep && comps.length > 0 ? "\\" : "");
}

/**
 * The name the Win32 OPEN (CreateFileW) reaches for an absolute drive or UNC path text, a rule apart from the abspath model above (probe5, a real host: the realpath of the
 * existing `C:\Windows \System32` is `C:\Windows\System32`, though its abspath keeps `Windows `). Win32 cannot create a name that ends in a period or a space, so the only
 * thing an open can reach is the name with them stripped: every component loses all its trailing periods and spaces (`.` and `..` keep their meaning). Stripping can only make a
 * guard see the real `.git` or link instead of a name nothing can be at, never a different folder, so it is the stricter-or-equal side. Idempotent. A component of nothing else
 * (`...`) gives null (refuse). A device path (`\\?\`, `\\.\`) is returned as it is (the open does not normalise it); the server and share of a UNC prefix stay as written.
 */
export function ntOpenName(p: string): string | null {
  const t = p.replace(/\//g, "\\");
  const f = fullPrefix(t);
  if (f === null) return p;
  let refuse = false;
  const body = f.body.replace(/[^\\]+/g, (c) => {
    if (c === "." || c === "..") return c;
    const k = c.replace(/[ .]+$/, "");
    if (k === "") refuse = true;
    return k;
  });
  return refuse ? null : f.prefix + body;
}

/**
 * `ntpath.abspath(p)` (3.13): `_getfullpathname(normpath(p))` on a Windows host, `_abspath_fallback` elsewhere and for a path with a NUL (ValueError). GetFullPathNameW
 * (ntFullPath) resolves the normalised text against the working directory: a drive-relative path `Z:rest` against the cwd itself when Z: is the cwd's drive, else against the
 * process's per-drive directory (the `=Z:` environment entry, taken as it is, when the host has one), else against the root `Z:\` (drive letter upper-cased). The fallback joins with
 * the cwd, which leaves `Z:rest` as it is for another drive. On a Windows host a NUL in a relative path takes the fallback of `ntpath.abspath`: the full name of `drive + root` joined with the rest. Not matched: DOS device names (`nul`, `con`) and paths over the length limit.
 */
export function ntAbspath(p: string, cwd: string, host: NtHost): string {
  if (host.win32 && !p.includes("\0")) {
    const q = ntNormpath(p);
    if (fullPrefix(q) === null) return ntDeviceFullPath(q);
    const [pd, pr, pp] = ntSplitroot(q);
    if (/^[^\\/]:$/u.test(pd) && !pr) {
      const [cd] = ntSplitroot(cwd);
      if (pd.toLowerCase() !== cd.toLowerCase()) {
        const per = host.env[`=${pd.toUpperCase()}`];
        const base = per !== undefined && per !== "" && ntSplitroot(per)[0].toLowerCase() === pd.toLowerCase() ? per : `${pd.toUpperCase()}\\`;
        return ntFullPath(pp === "" ? base : ntJoin(base, pp));
      }
      return ntFullPath(pp === "" ? cwd : ntJoin(cwd, pp));
    }
    return ntFullPath(ntIsabs(q) ? q : ntJoin(cwd, q));
  }
  if (host.win32 && !ntIsabs(p)) {
    // `_getfullpathname` raised (a NUL): the fallback joins the full name of `drive + root` with the rest; a NUL in the drive itself (`\0:`) uses `drive + "\\"` instead.
    const [d, r, rest] = ntSplitroot(p);
    if (d !== "" || r !== "") return ntNormpath((d + r).includes("\0") ? `${d}\\${rest}` : ntJoin(ntAbspath(d + r, cwd, host), rest));
  }
  return ntNormpath(ntIsabs(p) ? p : ntJoin(cwd, p));
}

/** `ntpath.normcase`: slashes to backslashes, then lowered with LCMapStringEx on a Windows host (winLowercase) and `str.lower` elsewhere. */
export const ntNormcase = (p: string, win32Host: boolean): string => {
  const q = p.replace(/\//g, "\\");
  return win32Host ? winLowercase(q) : q.toLowerCase();
};

/** `ntpath.split` (head without its trailing separators unless it is the root, tail after the last separator). */
function ntSplit(p: string): [string, string] {
  const [d, r, rest] = ntSplitroot(p);
  let i = rest.length;
  while (i > 0 && !"\\/".includes(rest[i - 1]!)) i--;
  return [d + r + rest.slice(0, i).replace(/[\\/]+$/, ""), rest.slice(i)];
}

/**
 * What `ntpath.realpath` (non-strict) returns for an absolute path no file system answers for, so every `_getfinalpathname` of it and of each of its parents fails with an allowed
 * error (winerror 161 for the `\\\x` forms, 2 for a missing file, 123 for a bare `\\`) and no link can be read: `_getfinalpathname_nonstrict` splits off the last part and retries,
 * then puts the parts it split off back together until the head is a root or has no tail. The parts are joined with a plain `head + "\\" + tail` as CPython 3.14 and the 3.13
 * releases from 3.13.16 on (the gh-102475 backport) do; CPython 3.13.5 (a real Windows host, the probe host) still used `ntpath.join`, which dropped a head such as `?` and the
 * separator when the part after it carried a drive (`\\\?\C:\x` became `\\\?\C:x`). The CI key `x-590303f7` (from `py -3`, CPython 3.15.2) is the hash of the form with the separator.
 */
export function ntRealpathUnresolved(path: string): string {
  const join = (head: string, tail: string): string => (head.endsWith("\\") || tail === "" ? head + tail : `${head}\\${tail}`);
  let tail = "";
  while (path) {
    const [head, name] = ntSplit(path);
    path = head;
    if (path && !name) return path + tail;
    tail = join(name, tail);
  }
  return tail;
}

export const ntpath: PyPath = {
  flavour: "nt",
  isabs: ntIsabs,
  join: ntJoin,
  normpath: ntNormpath,
  normcase: (p) => ntNormcase(p, process.platform === "win32"),
  abspath: (p, cwd) => ntAbspath(p, cwd, { win32: process.platform === "win32", env: process.env }),
  splitroot: ntSplitroot,
};

/** The `os.path` module of a `sys.platform` value. */
export const pyPathFor = (platform: string): PyPath => (platform === "win32" ? ntpath : posixpath);

/** `CASE_INSENSITIVE = sys.platform in ("win32", "darwin")` (safe_ops.py:60). */
export const isCaseInsensitive = (platform: string): boolean => platform === "win32" || platform === "darwin";

/** `safe_ops.norm(p)`: comparable form of a path (normcase of abspath, lower-cased where the file system usually is case insensitive). */
export function norm(p: string, o: { cwd: string; platform: string }): string {
  const path = pyPathFor(o.platform);
  const n = path.normcase(path.abspath(p, o.cwd));
  return isCaseInsensitive(o.platform) ? n.toLowerCase() : n;
}
