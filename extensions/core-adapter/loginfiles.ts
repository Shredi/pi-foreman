// Location-aware login names and structured search filters. The floor supplies the path checks and read exemptions.
import * as path from "node:path";
import { expandHome, formsOf, slash } from "./pathrules.ts";
import { settingsLoginFile, settingsLoginPath, type LinkCheck } from "./secretnames.ts";
import { BRACE_LIMIT, braceVariants } from "./secretoperand.ts";

type LoginEnv = Parameters<typeof formsOf>[1] & {
  home?: string;
  segCwd?: string | null;
};

/** The Windows profile variables by spelling only; APPDATA and LOCALAPPDATA use their default place. */
export function windowsProfilePath(word: string, home: string | undefined, appData = false): string {
  const m = /^(?:%(USERPROFILE|APPDATA|LOCALAPPDATA)%|\$env:(USERPROFILE|APPDATA|LOCALAPPDATA)|\$\{env:(USERPROFILE|APPDATA|LOCALAPPDATA)\})(?=\/|$)/i.exec(word);
  if (!m) return word;
  const name = (m[1] ?? m[2] ?? m[3]).toUpperCase();
  const tail = word.slice(m[0].length);
  if (name === "USERPROFILE") return home ? slash(home) + tail : word;
  if (!appData) return word;
  return `${home ? `${slash(home)}/` : ""}AppData/${name === "APPDATA" ? "Roaming" : "Local"}${tail}`;
}

/** The settings folders of the profile and their equivalent path spellings. Unknown folders still permit the home-independent name checks. */
export function settingsLogin(word: string, env: LoginEnv): boolean {
  if (!settingsLoginFile(word) && !/(?:^|\/)\.{1,2}\/?$/.test(word)) return false;
  const win = (env.platform ?? process.platform) === "win32";
  const px = win ? path.win32 : path.posix;
  const text = win ? windowsProfilePath(word, env.home, true).replace(/^\$(?:home|\{home\})(?=\/|$)/i, () => "$HOME") : word;
  const expanded = expandHome(text, env, win, true);
  const at = env.segCwd === undefined ? env.cwd : env.segCwd;
  const unknown = expanded === null || /^[~$`]|^%[^/]+%/.test(expanded);
  const p = expanded ?? text;
  const normal = unknown || at === null ? px.normalize(p) : px.resolve(at, p);
  const s = slash(normal);
  if (settingsLoginPath(s)) return true;
  if (unknown || !env.home || !px.isAbsolute(normal) || !settingsLoginFile(s)) return false;
  const homes = formsOf(env.home, env).map((h) => h.endsWith("/") ? h : `${h}/`);
  return formsOf(normal, env).some((f) => homes.some((h) => f.startsWith(h) && settingsLoginPath(f.slice(h.length), true)));
}

/** The input keys a path tool call is floored on (the path keys are also what the gate reads for the public-key rule id). */
export const PATH_KEYS = ["path", "file_path", "filePath"];
export const PATH_TOOL_KEYS = [...PATH_KEYS, "src", "dst", "glob", "pattern"];

export function toolSecretPath<T>(input: Record<string, unknown>, tool: string | undefined, readField: string | null | undefined, check: (v: string, links: LinkCheck) => T | null): T | null {
  // a configured read tool (gate.readTools): its path field and `glob` only; `pattern`/`patterns` are search patterns. The `pattern` of `grep` is search text too; the one of `find` is a file filter and stays
  const keys = readField !== undefined ? (readField === null ? ["glob"] : [readField, "glob"]) : tool === "grep" ? PATH_TOOL_KEYS.filter((k) => k !== "pattern") : PATH_TOOL_KEYS;
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v) {
      // `glob` and `pattern` are file filters: only their text is judged, no link is followed
      const h = check(v, k === "glob" || k === "pattern" ? "off" : "follow");
      if (h) return h;
    }
  }
  return null;
}

const GLOB_LENGTH_LIMIT = 1_000;
// Bound repeated path checks, charging more for Windows paths whose short-name spellings multiply.
const GLOB_TEXT_BUDGET = 7_000;

/** Check a positive search filter in its search folders; `cut` is the brace limit and `budget` is either length limit. */
export function secretGlob<E extends LoginEnv, T>(
  glob: string, input: Record<string, unknown>, env: E, readField: string | null | undefined,
  check: (v: string, place: E) => T | null, readException: (v: string) => boolean, resolveFolder: (dir: string) => string | null,
): T | "cut" | "budget" | null {
  if (!glob || glob.startsWith("!")) return null;
  if (glob.length > GLOB_LENGTH_LIMIT) return "budget";
  const win = (env.platform ?? process.platform) === "win32";
  const px = win ? path.win32 : path.posix;
  const prepared = (win ? glob.replaceAll("\\", "/") : glob).replace(/\$(?=\{)/g, "_");
  const variants = braceVariants(prepared);
  if (variants.length >= BRACE_LIMIT) return "cut";
  const names = variants.map((s) => (win ? s : s.replace(/\\(.)/g, "$1")).replace(/[{}]/g, "")).filter(Boolean);
  if (!names.length) return null;
  const fields = readField === undefined ? PATH_KEYS : readField === null ? [] : [readField];
  const dirs: string[] = [];
  const shortSegments = (s: string): number => win ? (s.match(/~\d[^/\\]*/g)?.length ?? 0) : 0;
  const nameShorts = names.map(shortSegments);
  let budget = GLOB_TEXT_BUDGET;
  for (const field of [...fields, null]) {
    const value = field === null ? (dirs.length ? [] : env.cwd) : input[field];
    for (const dir of Array.isArray(value) ? value : [value]) {
      if (typeof dir !== "string" || (dir === "" && field !== null)) continue;
      if (dir.length > budget) return "budget";
      const folderShorts = shortSegments(dir);
      for (const [i, name] of names.entries()) {
        const weight = Math.min(64, 4 ** Math.max(0, folderShorts + nameShorts[i] - 1));
        if ((budget -= (name.length + dir.length) * weight) < 0) return "budget";
      }
      dirs.push(dir);
    }
  }
  const folders = dirs.map((dir) => {
    const cwd = resolveFolder(dir);
    return { dir, search: { ...env, cwd: cwd ?? env.cwd, segCwd: cwd }, join: !check(dir, env) };
  });
  for (const a of names) {
    let end = a.length;
    while (end > 0 && a[end - 1] === "*") end--;
    for (const s of new Set([a, a.slice(0, end)])) {
      if (s === "") continue;
      // Keep the meaning of a qualified path (and its read exemptions) before also testing the filter in the search folder.
      if (px.isAbsolute(s) || s.startsWith("~")) {
        if (readException(s)) continue;
        const literal = check(s, env);
        if (literal) return literal;
      }
      for (const { dir, search, join } of folders) {
        const found = check(`./${s}`, search) ?? (join ? check(`${dir}/${s}`, env) : null);
        if (found) return found;
      }
    }
  }
  return null;
}
