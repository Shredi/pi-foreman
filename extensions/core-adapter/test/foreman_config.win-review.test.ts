// Review round fixes for the config port: the win32 realpath walk folds `..` first (CPython's ntpath.realpath runs normpath first; the reviewer's probes P1-P10),
// and PureWindowsPath('.').name / ('').name is ''.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../configload.ts";
import { projectApply, scratchDirEscape } from "../configcore.ts";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { pathlibFor } from "../configvalue.ts";
import { realpath } from "../fsroot-compat.ts";

const PKG = "C:\\pkg";
const WS = "C:\\ws";
const L1: Record<string, string> = {
  [`${PKG}\\config\\foreman.defaults.json`]: fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8"),
  [`${PKG}\\config\\foreman.schema.json`]: fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.schema.json"), "utf8"),
};
// the real createFileRoot normalises through path.resolve: do the same here
const key = (p: string): string => path.win32.normalize(p).toLowerCase();
function winFs(o: { dirs?: string[]; links?: Record<string, string> } = {}): any {
  const files = new Map(Object.entries(L1).map(([k, v]) => [key(k), v]));
  const dirs = new Set([WS, PKG, ...(o.dirs ?? [])].map(key));
  const links = new Map(Object.entries(o.links ?? {}).map(([k, v]) => [key(k), v]));
  const abs = (p: string): string => (/^[A-Za-z]:|^\\\\/.test(p) ? p : `${WS}\\${p}`);
  return {
    root: "C:\\",
    resolve: (p: string) => path.win32.normalize(abs(p)),
    readFile: (p: string) => Buffer.from(files.get(key(abs(p))) ?? ""),
    exists: (p: string) => files.has(key(abs(p))) || dirs.has(key(abs(p))),
    isDir: (p: string) => dirs.has(key(abs(p))),
    isFile: (p: string) => files.has(key(abs(p))),
    lexists: (p: string) => files.has(key(abs(p))) || dirs.has(key(abs(p))) || links.has(key(abs(p))),
    readlink: (p: string) => links.get(key(abs(p))) ?? null,
    readdir: () => [],
  };
}
const ctxOf = (o = {}): any => ({ fs: winFs(o), env: {}, cwd: WS, platform: "win32", root: PKG });
const trace = (ctx: any, dir: string): string[] => {
  const proj = new Map([["trace", new Map([["dir", dir]])]]);
  const w: string[] = [];
  projectApply(ctx, new Map(), proj, w, "project", WS);
  return w;
};

test("P1 trace.dir 'a\\..\\..\\x' with a -> C:\\ws\\p\\q\\r: Python (normpath first) = C:\\x, outside -> ignored", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`, `${WS}\\p\\q\\r`], links: { "C:\\ws\\a": "C:\\ws\\p\\q\\r" } });
  assert.match(trace(ctx, "a\\..\\..\\x").join(), /must resolve inside the workspace/);
});

test("P2 trace.dir 'a\\..\\.git\\hooks' with a -> C:\\ws\\p\\q: Python = C:\\ws\\.git\\hooks -> ignored (.git)", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`, `${WS}\\p\\q`], links: { "C:\\ws\\a": "C:\\ws\\p\\q" } });
  assert.match(trace(ctx, "a\\..\\.git\\hooks").join(), /\.git or \.pi/);
});

test("P3 stricter direction: lnk -> C:\\outside, 'lnk\\..\\x': Python = C:\\ws\\x (inside, accepted)", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\lnk": "C:\\outside" } });
  assert.deepEqual(trace(ctx, "lnk\\..\\x"), []);
});

test("P4 volume GUID target '\\??\\Volume{g}\\' is refused (outside)", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\m": "\\??\\Volume{g}\\" } });
  assert.match(trace(ctx, "m\\x").join(), /must resolve inside the workspace/);
});

test("P5 UNC target refused", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\u": "\\\\srv\\share\\d" } });
  assert.match(trace(ctx, "u\\x").join(), /must resolve inside the workspace/);
});

test("P6 \\\\?\\ prefixed absolute trace.dir: Python keeps the prefix -> other anchor -> ignored", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`] });
  assert.match(trace(ctx, "\\\\?\\C:\\ws\\x").join(), /must resolve inside the workspace/);
});

test("P7 case-differing link target into the workspace via a second link out", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\a": "c:\\WS\\b", "C:\\ws\\b": "C:\\outside" } });
  assert.match(trace(ctx, "a\\x").join(), /must resolve inside the workspace/);
});

test("P8 forward-slash absolute target, then a link out", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\a": "C:/ws/b", "C:\\ws\\b": "C:\\outside" } });
  assert.match(trace(ctx, "a\\x").join(), /must resolve inside the workspace/);
});

test("P9 rooted target without drive '\\outside' keeps the link's drive", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\a": "\\outside" } });
  assert.match(trace(ctx, "a\\x").join(), /must resolve inside the workspace/);
});

test("P10 scratchDir through a link to deeper inside + no dotdot allowed in scratchDir", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\a": "C:\\ws\\p" } });
  assert.equal(scratchDirEscape(ctx, "a/x", WS), "it must not pass through a symlink");
  assert.equal(scratchDirEscape(ctx, "a/../x", WS), "'..' is not allowed");
});

test("win32 realpath folds `..` before it follows a link (P1 as a direct answer; a link to a deeper folder, then two `..`)", () => {
  const f = winFs({ links: { "C:\\ws\\a": "C:\\ws\\p\\q\\r" } });
  assert.equal(realpath(f, "C:\\ws\\a\\..\\..\\x"), "C:\\x");
  assert.equal(realpath(f, "a\\..\\x"), "C:\\ws\\x");
  assert.equal(realpath(f, "C:/ws/a/./y"), "C:\\ws\\p\\q\\r\\y");
});

test("pathlibFor(win32).name of '.' and '' is '' (PureWindowsPath('.').name)", () => {
  const pl = pathlibFor("win32");
  assert.equal(pl.name("."), "");
  assert.equal(pl.name(""), "");
  assert.equal(pl.name("a\\."), "a");
  assert.equal(pl.name(".\\"), "");
});

test("win32 L3 path '.' or '': the label carries no name (Windows CI l3 empty / l3 dir)", () => {
  for (const p of [".", ""]) {
    const r = loadConfig(ctxOf({ dirs: [] }), { agentDir: "..\\agent", projectDir: null, trustedProject: false, sessionJson: null, l3Paths: [p], userFile: null });
    assert.ok(r.errors.some((e: string) => e.startsWith("L3: config unreadable")), JSON.stringify(r.errors));
  }
});

test("a path with a lone surrogate (step 05's LoneSurrogatePathError) is refused like a sandbox escape: realpath/lexists null, is_file/is_dir false", async () => {
  const { createFileRoot } = await import("../paritykit.ts");
  const { isDirP, isFileP, lexistsStrictP, realpathStrictP } = await import("../configvalue.ts");
  const os = await import("node:os");
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-lone-")));
  try {
    const root = createFileRoot(dir, { cwd: dir });
    const bad = "a\ud800b";
    assert.equal(realpathStrictP(root, path.join(dir, bad), (p) => p, process.platform), null);
    assert.equal(lexistsStrictP(root, path.join(dir, bad)), null);
    assert.equal(isFileP(root, bad), false);
    assert.equal(isDirP(root, bad), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
