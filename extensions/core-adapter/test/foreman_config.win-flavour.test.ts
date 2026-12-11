// The Windows spellings of the foreman_config port that the Windows CI showed (run 48870801710), driven by FileRoot doubles with platform "win32" on any OS:
//  - layer paths in labels and messages are WindowsPath text (`..\agent\foreman.json`), the L3 label is the file name
//  - `open()` of a missing file is `[Errno 2]`, of a directory `[Errno 13]` (not a WinError, not Errno 21); a NUL in a name says "embedded null character"
//  - a NUL in trace.dir / scratchDir is no error on Windows (ntpath.realpath returns the path)
//  - JSON nesting of 20000 is no RecursionError on Windows
//  - the realpath fallback follows links through the file root on a Windows-shaped root: an escaping trace.dir / scratchDir is refused
// Only the Windows CI can show the real Python and file-system side of each; these tests pin the port's side.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig, readJson } from "../configload.ts";
import { PACKAGE_ROOT, runConfig } from "../foreman-config-cli.ts";
import { projectApply, scratchDirEscape, workspaceRoot, type ConfigCtx, type D } from "../configcore.ts";
import { realpath } from "../fsroot-compat.ts";
import { pathlibFor } from "../configvalue.ts";
import type { FileRoot } from "../paritykit.ts";

const PKG = "C:\\pkg";
const WS = "C:\\ws";
const L1: Record<string, string> = {
  [`${PKG}\\config\\foreman.defaults.json`]: fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8"),
  [`${PKG}\\config\\foreman.schema.json`]: fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.schema.json"), "utf8"),
};
const key = (p: string): string => p.replace(/\//g, "\\").toLowerCase();

interface Over {
  files?: Record<string, string>;
  dirs?: string[];
  links?: Record<string, string>;
  noRealpath?: boolean;
}

/** A Windows-shaped file root over a map: files, directories, links (target text as the OS reports it); every path is absolute or relative to WS. */
function winFs(o: Over = {}): FileRoot {
  const files = new Map(Object.entries({ ...L1, ...o.files }).map(([k, v]) => [key(k), v]));
  const dirs = new Set([WS, PKG, ...(o.dirs ?? [])].map(key));
  const links = new Map(Object.entries(o.links ?? {}).map(([k, v]) => [key(k), v]));
  const abs = (p: string): string => (/^[A-Za-z]:|^\\\\/.test(p) ? p : `${WS}\\${p}`);
  const err = (code: string): Error => Object.assign(new Error(code), { code });
  return {
    root: "C:\\",
    resolve: (p: string) => path.win32.normalize(abs(p)),
    readFile: (p: string) => {
      const k = key(abs(p));
      if (dirs.has(k)) throw err("EISDIR");
      const v = files.get(k);
      if (v === undefined) throw err("ENOENT");
      return Buffer.from(v);
    },
    exists: (p: string) => files.has(key(abs(p))) || dirs.has(key(abs(p))),
    isDir: (p: string) => dirs.has(key(abs(p))),
    isFile: (p: string) => files.has(key(abs(p))),
    lexists: (p: string) => files.has(key(abs(p))) || dirs.has(key(abs(p))) || links.has(key(abs(p))),
    readlink: (p: string) => links.get(key(abs(p))) ?? null,
    readdir: () => [],
  } as unknown as FileRoot;
}

const ctxOf = (o: Over = {}, platform = "win32"): ConfigCtx => ({ fs: winFs(o), env: {}, cwd: WS, platform, root: PKG });
const opts = (over: Partial<Parameters<typeof loadConfig>[1]> = {}): Parameters<typeof loadConfig>[1] => ({
  agentDir: "..\\agent", projectDir: null, trustedProject: false, sessionJson: null, l3Paths: [], userFile: null, ...over,
});

test("pathlibFor(win32): name and parent like PureWindowsPath", () => {
  const pl = pathlibFor("win32");
  assert.equal(pl.name("C:\\a\\b\\l3.json"), "l3.json");
  assert.equal(pl.name("C:\\"), "");
  assert.equal(pl.name("x/y.z/f.json"), "f.json");
  assert.equal(pl.parent("C:\\a\\b\\l3.json"), "C:\\a\\b");
  assert.equal(pl.parent("C:\\a"), "C:\\");
  assert.equal(pl.parent("C:\\"), "C:\\");
  assert.equal(pl.parent("a"), ".");
  assert.equal(pl.parent("..\\agent\\foreman.json"), "..\\agent");
});

test("win32 labels: the L2 path is WindowsPath text, the L3 label is the file name", () => {
  const r = loadConfig(ctxOf({ files: { [`${WS}\\..\\agent\\foreman.json`]: "{x" } }), opts());
  assert.deepEqual(r.errors.filter((e) => e.startsWith("L2")), [`L2 config unreadable (..\\agent\\foreman.json): Expecting property name enclosed in double quotes: line 1 column 2 (char 1)`]);
  const l3 = loadConfig(ctxOf({ files: { "C:\\a\\b\\l3.json": "[]" } }), opts({ l3Paths: ["C:/a/b/l3.json"] }));
  assert.deepEqual(l3.errors, ["L3:l3.json config is not a JSON object (C:\\a\\b\\l3.json)"]);
});

test("win32: the missing defaults file names the WindowsPath, with Errno 2", () => {
  const ctx = { ...ctxOf(), root: "...\\pkg" };
  assert.throws(() => loadConfig(ctx, opts()), /cannot read L1 defaults or schema: \[Errno 2\] No such file or directory: '\.\.\.\\\\pkg\\\\config\\\\foreman\.defaults\.json'/);
});

test("win32: open() of a missing file is Errno 2, of a directory Errno 13; elsewhere the posix texts", () => {
  const win = ctxOf({ dirs: ["C:\\d"] });
  assert.throws(() => readJson(win, "C:\\nope.json"), /\[Errno 2\] No such file or directory: 'C:\\\\nope\.json'/);
  assert.throws(() => readJson(win, "C:\\d"), /\[Errno 13\] Permission denied: 'C:\\\\d'/);
  assert.throws(() => readJson(ctxOf({ dirs: ["C:\\d"] }, "linux"), "C:\\d"), /\[Errno 21\] Is a directory/);
});

test("win32: a NUL in a name read by open() says 'embedded null character' (posix: 'embedded null byte')", () => {
  assert.throws(() => readJson(ctxOf(), "a\0b"), /embedded null character/);
  assert.throws(() => readJson(ctxOf({}, "linux"), "a\0b"), /embedded null byte/);
});

test("win32: a NUL in scratchDir / trace.dir is no error (ntpath.realpath keeps the path); posix raises the lstat ValueError", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`] });
  assert.equal(scratchDirEscape(ctx, "a\0b", WS), null);
  const proj: D = new Map([["trace", new Map([["dir", "a\0b"]])]]) as D;
  const warnings: string[] = [];
  projectApply(ctx, new Map() as D, proj, warnings, "project", WS);
  assert.deepEqual(warnings, []);
  assert.throws(() => scratchDirEscape({ ...ctx, platform: "linux" }, "a\0b", "/ws"), /lstat: embedded null character in path/);
});

test("win32: 20000 nested brackets are no RecursionError (the live Windows runs parse them); a posix platform still raises it", () => {
  const deep = "[".repeat(20000);
  const win = loadConfig(ctxOf(), opts({ sessionJson: deep }));
  assert.deepEqual(win.errors, ["session config invalid: Expecting value: line 1 column 20001 (char 20000)"]);
  assert.throws(() => loadConfig(ctxOf({}, "linux"), opts({ sessionJson: deep })), /maximum recursion depth exceeded/);
});

// ---------------------------------------------------------------------------------------------------------------------------------- links

test("win32 realpath fallback follows a link through the file root (absolute target, relative target, \\\\?\\ prefix)", () => {
  const f = winFs({ links: { "C:\\ws\\abs": "C:\\other", "C:\\ws\\rel": "real", "C:\\ws\\pre": "\\\\?\\C:\\elsewhere" } });
  assert.equal(realpath(f, "C:\\ws\\abs\\x"), "C:\\other\\x");
  assert.equal(realpath(f, "C:\\ws\\rel\\x"), "C:\\ws\\real\\x");
  assert.equal(realpath(f, "C:\\ws\\pre\\x\\..\\y"), "C:\\elsewhere\\y");
  assert.equal(realpath(f, "C:\\WS\\plain\\x"), "C:\\WS\\plain\\x");
  assert.equal(realpath(f, "rel\\z"), "C:\\ws\\real\\z");
});

test("win32: scratchDir / trace.dir through a link out of the workspace is refused; a link inside is 'through a symlink'", () => {
  const o: Over = { dirs: [`${WS}\\.git`], links: { "C:\\ws\\escape": "C:\\outside", "C:\\ws\\lnk": "C:\\ws\\real" } };
  const ctx = ctxOf(o);
  assert.equal(scratchDirEscape(ctx, "escape/x", WS), "it must resolve inside the workspace and not to its root");
  assert.equal(scratchDirEscape(ctx, "lnk/x", WS), "it must not pass through a symlink");
  assert.equal(scratchDirEscape(ctx, "plain/x", WS), null);
  const run = (dir: string): string[] => {
    const proj: D = new Map([["trace", new Map([["dir", dir]])]]) as D;
    const warnings: string[] = [];
    projectApply(ctx, new Map() as D, proj, warnings, "project", WS);
    return warnings;
  };
  assert.match(run("escape\\x").join(), /trace\.dir ignored: it must resolve inside the workspace/);
  assert.deepEqual(run("plain"), []);
});

test("win32: a link whose target is not valid UTF-8 is refused (the stricter outcome), the workspace root too", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\bad": "C:\\x\uFFFD" } });
  assert.equal(scratchDirEscape(ctx, "bad/x", WS), "it must resolve inside the workspace and not to its root");
  assert.throws(() => workspaceRoot(ctx, "C:\\ws\\bad"), /not valid UTF-8 or leaves the file root/);
});

// ---------------------------------------------------------------------------------------------------------------------------------- unhashable key

test("an unhashable dict key: the Windows live text names the key type; elsewhere CPython 3.13's short text", () => {
  const files = { [`${WS}\\agent\\foreman.json`]: '{"displayNames": []}' };
  const run = (platform: string) => runConfig(["display-name", "--agent-dir", "agent", "--role", "builder"], ctxOf({ files }, platform))!;
  const win = run("win32");
  assert.equal(win.exit, 1, win.stderr);
  assert.equal(win.stderr, "TypeError: cannot use 'list' as a dict key (unhashable type: 'list')\r\n");
});
