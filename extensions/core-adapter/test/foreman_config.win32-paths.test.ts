// The workspace root, scratchDir and trace.dir checks on the Windows path flavour (ctx.platform "win32"), driven by a FileRoot double on any OS:
// the Python uses WindowsPath there (drive letters, `\`, case-insensitive equality), so a normal in-workspace folder is no escape.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathlibFor } from "../configvalue.ts";
import { projectApply, scratchDirEscape, workspaceRoot, type ConfigCtx, type D } from "../configcore.ts";
import type { FileRoot } from "../paritykit.ts";

const WS = "C:\\Users\\runner\\ws";

/** A Windows-shaped file root: realpath is the identity (lexical), `.git` exists in the workspace only. */
function winCtx(refuse?: string): ConfigCtx {
  const fs = {
    root: "C:\\Users\\runner",
    resolve: (p: string) => p,
    realpath: (p: string) => {
      if (refuse !== undefined && p.toLowerCase().startsWith(refuse.toLowerCase())) throw new Error(`file access outside the sandbox: ${p}`);
      return p;
    },
    lexists: (p: string) => p.toLowerCase() === `${WS}\\.git`.toLowerCase(),
  } as unknown as FileRoot;
  return { fs, env: {}, cwd: WS, platform: "win32", root: WS };
}

test("pathlibFor(win32): join, parents and case-insensitive equality like PureWindowsPath", () => {
  const pl = pathlibFor("win32");
  assert.equal(pl.join("C:/a", "b\\c", ".", "d"), "C:\\a\\b\\c\\d");
  assert.deepEqual(pl.parents("C:\\a\\b"), ["C:\\a", "C:\\"]);
  assert.deepEqual(pl.parents("C:\\"), []);
  assert.ok(pl.same("c:\\A\\b", "C:\\a\\B"));
  assert.deepEqual(pl.partsBelow("C:\\a\\b\\.git", "c:\\a"), ["b", ".git"]);
});

test("win32: the workspace root is found through a drive-letter path", () => {
  assert.equal(workspaceRoot(winCtx(), `${WS}\\sub`), WS);
});

test("win32: an in-workspace scratchDir is no escape", () => {
  assert.equal(scratchDirEscape(winCtx(), ".workflow/scratch", WS), null);
});

test("win32: a refused scratchDir link is still an escape", () => {
  assert.equal(scratchDirEscape(winCtx(`${WS}\\.workflow`), ".workflow/scratch", WS), "it must resolve inside the workspace and not to its root");
});

test("win32: an in-workspace trace.dir stays, one in .git is dropped", () => {
  const run = (dir: string): string[] => {
    const proj: D = new Map([["trace", new Map([["dir", dir]])]]) as D;
    const warnings: string[] = [];
    projectApply(winCtx(), new Map() as D, proj, warnings, "project", WS);
    return warnings;
  };
  assert.deepEqual(run("traces"), []);
  assert.match(run(".git\\x").join(), /\.git or \.pi/);
});
