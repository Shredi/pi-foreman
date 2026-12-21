// linkguard.ts: a session's checkout never keeps a node_modules link into the harness's packages. All layouts are temp dirs; npm's effect on the replaced dir is simulated with fs calls; no test starts npm.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsMod from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { defuseLinkedNodeModules, nodeModulesIsLink } from "../linkguard.ts";
import { packageModulesMissing, RUNNER_PRELOAD, worktreesLinkedInto } from "../registry.ts";
import { installLines } from "../doctorlines.ts";
import { posixOnly } from "./_platform.ts";
import { npmCiReason } from "../../../setup.mjs";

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
  const record = path.join(nm, ".package-lock.json");
  fs.writeFileSync(record, '{"keep":true}\n');
  const old = Math.floor(Date.now() / 1000) - 86_400;
  fs.utimesSync(record, old, old);
  fs.mkdirSync(path.join(nm, ".cache"));
  return { root, nm };
}
const dirLink = (target: string, at: string): void => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

test("a node_modules link into a held root becomes a real dir of per-package links", () => {
  const { root, nm } = fakeRoot();
  const wt = mk(`wt${++n}`);
  fs.writeFileSync(path.join(wt, "package-lock.json"), "{}");
  dirLink(nm, path.join(wt, "node_modules"));
  assert.ok(nodeModulesIsLink(wt));
  const r = defuseLinkedNodeModules(wt, [root]);
  assert.ok(r && "replaced" in r, JSON.stringify(r));
  const out = path.join(wt, "node_modules");
  assert.equal(fs.lstatSync(out).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(out).isDirectory(), true);
  assert.equal(fs.lstatSync(path.join(out, "alpha")).isSymbolicLink(), true);
  // native: the JS realpath keeps a Windows 8.3 temp name (RUNNER~1) that a resolved link expands
  assert.equal(fs.realpathSync.native(path.join(out, "alpha")), fs.realpathSync.native(path.join(nm, "alpha")));
  assert.equal(fs.lstatSync(path.join(out, "@sc")).isDirectory() && !fs.lstatSync(path.join(out, "@sc")).isSymbolicLink(), true, "a scope dir is a real dir");
  assert.equal(fs.lstatSync(path.join(out, "@sc", "beta")).isSymbolicLink(), true);
  assert.ok(fs.existsSync(path.join(out, "pi-subagents", "runner-peer-preload.mjs")));
  assert.equal(fs.lstatSync(path.join(out, ".bin")).isSymbolicLink(), false, ".bin is a real dir");
  const record = path.join(out, ".package-lock.json");
  assert.equal(npmCiReason(wt), "stale", "the mirror must not make an old install look fresh or missing");
  const stat = fs.lstatSync(record);
  assert.ok(stat.isFile(), "the install record is a real file, not a link");
  assert.equal(stat.mtimeMs, fs.statSync(path.join(nm, ".package-lock.json")).mtimeMs);
  assert.equal(fs.readFileSync(record, "utf8"), '{"keep":true}\n');
  assert.equal(fs.existsSync(path.join(out, ".cache")), false);
  assert.deepEqual(fs.readdirSync(wt).filter((x) => x.startsWith("node_modules.foreman-")), []);
  assert.equal(fs.readFileSync(path.join(nm, ".package-lock.json"), "utf8"), '{"keep":true}\n');
});

test("mirroring an install without a record leaves the record missing", () => {
  const { root, nm } = fakeRoot();
  fs.unlinkSync(path.join(nm, ".package-lock.json"));
  const wt = mk(`wt${++n}`);
  dirLink(nm, path.join(wt, "node_modules"));
  const r = defuseLinkedNodeModules(wt, [root]);
  assert.ok(r && "replaced" in r, JSON.stringify(r));
  assert.equal(fs.existsSync(path.join(wt, "node_modules", ".package-lock.json")), false);
});

for (const stage of ["listing", "copying", "timestamping"] as const) {
  test(`a record that disappears during ${stage} is skipped without leaving node_modules linked`, (t) => {
    const { root, nm } = fakeRoot();
    const wt = mk(`wt${++n}`);
    const out = path.join(wt, "node_modules");
    dirLink(nm, out);
    const src = path.join(fs.realpathSync.native(nm), ".package-lock.json");
    const method = ({ listing: "readdirSync", copying: "copyFileSync", timestamping: "utimesSync" } as const)[stage];
    const original = fsMod[method];
    let removed = false;
    t.mock.method(fsMod, method, (...args: unknown[]) => {
      const p = String(args[0]);
      if (stage === "listing" && p === path.dirname(src) && !removed) {
        const entries: unknown = Reflect.apply(original, fsMod, args);
        fs.unlinkSync(src);
        removed = true;
        return entries;
      }
      if ((stage === "copying" && p === src) || (stage === "timestamping" && path.basename(p) === path.basename(src))) {
        fs.unlinkSync(p);
        removed = true;
      }
      return Reflect.apply(original, fsMod, args);
    });
    syncBuiltinESMExports();
    try {
      const r = defuseLinkedNodeModules(wt, [root]);
      assert.ok(removed, `record removed during ${stage}`);
      assert.ok(r && "replaced" in r, JSON.stringify(r));
      assert.ok(fs.lstatSync(out).isDirectory(), "node_modules is a real directory");
      assert.ok(fs.existsSync(path.join(out, "alpha", "package.json")));
      assert.equal(fs.existsSync(path.join(out, ".package-lock.json")), false);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test("an unreadable install record is skipped and the other packages are linked", (t) => {
  const { root, nm } = fakeRoot();
  const wt = mk(`wt${++n}`);
  const out = path.join(wt, "node_modules");
  const src = path.join(fs.realpathSync.native(nm), ".package-lock.json");
  dirLink(nm, out);
  const win = process.platform === "win32";
  if (!win) fs.chmodSync(src, 0);
  try {
    // Windows (and privileged POSIX users) can still read a mode-000 file.
    let needsStub = win;
    if (!win) {
      try {
        fs.accessSync(src, fs.constants.R_OK);
        needsStub = true;
      } catch (e) {
        assert.equal((e as NodeJS.ErrnoException).code, "EACCES");
      }
    }
    if (needsStub) {
      const copy = fsMod.copyFileSync;
      t.mock.method(fsMod, "copyFileSync", (from: fs.PathLike, to: fs.PathLike, mode?: number) => {
        if (from === src) throw Object.assign(new Error("unreadable install record"), { code: "EACCES" });
        copy(from, to, mode);
      });
      syncBuiltinESMExports();
    }
    const r = defuseLinkedNodeModules(wt, [root]);
    assert.ok(r && "replaced" in r, JSON.stringify(r));
    assert.ok(fs.lstatSync(out).isDirectory(), "node_modules is a real directory");
    assert.equal(fs.existsSync(path.join(out, ".package-lock.json")), false);
    for (const pkg of ["alpha", "@sc/beta", "pi-subagents"]) assert.ok(fs.lstatSync(path.join(out, pkg)).isSymbolicLink(), pkg);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (!win) fs.chmodSync(src, 0o600);
  }
});

for (const [label, method, relative, code, skipEntry] of [
  ["temp mkdir", "mkdirSync", "", "EEXIST"],
  ["source listing", "readdirSync", ".", "ENOENT"],
  ["record stat", "statSync", ".package-lock.json", "EACCES", true],
  ["record timestamp", "utimesSync", ".package-lock.json", "EPERM", true],
  ["package stat", "statSync", "alpha", "EACCES", true],
  ["package symlink loop", "statSync", "alpha", "ELOOP", true],
  ["package link", "symlinkSync", "alpha", "ENOENT"],
  ["scope stat", "statSync", "@sc", "EACCES", true],
  ["scope mkdir", "mkdirSync", "@sc", "ENOENT"],
  ["scope listing", "readdirSync", "@sc", "ENOENT"],
  ["scoped package stat", "statSync", "@sc/beta", "EACCES", true],
  ["scoped package link", "symlinkSync", "@sc/beta", "ENOENT"],
  [".bin stat", "statSync", ".bin", "EACCES", true],
  [".bin mkdir", "mkdirSync", ".bin", "ENOENT"],
  [".bin listing", "readdirSync", ".bin", "ENOENT"],
  [".bin entry", process.platform === "win32" ? "copyFileSync" : "symlinkSync", process.platform === "win32" ? ".bin/a.cmd" : ".bin/a", "ENOENT"],
  ["checkout recheck", "lstatSync", "", "ENOENT"],
  ["readlink", "readlinkSync", "", "ENOENT"],
  ["unlink", "unlinkSync", "", "ENOENT"],
  ["final rename with a missing path", "renameSync", "", "ENOENT"],
  ["final rename with a competing link", "renameSync", "", "EEXIST"],
] as const) {
  test(`a failed ${label} ${skipEntry ? "skips that entry and replaces the link" : "reports an error instead of silently leaving a link"}`, (t) => {
    const { root, nm } = fakeRoot();
    const wt = mk(`wt${++n}`);
    const out = path.join(wt, "node_modules");
    const tempPrefix = path.join(wt, "node_modules.foreman-");
    const src = path.join(fs.realpathSync.native(nm), relative);
    dirLink(nm, out);
    const original = fsMod[method];
    let fault = false;
    let checkoutStats = 0;
    t.mock.method(fsMod, method, (...args: unknown[]) => {
      const p = String(args[0]);
      const matches = method === "mkdirSync" ? p.startsWith(tempPrefix) && (relative ? path.basename(p) === relative : path.dirname(p) === wt)
        : method === "utimesSync" ? p.startsWith(tempPrefix) && path.basename(p) === relative
        : method === "lstatSync" ? p === out && ++checkoutStats === 2
        : method === "readlinkSync" || method === "unlinkSync" ? p === out
        : method === "renameSync" ? String(args[1]) === out
        : p === src;
      if (matches && !fault) {
        fault = true;
        if (label === "final rename with a competing link") dirLink(nm, out);
        throw Object.assign(new Error(`injected ${label} failure`), { code });
      }
      return Reflect.apply(original, fsMod, args);
    });
    syncBuiltinESMExports();
    try {
      const r = defuseLinkedNodeModules(wt, [root]);
      assert.ok(fault, `${label} was reached`);
      if (skipEntry) {
        assert.ok(r && "replaced" in r, JSON.stringify(r));
        assert.ok(fs.lstatSync(out).isDirectory(), "node_modules is a real directory");
        assert.equal(fs.existsSync(path.join(out, relative)), false, `${relative} was skipped`);
        for (const pkg of ["alpha", "@sc/beta", "pi-subagents"]) {
          if (pkg !== relative && !(relative === "@sc" && pkg === "@sc/beta")) assert.ok(fs.lstatSync(path.join(out, pkg)).isSymbolicLink(), pkg);
        }
        return;
      }
      assert.ok(r && "error" in r, JSON.stringify(r));
      assert.match(r.error, /injected .* failure/);
      assert.ok(nodeModulesIsLink(wt), "the original or competing link remains, with an error");
      if (method === "renameSync") assert.match(r.notice ?? "", /do not run npm ci or npm install/);
      if (label === "final rename with a competing link") assert.ok(r.notice?.includes(`${out} is absent`), r.notice);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test("a real directory installed by another process during the final rename counts as a replacement", (t) => {
  const { root, nm } = fakeRoot();
  const wt = mk(`wt${++n}`);
  const out = path.join(wt, "node_modules");
  dirLink(nm, out);
  t.mock.method(fsMod, "renameSync", () => {
    fs.mkdirSync(out);
    throw Object.assign(new Error("injected competing replacement"), { code: "EEXIST" });
  });
  syncBuiltinESMExports();
  try {
    assert.equal(defuseLinkedNodeModules(wt, [root]), null);
    assert.ok(fs.lstatSync(out).isDirectory());
    assert.deepEqual(fs.readdirSync(wt), ["node_modules"]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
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

/** Run `fn` with fs.renameSync failing as EPERM for the temp dir rename, and optionally fs.symlinkSync failing too (the restore). */
function withRenameFailure<T>(failSymlink: boolean, fn: () => T): T {
  const rename = fsMod.renameSync;
  const symlink = fsMod.symlinkSync;
  let armed = false;
  fsMod.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
    if (String(a).includes("node_modules.foreman-")) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    return rename(a, b);
  }) as typeof fs.renameSync;
  if (failSymlink) {
    fsMod.symlinkSync = ((t: fs.PathLike, p: fs.PathLike, ty?: string) => {
      if (armed && String(p).endsWith(`${path.sep}node_modules`)) throw Object.assign(new Error("EPERM: no link"), { code: "EPERM" });
      return symlink(t, p, ty as never);
    }) as typeof fs.symlinkSync;
  }
  syncBuiltinESMExports();
  try {
    armed = true;
    return fn();
  } finally {
    fsMod.renameSync = rename;
    fsMod.symlinkSync = symlink;
    syncBuiltinESMExports();
  }
}

test("a rename failure after the unlink puts the link back and leaves the root intact", () => {
  const { root, nm } = fakeRoot();
  const wt = mk(`wt${++n}`);
  dirLink(nm, path.join(wt, "node_modules"));
  const r = withRenameFailure(false, () => defuseLinkedNodeModules(wt, [root]));
  assert.ok(r && "error" in r && /the link is back/.test(r.notice ?? ""), JSON.stringify(r));
  assert.ok(nodeModulesIsLink(wt));
  assert.equal(fs.realpathSync(path.join(wt, "node_modules")), fs.realpathSync(nm));
  assert.ok(fs.existsSync(path.join(nm, "alpha", "package.json")));
  assert.deepEqual(fs.readdirSync(wt).filter((x) => x.startsWith("node_modules.foreman-")), []);
});

test("a rename failure and a failed restore keep the mirror and the notice names it", () => {
  const { root, nm } = fakeRoot();
  const wt = mk(`wt${++n}`);
  dirLink(nm, path.join(wt, "node_modules"));
  const r = withRenameFailure(true, () => defuseLinkedNodeModules(wt, [root]));
  assert.ok(r && "error" in r, JSON.stringify(r));
  const kept = fs.readdirSync(wt).filter((x) => x.startsWith("node_modules.foreman-"));
  assert.equal(kept.length, 1);
  assert.ok(r.notice?.includes(path.join(wt, kept[0]!)), r.notice);
  assert.ok(fs.existsSync(path.join(wt, kept[0]!, "alpha", "package.json")));
  assert.ok(fs.existsSync(path.join(nm, "alpha", "package.json")));
});
