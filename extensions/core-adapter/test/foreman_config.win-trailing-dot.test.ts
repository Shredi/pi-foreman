// Probe (reviewer, high-stakes 2): the escape guards on a win32 host when a path component ends in a period or a space.
//
// Invariant I1: when Python drops trace.dir, the port drops it. I2: when Python rejects ceremony.scratchDir, the port rejects it.
// Python: os.path.realpath(p) opens normpath(p) with CreateFileW. Win32 removes one trailing period of an inner component and the trailing periods and
// spaces of the last one before it opens the file, so `C:\ws\.git.\hooks` opens `C:\ws\.git\hooks`. Real-host ground truth, tracked fixture
// test/ntpath-probe4-rows.jsonl, column `realpath` (the raw path, not abspath first): `C:\Windows.\System32` -> `C:\Windows\System32`.
// Port: realpathStrictP hands the raw joined text to the file root. The root looks the name up as written (path.resolve keeps `.git.`; Node's fs
// prefixes `\\?\`, which switches the Win32 trimming off), finds nothing named `.git.`, and returns the text unchanged. The guard then compares `.git.`.
//
// The file root below is the Windows double of test/foreman_config.win-review.test.ts (names looked up as written, like the real root).
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { projectApply, scratchDirEscape } from "../configcore.ts";

const WS = "C:\\ws";
const key = (p: string): string => path.win32.normalize(p).toLowerCase();
function winFs(o: { dirs?: string[]; links?: Record<string, string> } = {}): any {
  const dirs = new Set([WS, ...(o.dirs ?? [])].map(key));
  const links = new Map(Object.entries(o.links ?? {}).map(([k, v]) => [key(k), v]));
  const abs = (p: string): string => (/^[A-Za-z]:|^\\\\/.test(p) ? p : `${WS}\\${p}`);
  return {
    root: "C:\\",
    resolve: (p: string) => path.win32.normalize(abs(p)),
    readFile: () => Buffer.from(""),
    exists: (p: string) => dirs.has(key(abs(p))),
    isDir: (p: string) => dirs.has(key(abs(p))),
    isFile: () => false,
    lexists: (p: string) => dirs.has(key(abs(p))) || links.has(key(abs(p))),
    readlink: (p: string) => links.get(key(abs(p))) ?? null,
    readdir: () => [],
  };
}
const ctxOf = (o = {}): any => ({ fs: winFs(o), env: {}, cwd: WS, platform: "win32", root: "C:\\pkg" });
const trace = (ctx: any, dir: string): string[] => {
  const w: string[] = [];
  projectApply(ctx, new Map(), new Map([["trace", new Map([["dir", dir]])]]), w, "project", WS);
  return w;
};

test("I1 trace.dir '.git.\\hooks': Windows opens C:\\ws\\.git\\hooks, Python drops it (.git)", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`, `${WS}\\.git\\hooks`] });
  assert.match(trace(ctx, ".git.\\hooks").join(), /\.git or \.pi/);
});

test("I1 trace.dir '.pi.\\x' (same rule for .pi)", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`, `${WS}\\.pi`] });
  assert.match(trace(ctx, ".pi.\\x").join(), /\.git or \.pi/);
});

test("I1 trace.dir 'lnk.\\t' with lnk -> C:\\outside: Windows opens the link, Python drops it (outside the workspace)", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\lnk": "C:\\outside" } });
  assert.match(trace(ctx, "lnk.\\t").join(), /must resolve inside the workspace/);
});

test("I2 scratchDir 'out.' with out -> C:\\outside: Windows opens the link, Python rejects it", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\out": "C:\\outside" } });
  assert.notEqual(scratchDirEscape(ctx, "out.", WS), null);
});

test("I2 scratchDir 'out ' (trailing space) with out -> C:\\outside", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\out": "C:\\outside" } });
  assert.notEqual(scratchDirEscape(ctx, "out ", WS), null);
});

test("control: the plain names are refused (the double works)", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`, `${WS}\\.git\\hooks`], links: { "C:\\ws\\out": "C:\\outside" } });
  assert.match(trace(ctx, ".git\\hooks").join(), /\.git or \.pi/);
  assert.notEqual(scratchDirEscape(ctx, "out", WS), null);
});

test("I1 trace.dir '.git .\\x' and '.git \\x' (the Win32 open strips every trailing period and space of a component, probe5): both reach .git, so both are dropped", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`, `${WS}\\.git\\x`] });
  assert.match(trace(ctx, ".git \\x").join(), /\.git or \.pi/);
  assert.match(trace(ctx, ".git .\\x").join(), /\.git or \.pi/);
});

test("I1 trace.dir 'lnk \\t' with lnk -> C:\\outside: the open reaches the link", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\lnk": "C:\\outside" } });
  assert.match(trace(ctx, "lnk \\t").join(), /must resolve inside the workspace/);
});

test("a component of nothing but periods ('...') is refused, never kept", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`] });
  assert.notEqual(scratchDirEscape(ctx, "...\\x", WS), null);
});

test("I2 scratchDir 'out .' (space then period, last component) with out -> C:\\outside is rejected", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`], links: { "C:\\ws\\out": "C:\\outside" } });
  assert.notEqual(scratchDirEscape(ctx, "out .", WS), null);
});

test("pin: names without trailing periods or spaces are unchanged (a dir inside the workspace is accepted)", () => {
  const ctx = ctxOf({ dirs: [`${WS}\\.git`, `${WS}\\out`, `${WS}\\out\\sub`] });
  assert.equal(scratchDirEscape(ctx, "out\\sub", WS), null);
  assert.doesNotMatch(trace(ctx, "out\\sub").join(), /\.git or \.pi|must resolve inside/);
});
