// A path outside the file root is never read as a different or missing one: trace.dir is dropped, scratchDir is an escape, the workspace root and every config layer
// path (project, user L2, agent dir) is a ConfigError naming "outside the file root" (exit 2). A normal install (everything inside the root) is unchanged.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../configload.ts";
import { ConfigError, projectApply, scratchDirEscape, workspaceRoot } from "../configcore.ts";
import { runConfigWith, PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { createFileRoot } from "../paritykit.ts";
import { realpathStrictP } from "../configvalue.ts";

function tree(): { dir: string; rootA: string; proj: string; run: (extra: string[]) => Promise<{ exit: number; stdout: string; stderr: string }> } {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-xroot-")));
  const rootA = path.join(dir, "rootA"); // the file root: stands for the cwd's drive
  const proj = path.join(dir, "ws", "proj"); // outside the file root: stands for a project on another drive
  fs.mkdirSync(path.join(rootA, "agent"), { recursive: true });
  fs.mkdirSync(path.join(rootA, "pkg", "config"), { recursive: true });
  for (const f of ["foreman.defaults.json", "foreman.schema.json"]) fs.copyFileSync(path.join(PACKAGE_ROOT, "config", f), path.join(rootA, "pkg", "config", f));
  fs.mkdirSync(path.join(dir, "ws", ".git"), { recursive: true });
  fs.mkdirSync(path.join(proj, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(dir, "outside"));
  const io = { spawn: async () => { throw new Error("spawn"); }, fs: createFileRoot(rootA, { cwd: rootA }), now: () => 0, stdin: "", env: { HOME: dir }, cwd: rootA, fetch: async () => { throw new Error("fetch"); } };
  const run = (extra: string[]) => runConfigWith(["merged", "--json", "--agent-dir", path.join(rootA, "agent"), "--project-dir", proj, "--trusted-project", ...extra], io as any, { root: path.join(rootA, "pkg") });
  return { dir, rootA, proj, run };
}
const cleanup = (t: any, x: { dir: string }) => t.after(() => fs.rmSync(x.dir, { recursive: true, force: true }));

test("I1 posix: trace.dir through a symlink out of a project outside the file root is refused (exit 2, outside the file root), never kept", async (t) => {
  const x = tree();
  cleanup(t, x);
  fs.symlinkSync(path.join(x.dir, "outside"), path.join(x.proj, "lnk"));
  const r = await x.run(["--session-json", JSON.stringify({ trace: { dir: "lnk/t" } })]);
  assert.equal(r.exit, 2, r.stdout);
  assert.match(r.stderr, /outside the file root/);
});

test("I1 posix: trace.dir through a symlink into .git is refused, never kept", async (t) => {
  const x = tree();
  cleanup(t, x);
  fs.symlinkSync("../.git", path.join(x.proj, "g"));
  const r = await x.run(["--session-json", JSON.stringify({ trace: { dir: "g/x" } })]);
  assert.equal(r.exit, 2, r.stdout);
  assert.match(r.stderr, /outside the file root/);
});

test("I1 posix: the workspace root is a loud error, never the project dir as a silent root", async (t) => {
  const x = tree();
  cleanup(t, x);
  const r = await x.run(["--session-json", JSON.stringify({ trace: { dir: "../t" } })]);
  assert.equal(r.exit, 2, r.stdout);
  assert.match(r.stderr, /outside the file root/);
});

test("I2 posix: a project layer outside the file root is a ConfigError, not a skipped layer", async (t) => {
  const x = tree();
  cleanup(t, x);
  fs.writeFileSync(path.join(x.proj, ".pi", "foreman.json"), JSON.stringify({ trace: { dir: "t" } }));
  const r = await x.run([]);
  assert.equal(r.exit, 2, r.stdout);
  assert.match(r.stderr, /project config .*outside the file root/);
});

test("I2 posix: a user layer (L2) in an agent dir outside the file root is a ConfigError, not a skipped layer", async (t) => {
  const x = tree();
  cleanup(t, x);
  const agent = path.join(x.dir, "agent-elsewhere");
  fs.mkdirSync(agent);
  fs.writeFileSync(path.join(agent, "foreman.json"), JSON.stringify({ ceremony: { foremanEdits: "none" } }));
  const io = { spawn: async () => { throw new Error("spawn"); }, fs: createFileRoot(x.rootA, { cwd: x.rootA }), now: () => 0, stdin: "", env: { HOME: x.dir }, cwd: x.rootA, fetch: async () => { throw new Error("fetch"); } };
  const r = await runConfigWith(["merged", "--json", "--agent-dir", agent, "--project-dir", x.rootA], io as any, { root: path.join(x.rootA, "pkg") });
  assert.equal(r.exit, 2, r.stdout);
  assert.match(r.stderr, /outside the file root/);
});

test("pin posix: a normal install (project, agent dir and package inside the root) is unchanged: project layer applies, trace.dir kept", async (t) => {
  const x = tree();
  cleanup(t, x);
  const proj = path.join(x.rootA, "proj");
  fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
  fs.mkdirSync(path.join(proj, ".pi"));
  fs.writeFileSync(path.join(proj, ".pi", "foreman.json"), JSON.stringify({ trace: { dir: "t" } }));
  const io = { spawn: async () => { throw new Error("spawn"); }, fs: createFileRoot(x.rootA, { cwd: x.rootA }), now: () => 0, stdin: "", env: { HOME: x.dir }, cwd: x.rootA, fetch: async () => { throw new Error("fetch"); } };
  const r = await runConfigWith(["merged", "--json", "--agent-dir", path.join(x.rootA, "agent"), "--project-dir", proj, "--trusted-project"], io as any, { root: path.join(x.rootA, "pkg") });
  assert.equal(r.exit, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.layers.includes("project"));
  assert.equal(j.config.trace.dir, "t");
});

// ---- win32 double: file root on C:\, project / agent dir on D:\ ----
const PKG = "C:\\pkg";
const L1: Record<string, string> = {
  [`${PKG}\\config\\foreman.defaults.json`]: fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8"),
  [`${PKG}\\config\\foreman.schema.json`]: fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.schema.json"), "utf8"),
};
const key = (p: string): string => path.win32.normalize(p).toLowerCase();
const refuse = (p: string): never => { throw new Error(`file access outside the sandbox: ${p}`); };
function winFs(): any {
  const files = new Map(Object.entries(L1).map(([k, v]) => [key(k), v]));
  const abs = (p: string): string => path.win32.resolve("C:\\", p);
  const inside = (p: string): boolean => /^c:/i.test(abs(p));
  const ok = <T>(p: string, f: () => T): T => (inside(p) ? f() : refuse(p));
  return {
    root: "C:\\",
    resolve: (p: string) => ok(p, () => abs(p)),
    readFile: (p: string) => ok(p, () => Buffer.from(files.get(key(p)) ?? "")),
    exists: (p: string) => ok(p, () => files.has(key(p))),
    isDir: (p: string) => ok(p, () => key(p) === "c:\\pkg" || key(p) === "c:\\" || key(p) === "c:\\agent"),
    isFile: (p: string) => ok(p, () => files.has(key(p))),
    lexists: (p: string) => ok(p, () => files.has(key(p))),
    readlink: (p: string) => ok(p, () => null),
    readdir: () => [],
  };
}
const wctx = (cwd = "C:\\"): any => ({ fs: winFs(), env: {}, cwd, platform: "win32", root: PKG });

test("I1 win32: project on D:\\ with the file root on C:\\ -> workspaceRoot is a ConfigError, trace.dir under it is a ConfigError too (no silent root)", () => {
  const ctx = wctx();
  assert.throws(() => workspaceRoot(ctx, "D:\\proj"), (e: any) => e instanceof ConfigError && /outside the file root/.test(e.message));
  assert.ok(!(workspaceRoot(ctx, "C:\\proj") as string).startsWith("D:"));
  const w: string[] = [];
  const proj = new Map([["trace", new Map([["dir", "t"]])]]);
  assert.throws(() => projectApply(ctx, new Map(), proj, w, "project", "D:\\proj"), ConfigError); // the workspace root comes first
});

test("I1 win32: realpathStrictP of a path on another drive is a refusal (null), not its lexical form", () => {
  const ctx = wctx();
  assert.equal(realpathStrictP(ctx.fs, "D:\\proj\\x", (p) => p, "win32"), null);
});

test("I1 win32: scratchDir of a project outside the file root is a ConfigError (no workspace root to judge an escape by)", () => {
  const ctx = wctx();
  assert.throws(() => scratchDirEscape(ctx, "scratch", "D:\\proj"), ConfigError);
});

test("I2 win32: agent dir and project dir on D:\\ are a ConfigError (exit 2 path), not fewer layers", () => {
  const ctx = wctx();
  const base = { projectDir: "C:\\", trustedProject: true, sessionJson: null, l3Paths: [], userFile: null };
  assert.throws(() => loadConfig(ctx, { ...base, agentDir: "D:\\agent" }), (e: any) => e instanceof ConfigError && /outside the file root/.test(e.message));
  assert.throws(() => loadConfig(ctx, { ...base, agentDir: "C:\\agent", projectDir: "D:\\proj" }), (e: any) => e instanceof ConfigError && /project config .*outside the file root/.test(e.message));
});

test("pin win32: agent dir, project dir and package on C:\\ with the root on C:\\ load as before", () => {
  const ctx = wctx();
  const r = loadConfig(ctx, { agentDir: "C:\\agent", projectDir: "C:\\", trustedProject: true, sessionJson: null, l3Paths: [], userFile: null });
  assert.deepEqual(r.layers, ["L1"]);
});
