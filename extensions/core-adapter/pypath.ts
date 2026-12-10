// The pure parts of Python's `os.path` (posixpath, and ntpath as of CPython 3.13) the hook ports of the ts move (steps 05 and 06) use: basename, dirname, isabs, join of
// two parts, normcase, expanduser (over a given environment). Node's `path` differs in the edge cases (a trailing slash, a drive, `~`). Both flavours are plain
// text functions, so a test can compare ntpath on any host. The file-system parts (realpath, isfile) are `io.fs`'s. Temporary migration code.

export interface PyPath {
  basename(p: string): string;
  dirname(p: string): string;
  isabs(p: string): boolean;
  /** `os.path.join(a, b)`. */
  join(a: string, b: string): string;
  normcase(p: string): string;
  /** `os.path.expanduser(p)` over `env`. A `~user` form, and `~` without HOME on POSIX, need the user database (`pwd`), which `io` has not: the path stays as written. */
  expanduser(p: string, env: Record<string, string | undefined>): string;
}

const posix: PyPath = {
  basename: (p) => p.slice(p.lastIndexOf("/") + 1),
  dirname(p) {
    let head = p.slice(0, p.lastIndexOf("/") + 1);
    if (head && head !== "/".repeat(head.length)) head = head.replace(/\/+$/, "");
    return head;
  },
  isabs: (p) => p.startsWith("/"),
  join: (a, b) => (b.startsWith("/") ? b : !a || a.endsWith("/") ? a + b : `${a}/${b}`),
  normcase: (p) => p,
  expanduser(p, env) {
    if (!p.startsWith("~")) return p;
    let i = p.indexOf("/", 1);
    if (i < 0) i = p.length;
    if (i !== 1 || !Object.hasOwn(env, "HOME")) return p;
    return (env.HOME!.replace(/\/+$/, "") + p.slice(i)) || "/";
  },
};

/** `ntpath.splitroot` (3.13): [drive, root, tail]. */
function ntSplitroot(p: string): [string, string, string] {
  const normp = p.replace(/\//g, "\\");
  if (normp.slice(0, 1) === "\\") {
    if (normp.slice(1, 2) === "\\") {
      const start = normp.slice(0, 8).toUpperCase() === "\\\\?\\UNC\\" ? 8 : 2;
      const index = normp.indexOf("\\", start);
      if (index === -1) return [p, "", ""];
      const index2 = normp.indexOf("\\", index + 1);
      if (index2 === -1) return [p, "", ""];
      return [p.slice(0, index2), p.slice(index2, index2 + 1), p.slice(index2 + 1)];
    }
    return ["", p.slice(0, 1), p.slice(1)];
  }
  if (normp.slice(1, 2) === ":") {
    if (normp.slice(2, 3) === "\\") return [p.slice(0, 2), p.slice(2, 3), p.slice(3)];
    return [p.slice(0, 2), "", p.slice(2)];
  }
  return ["", "", p];
}

const isNtSep = (c: string | undefined): boolean => c === "\\" || c === "/";
const rstripSeps = (s: string): string => s.replace(/[\\/]+$/, "");

/** `ntpath.split`: [head, tail]. */
function ntSplit(p: string): [string, string] {
  const [d, r, rest] = ntSplitroot(p);
  let i = rest.length;
  while (i && !isNtSep(rest[i - 1])) i--;
  return [d + r + rstripSeps(rest.slice(0, i)), rest.slice(i)];
}

const ntJoin = (path: string, p: string): string => {
  let [rd, rr, rp] = ntSplitroot(path);
  const [pd, pr, pp] = ntSplitroot(p);
  let relative = true;
  if (pr) {
    if (pd || !rd) rd = pd;
    rr = pr;
    rp = pp;
    relative = false;
  } else if (pd && pd !== rd) {
    if (pd.toLowerCase() !== rd.toLowerCase()) {
      rd = pd;
      rr = pr;
      rp = pp;
      relative = false;
    } else rd = pd;
  }
  if (relative) {
    if (rp && !isNtSep(rp[rp.length - 1])) rp += "\\";
    rp += pp;
  }
  if (rp && !rr && rd && ![":", "\\", "/"].includes(rd[rd.length - 1]!)) return `${rd}\\${rp}`;
  return rd + rr + rp;
};

/**
 * `ntpath.normcase`'s lowering on a Windows host: `_LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, s)` maps one UTF-16 character to one (no context: a final sigma
 * stays σ), where `str.lower()` (the branch of every other host) may produce two ("İ" -> "i̇") or look at the neighbours. Windows' table is the inverse of its upcase table:
 * a character is lowered only when it is the uppercase of its lowercase, so U+0130, the Kelvin sign U+212A, the Ohm sign U+2126 and the Angstrom sign U+212B stay (CI measured
 * U+0130 and U+212A on Windows CPython). The rule is checked against live `ntpath.normcase` over every BMP code point by a win32-only test (pypath-nt-normcase.test.ts).
 */
const winLowercase = (s: string): string =>
  Array.from(s, (c) => {
    const l = c.toLowerCase();
    return Array.from(l).length === 1 && l !== c && l.toUpperCase() === c ? l : c;
  }).join("");

const nt: PyPath = {
  basename: (p) => ntSplit(p)[1],
  dirname: (p) => ntSplit(p)[0],
  isabs(p) {
    const s = p.slice(0, 3).replace(/\//g, "\\");
    return s.startsWith(":\\", 1) || s.startsWith("\\\\");
  },
  join: ntJoin,
  normcase: (p) => (process.platform === "win32" ? winLowercase(p.replace(/\//g, "\\")) : p.replace(/\//g, "\\").toLowerCase()),
  expanduser(p, env) {
    if (!p.startsWith("~")) return p;
    let i = 1;
    while (i < p.length && !isNtSep(p[i])) i++;
    // os.environ on Windows has upper-case keys
    const get = (k: string): string | undefined => {
      const key = Object.keys(env).find((x) => x.toUpperCase() === k);
      return key === undefined ? undefined : env[key];
    };
    let userhome: string;
    const profile = get("USERPROFILE");
    if (profile !== undefined) userhome = profile;
    else {
      const homepath = get("HOMEPATH");
      if (homepath === undefined) return p;
      userhome = ntJoin(get("HOMEDRIVE") ?? "", homepath);
    }
    if (i !== 1) {
      const target = p.slice(1, i);
      const current = get("USERNAME");
      if (target !== current) {
        if (current !== nt.basename(userhome)) return p;
        userhome = ntJoin(nt.dirname(userhome), target);
      }
    }
    return userhome + p.slice(i);
  },
};

/** The `os.path` of a platform (`process.platform` value): ntpath for "win32", else posixpath. */
export const pyPathFor = (platform: string): PyPath => (platform === "win32" ? nt : posix);
