// Parent ruling (step 08): step 05's FileRoot.realpath refuses a symlink with a non-UTF-8 target ("file access outside the sandbox"), where Python resolves it.
// "Stricter than Python", each caller takes the stricter outcome, never a wider or different root:
//   ceremony.scratchDir  refused realpath = an escape (rejected, the same text as an escape)
//   trace.dir            refused realpath = ignored with the escape warning
//   workspace root       refused realpath or refused `.git` probe = a ConfigError (exit 2), never the lexical path or the next directory up
// The refusals come from a FileRoot double (any OS); one more test builds the real link where the OS allows non-UTF-8 names.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { inFileRoot, realpathStrictP } from "../configvalue.ts";
import { ConfigError, projectApply, scratchDirEscape, workspaceRoot, type ConfigCtx, type D } from "../configcore.ts";
import { createFileRoot, type FileRoot } from "../paritykit.ts";
import { runConfigWith } from "../foreman-config-cli.ts";

const REFUSE = (p: string): Error => new Error(`file access outside the sandbox: ${p} (link target is not valid UTF-8)`);

/** A real root whose realpath (and lexists, when asked) refuses every path at or below `bad`. */
function doubleRoot(dir: string, bad: string, opts: { lexists?: boolean } = {}): FileRoot {
  const real = createFileRoot(dir, { cwd: dir });
  const below = (p: string): boolean => path.resolve(dir, p) === bad || path.resolve(dir, p).startsWith(`${bad}${path.sep}`);
  const root = {
    ...real,
    realpath(p: string): string {
      if (below(p)) throw REFUSE(p);
      return fs.realpathSync.native(real.resolve(p));
    },
  } as FileRoot;
  if (opts.lexists) root.lexists = (p: string) => (below(p) ? ((): never => { throw REFUSE(p); })() : real.lexists!(p));
  return root;
}

function ctxOf(root: FileRoot, cwd: string): ConfigCtx {
  return { fs: root, env: {}, cwd, platform: process.platform, root: cwd };
}

function withDir(fn: (dir: string) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-nonutf8-")));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const ESCAPE = "it must resolve inside the workspace and not to its root";

test("scratchDir: a refused realpath is an escape", withDir((dir) => {
  fs.mkdirSync(path.join(dir, ".git"));
  const ctx = ctxOf(doubleRoot(dir, path.join(dir, "scratch")), dir);
  assert.equal(scratchDirEscape(ctx, "scratch", dir), ESCAPE);
  assert.equal(scratchDirEscape(ctxOf(createFileRoot(dir, { cwd: dir }), dir), "scratch", dir), null, "the same folder without a refusal is fine");
}));

test("trace.dir: a refused realpath is ignored with the escape warning", withDir((dir) => {
  fs.mkdirSync(path.join(dir, ".git"));
  const ctx = ctxOf(doubleRoot(dir, path.join(dir, "traces")), dir);
  const warnings: string[] = [];
  const out = projectApply(ctx, new Map() as D, new Map([["trace", new Map([["dir", "traces"]])]]) as D, warnings, "project", dir);
  assert.equal((out.get("trace") as D).has("dir"), false);
  assert.deepEqual(warnings, ["project trace.dir ignored: it must resolve inside the workspace"]);
  const ok: string[] = [];
  const kept = projectApply(ctxOf(createFileRoot(dir, { cwd: dir }), dir), new Map() as D, new Map([["trace", new Map([["dir", "traces"]])]]) as D, ok, "project", dir);
  assert.equal((kept.get("trace") as D).get("dir"), "traces");
  assert.deepEqual(ok, []);
}));

test("workspace root: a refused realpath of the project dir is an error, not the lexical path", withDir((dir) => {
  const proj = path.join(dir, "proj");
  fs.mkdirSync(path.join(dir, ".git"));
  fs.mkdirSync(proj);
  const ctx = ctxOf(doubleRoot(dir, proj), dir);
  assert.throws(() => workspaceRoot(ctx, proj), (e: unknown) => e instanceof ConfigError && /cannot resolve the workspace root .*not valid UTF-8/.test((e as Error).message));
}));

test("workspace root: a refused .git probe is an error, not the next directory up", withDir((dir) => {
  const proj = path.join(dir, "outer", "proj");
  fs.mkdirSync(path.join(dir, ".git"));
  fs.mkdirSync(proj, { recursive: true });
  const ctx = ctxOf(doubleRoot(dir, path.join(dir, "outer", ".git"), { lexists: true }), dir);
  assert.throws(() => workspaceRoot(ctx, proj), ConfigError);
  assert.equal(workspaceRoot(ctxOf(createFileRoot(dir, { cwd: dir }), dir), proj), dir, "without the refusal the walk finds the outer .git");
}));

test("main: a refused workspace root ends with exit 2 and the reason", withDir(async (dir) => {
  const proj = path.join(dir, "proj");
  fs.mkdirSync(path.join(dir, "agent"), { recursive: true });
  fs.mkdirSync(proj);
  const pkg = path.join(dir, "pkg", "config");
  fs.mkdirSync(pkg, { recursive: true });
  for (const f of ["foreman.defaults.json", "foreman.schema.json"]) fs.copyFileSync(path.join(import.meta.dirname, "..", "..", "..", "config", f), path.join(pkg, f));
  const io = { spawn: async () => { throw new Error("spawn"); }, fs: doubleRoot(dir, proj), now: () => 0, stdin: "", env: { PI_CODING_AGENT_DIR: path.join(dir, "agent") }, cwd: dir, fetch: async () => { throw new Error("fetch"); } };
  fs.writeFileSync(path.join(proj, "p.json"), JSON.stringify({ ceremony: { scratchDir: "s" } }));
  const r = await runConfigWith(["merged", "--json", "--project-dir", proj, "--trusted-project"], io, { root: path.join(dir, "pkg") });
  assert.equal(r.exit, 2, r.stderr);
  assert.match(r.stderr, /cannot resolve the workspace root/);
}));

test("a real symlink with a non-UTF-8 target (where the OS allows such names): the scratchDir is rejected", withDir((dir) => {
  const target = Buffer.concat([Buffer.from(path.join(dir, "t")), Buffer.from([0xff, 0xfe])]);
  fs.mkdirSync(path.join(dir, ".git"));
  try {
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(dir, "scratch"));
  } catch {
    return; // APFS and others refuse non-UTF-8 names: the double tests above cover the callers
  }
  const ctx = ctxOf(createFileRoot(dir, { cwd: dir }), dir);
  assert.equal(scratchDirEscape(ctx, "scratch", dir), ESCAPE);
}));

test("an 8.3 short spelling of the root: a refused link below it is still inside the root (null), a path outside is not", () => {
  // The root is the long name (realpathSync.native); the caller's path spells a parent with its short name. The double resolves the short parent to the long one
  // and refuses the link itself, like the real root on Windows.
  const base = path.resolve(path.sep, "pf-short");
  const longRoot = path.join(base, "runneradmin", "work");
  const shortRoot = path.join(base, "RUNNER~1", "work");
  const link = path.join(shortRoot, "scratch");
  const root = {
    root: longRoot,
    realpath(p: string): string {
      const abs = path.resolve(p);
      if (abs === link) throw REFUSE(p);
      if (abs === shortRoot || abs.startsWith(shortRoot + path.sep)) return path.join(longRoot, abs.slice(shortRoot.length));
      if (abs === longRoot || abs.startsWith(longRoot + path.sep)) return abs;
      throw new Error(`file access outside the sandbox: ${p}`);
    },
  } as unknown as FileRoot;
  assert.equal(inFileRoot(root, link), true, "the short spelling is inside the long root");
  assert.equal(realpathStrictP(root, link, (p) => path.resolve(p)), null, "the refusal is reported as a refusal, so each caller takes the stricter outcome");
  assert.equal(inFileRoot(root, path.join(base, "other", "x")), false);
  assert.equal(realpathStrictP(root, path.join(base, "other", "x"), (p) => path.resolve(p)), path.join(base, "other", "x"));
});
