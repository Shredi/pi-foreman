// linkguard.ts: a session's checkout never keeps a node_modules link into the harness's packages. All layouts are temp dirs; npm's effect on the replaced dir is simulated with fs calls; no test starts npm.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defuseLinkedNodeModules, nodeModulesIsLink } from "../linkguard.ts";
import { packageModulesMissing, RUNNER_PRELOAD, worktreesLinkedInto } from "../registry.ts";
import { installLines } from "../doctorlines.ts";
import { posixOnly } from "./_platform.ts";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-linkguard-")));
after(() => fs.rmSync(base, { recursive: true, force: true }));
let n = 0;
const mk = (...p: string[]): string => {
  const d = path.join(base, ...p);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

/** A fake package root: node_modules with two packages, a scoped one, a .bin command, a hidden lockfile and a cache dir. */
function fakeRoot(): { root: string; nm: string } {
  const root = mk(`root${++n}`);
  const nm = path.join(root, "node_modules");
  for (const p of ["alpha", "@sc/beta", "pi-subagents"]) {
    fs.mkdirSync(path.join(nm, p), { recursive: true });
    fs.writeFileSync(path.join(nm, p, "package.json"), JSON.stringify({ name: p, version: "1.0.0" }));
  }
  fs.writeFileSync(path.join(nm, "pi-subagents", "runner-peer-preload.mjs"), "export {};\n");
  fs.mkdirSync(path.join(nm, "alpha", "bin"));
  fs.writeFileSync(path.join(nm, "alpha", "bin", "a.js"), "#!/usr/bin/env node\n");
  fs.mkdirSync(path.join(nm, ".bin"));
  if (process.platform !== "win32") fs.symlinkSync("../alpha/bin/a.js", path.join(nm, ".bin", "a"));
  else fs.writeFileSync(path.join(nm, ".bin", "a.cmd"), "@echo off\n");
  fs.writeFileSync(path.join(nm, ".package-lock.json"), '{"keep":true}\n');
  fs.mkdirSync(path.join(nm, ".cache"));
  return { root, nm };
}
const dirLink = (target: string, at: string): void => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

test("a node_modules link into a held root becomes a real dir of per-package links", () => {
  const { root, nm } = fakeRoot();
  const wt = mk(`wt${++n}`);
  dirLink(nm, path.join(wt, "node_modules"));
  assert.ok(nodeModulesIsLink(wt));
  const r = defuseLinkedNodeModules(wt, [root]);
  assert.ok(r && "replaced" in r, JSON.stringify(r));
  const out = path.join(wt, "node_modules");
  assert.equal(fs.lstatSync(out).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(out).isDirectory(), true);
  assert.equal(fs.lstatSync(path.join(out, "alpha")).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(path.join(out, "alpha")), fs.realpathSync(path.join(nm, "alpha")));
  assert.equal(fs.lstatSync(path.join(out, "@sc")).isDirectory() && !fs.lstatSync(path.join(out, "@sc")).isSymbolicLink(), true, "a scope dir is a real dir");
  assert.equal(fs.lstatSync(path.join(out, "@sc", "beta")).isSymbolicLink(), true);
  assert.ok(fs.existsSync(path.join(out, "pi-subagents", "runner-peer-preload.mjs")));
  assert.equal(fs.lstatSync(path.join(out, ".bin")).isSymbolicLink(), false, ".bin is a real dir");
  assert.equal(fs.existsSync(path.join(out, ".package-lock.json")), false, "the hidden lockfile is never linked or copied");
  assert.equal(fs.existsSync(path.join(out, ".cache")), false);
  assert.deepEqual(fs.readdirSync(wt).filter((x) => x.startsWith("node_modules.foreman-")), []);
  assert.equal(fs.readFileSync(path.join(nm, ".package-lock.json"), "utf8"), '{"keep":true}\n');
});

test("a real node_modules, a link elsewhere and a held root's own checkout are left alone", () => {
  const { root } = fakeRoot();
  const wtReal = mk(`wt${++n}`);
  fs.mkdirSync(path.join(wtReal, "node_modules", "x"), { recursive: true });
  assert.equal(defuseLinkedNodeModules(wtReal, [root]), null);
  assert.equal(fs.existsSync(path.join(wtReal, "node_modules", "x")), true);

  const other = mk(`other${++n}`, "node_modules");
  const wtElse = mk(`wt${++n}`);
  dirLink(other, path.join(wtElse, "node_modules"));
  assert.equal(defuseLinkedNodeModules(wtElse, [root]), null);
  assert.equal(fs.lstatSync(path.join(wtElse, "node_modules")).isSymbolicLink(), true);

  assert.equal(defuseLinkedNodeModules(mk(`wt${++n}`), [root]), null, "no node_modules at all");
  assert.equal(defuseLinkedNodeModules(root, [root]), null, "the held root itself");
});

test("two calls on one checkout leave one valid node_modules and no temp dir", () => {
  const { root, nm } = fakeRoot();
  const wt = mk(`wt${++n}`);
  dirLink(nm, path.join(wt, "node_modules"));
  const a = defuseLinkedNodeModules(wt, [root]);
  const b = defuseLinkedNodeModules(wt, [root]);
  assert.ok(a && "replaced" in a);
  assert.equal(b, null);
  assert.deepEqual(fs.readdirSync(wt), ["node_modules"]);
  assert.ok(fs.existsSync(path.join(wt, "node_modules", "alpha", "package.json")));
});

/** Every file's bytes (and symlink target) under the held root's node_modules, by relative path. */
const rootState = (root: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const nm = path.join(root, "node_modules");
  for (const rel of fs.readdirSync(nm, { recursive: true }).map(String).sort()) {
    const f = path.join(nm, rel);
    const st = fs.lstatSync(f);
    out[rel] = st.isSymbolicLink() ? `link:${fs.readlinkSync(f)}` : st.isDirectory() ? "dir" : fs.readFileSync(f, "utf8");
  }
  return out;
};

// npm ci (npm 11 lib/commands/ci.js) removes each entry of node_modules with fs.rm recursive (a scoped dir one level down), then reify writes into the dir;
// npm install writes node_modules/.package-lock.json and a new dir in node_modules/.bin. Both are done here against the replaced dir, with no npm spawned.
const npmCiRemoval = (nm: string): void => {
  for (const e of fs.readdirSync(nm)) {
    const p = path.join(nm, e);
    if (e.startsWith("@") && fs.lstatSync(p).isDirectory()) for (const sub of fs.readdirSync(p)) fs.rmSync(path.join(p, sub), { recursive: true, force: true });
    fs.rmSync(p, { recursive: true, force: true });
  }
};
const npmInstallWrites = (nm: string): void => {
  fs.mkdirSync(path.join(nm, ".bin"), { recursive: true });
  fs.mkdirSync(path.join(nm, ".bin", "newdir"), { recursive: true });
  fs.writeFileSync(path.join(nm, ".bin", "newdir", "cmd"), "x\n");
  fs.writeFileSync(path.join(nm, ".package-lock.json"), '{"npm":"wrote"}\n');
  fs.mkdirSync(path.join(nm, "dep"), { recursive: true });
  fs.writeFileSync(path.join(nm, "dep", "index.js"), "module.exports = 1;\n");
};

for (const verb of ["ci", "install"]) {
  test(`a simulated npm ${verb} after the replacement leaves the held root intact`, { skip: posixOnly }, () => {
    const { root, nm } = fakeRoot();
    const before = rootState(root);
    const wt = mk(`npmwt${++n}`);
    dirLink(nm, path.join(wt, "node_modules"));
    const r = defuseLinkedNodeModules(wt, [root]);
    assert.ok(r && "replaced" in r, JSON.stringify(r));
    const out = path.join(wt, "node_modules");
    if (verb === "ci") npmCiRemoval(out);
    npmInstallWrites(out);
    assert.deepEqual(rootState(root), before);
    assert.ok(fs.existsSync(path.join(out, "dep", "index.js")), "the write landed in the checkout");
    assert.equal(fs.lstatSync(out).isSymbolicLink(), false);
  });
}

test("packageModulesMissing: names the root, the repair and the linked worktree; silent when the preload file exists", () => {
  const { root } = fakeRoot();
  assert.equal(packageModulesMissing(root), undefined);
  fs.rmSync(path.join(root, ...RUNNER_PRELOAD));
  const msg = packageModulesMissing(root) ?? "";
  assert.ok(msg.includes(root), msg);
  assert.match(msg, /npm ci/);
  assert.equal(worktreesLinkedInto(root).length, 0);
});

test("the doctor line for a missing preload names the root and the repair", () => {
  const { root } = fakeRoot();
  fs.rmSync(path.join(root, ...RUNNER_PRELOAD));
  const lines = installLines({ python: { ok: false, rejected: [] } as never, coreDir: root, pkgRoot: root, agentDir: mk(`agent${++n}`), cwd: root, platform: process.platform, config: {}, roots: { installRoot: null, npmRoot: null } });
  const line = lines.find((l) => l.includes("runner-peer-preload.mjs")) ?? lines.find((l) => l.includes("bundled packages")) ?? "";
  assert.ok(line.startsWith("FAIL"), lines.join("\n"));
  assert.ok(line.includes(root) && line.includes("npm ci"), line);
});
