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
// Not matched: on a real Windows host `ntpath.abspath` calls `_getfullpathname` (drive-relative `C:x`, devices); here, as in `ntpath` on POSIX, abspath is
// `join(cwd, p)` then normpath. `ntpath.normcase` on Windows lowercases with LCMapStringEx; here `str.lower`. Strings are indexed by code point where Python does.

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

export const ntpath: PyPath = {
  flavour: "nt",
  isabs: ntIsabs,
  join: ntJoin,
  normpath: ntNormpath,
  normcase: (p) => p.replace(/\//g, "\\").toLowerCase(),
  abspath: (p, cwd) => ntNormpath(ntIsabs(p) ? p : ntJoin(cwd, p)),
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
