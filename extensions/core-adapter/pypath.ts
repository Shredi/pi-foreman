// The pure parts of CPython 3.13 os.path and pathlib used by the hook ports.
// Both flavours are plain text functions. The filesystem parts (realpath, isfile) are io.fs's.
import { rawPath as path } from "./rawpath.ts";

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

const ntJoin = (path: string, ...parts: string[]): string => {
  let [rd, rr, rp] = ntSplitroot(path);
  // Retain the split drive/root until the end: reparsing a partially joined UNC can change its drive.
  for (const p of parts) {
    const [pd, pr, pp] = ntSplitroot(p);
    if (pr || (pd && pd.toLowerCase() !== rd.toLowerCase())) {
      if (pd || !rd) rd = pd;
      rr = pr;
      rp = pp;
      continue;
    }
    if (pd) rd = pd;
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
const WIN_KEPT: readonly (readonly [number, number])[] = [
  [0x37f, 0x37f], [0x524, 0x524], [0x526, 0x526], [0x528, 0x528], [0x52a, 0x52a], [0x52c, 0x52c], [0x52e, 0x52e], [0x10c7, 0x10c7], [0x10cd, 0x10cd],
  [0x13a0, 0x13f5], [0x1c89, 0x1c89], [0x1c90, 0x1cba], [0x1cbd, 0x1cbf], [0x2c2f, 0x2c2f], [0x2c70, 0x2c70], [0x2c7e, 0x2c7f], [0x2ceb, 0x2ceb],
  [0x2ced, 0x2ced], [0x2cf2, 0x2cf2], [0xa660, 0xa660], [0xa698, 0xa698], [0xa69a, 0xa69a], [0xa78d, 0xa78d], [0xa790, 0xa790], [0xa792, 0xa792],
  [0xa796, 0xa796], [0xa798, 0xa798], [0xa79a, 0xa79a], [0xa79c, 0xa79c], [0xa79e, 0xa79e], [0xa7a0, 0xa7a0], [0xa7a2, 0xa7a2], [0xa7a4, 0xa7a4],
  [0xa7a6, 0xa7a6], [0xa7a8, 0xa7a8], [0xa7aa, 0xa7ae], [0xa7b0, 0xa7b4], [0xa7b6, 0xa7b6], [0xa7b8, 0xa7b8], [0xa7ba, 0xa7ba], [0xa7bc, 0xa7bc],
  [0xa7be, 0xa7be], [0xa7c0, 0xa7c0], [0xa7c2, 0xa7c2], [0xa7c4, 0xa7c7], [0xa7c9, 0xa7c9], [0xa7cb, 0xa7cc], [0xa7ce, 0xa7ce], [0xa7d0, 0xa7d0],
  [0xa7d2, 0xa7d2], [0xa7d4, 0xa7d4], [0xa7d6, 0xa7d6], [0xa7d8, 0xa7d8], [0xa7da, 0xa7da], [0xa7dc, 0xa7dc], [0xa7f5, 0xa7f5],
];
/** BMP code points whose Windows lowering the CI host measured and the uppercase test below misses: the Greek titlecase letters (U+1F88.., U+1FBC, U+1FCC, U+1FFC) are lowered by Windows to their single-character lowercase. */
const WIN_LOWERED: readonly (readonly [number, number])[] = [[0x1f88, 0x1f8f], [0x1f98, 0x1f9f], [0x1fa8, 0x1faf], [0x1fbc, 0x1fbc], [0x1fcc, 0x1fcc], [0x1ffc, 0x1ffc]];
const inTable = (t: readonly (readonly [number, number])[], cp: number): boolean => t.some(([a, b]) => cp >= a && cp <= b);

/**
 * `ntpath.normcase`'s lowering on a Windows host: `_LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, s)` maps one UTF-16 character to one (no context: a final sigma
 * stays σ), where `str.lower()` (the branch of every other host) may produce two ("İ" -> "i̇") or look at the neighbours. Windows' table is the inverse of its upcase table:
 * a character is lowered only when it is the uppercase of its lowercase, so U+0130, the Kelvin sign U+212A, the Ohm sign U+2126 and the Angstrom sign U+212B stay (CI measured
 * U+0130 and U+212A on Windows CPython). The rule is checked against live `ntpath.normcase` over every BMP code point by a win32-only test (pypath-nt-normcase.test.ts);
 * the 225 code points where the rule differs from the CI host's answer (Cherokee, Georgian Mtavruli, newer Latin and Cyrillic capitals, Greek titlecase letters) are pinned in the two tables above.
 */
export const winLowercase = (s: string): string =>
  Array.from(s, (c) => {
    const cp = c.codePointAt(0)!;
    const l = c.toLowerCase();
    if (cp <= 0xffff && inTable(WIN_KEPT, cp)) return c;
    if (cp <= 0xffff && inTable(WIN_LOWERED, cp)) return l;
    return Array.from(l).length === 1 && l !== c && l.toUpperCase() === c ? l : c;
  }).join("");

const nt: PyPath = {
  basename: (p) => ntSplit(p)[1],
  dirname: (p) => ntSplit(p)[0],
  isabs(p) {
    const s = p.slice(0, 3).replace(/\//g, "\\");
    return s.startsWith(":\\", 1) || s.startsWith("\\\\");
  },
  join: (a, b) => ntJoin(a, b),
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

/** `os.path.join(a, *more)`, without collapsing dot components. */
export function pyJoin(platform: string, a: string, ...more: string[]): string {
  return platform === "win32" ? ntJoin(a, ...more) : more.reduce((base, part) => posix.join(base, part), a);
}

/** `str(PurePath(a, *more))`: remove empty and dot segments, never `..`. */
export function pyPurePath(platform: string, a: string, ...more: string[]): string {
  const raw = pyJoin(platform, a, ...more);
  if (platform !== "win32") {
    const root = raw.startsWith("//") && !raw.startsWith("///") ? "//" : raw.startsWith("/") ? "/" : "";
    return root + raw.split("/").filter((part) => part && part !== ".").join("/") || ".";
  }
  const [drive, root, tail] = ntSplitroot(raw.replaceAll("/", "\\"));
  const parts = tail.split("\\").filter((part) => part && part !== ".");
  if (drive || root) {
    // pathlib treats a complete UNC share or extended UNC share as a root, even without the final separator.
    const d = drive.split("\\");
    const unc = !root && drive.startsWith("\\") && !drive.endsWith("\\") && ((d.length === 4 && !"?.".includes(d[2]!)) || d.length === 6);
    return drive + (unc ? "\\" : root) + parts.join("\\");
  }
  if (parts.length && ntSplitroot(parts[0]!)[0]) parts.unshift(".");
  return parts.join("\\") || ".";
}

/** `os.path.abspath(p)` with an explicit caller cwd. Unlike PurePath, this folds `..`. */
export function pyAbspath(platform: string, cwd: string, p: string): string {
  if (platform === "win32") return path.win32.resolve(cwd, p);
  const raw = posix.join(cwd, p);
  const absolute = path.posix.resolve(raw);
  return raw.startsWith("//") && !raw.startsWith("///") ? "/" + absolute : absolute;
}
