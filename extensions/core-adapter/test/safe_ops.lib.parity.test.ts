// Live parity of the helpers of safe_ops.py that other modules import (step 09 of the ts move): redaction, path rules, config, nested checkouts. The Windows forms of
// the path rules run against Python's `ntpath` on every system.
import assert from "node:assert/strict";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import type { D, V } from "../configvalue.ts";
import { readPrefix } from "../fsroot-compat.ts";
import { createFileRoot, hostPathEnv, type PortIo } from "../paritykit.ts";
import { fnmatch } from "../protectedmatch.ts";
import { PyUncaught } from "../pytext.ts";
import { cleanPath, cleanPathText, disposableArchiveReport } from "../safeops-archive.ts";
import { commonpath, hasGitComponent, isInside, isLink, norm, opsConfig, Precondition, redact, relpath, withGitContext } from "../safeops-core.ts";
import { configValue, gitDirsAbove, gitfileTarget, listGitlinks, nestedCheckout, readText, treeRootOf } from "../safeops-nested.ts";
import { argN, readArgs } from "../safeops-read.ts";
import { type Call, sameCalls, type Table } from "./_pylib.ts";
import { realIo } from "./_safeops.ts";
import { buildSubmoduleRig } from "./_submodules.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const win = process.platform === "win32";

/** A Precondition as the driver prints it: the name of its class. */
const raising = <T>(fn: () => T): T => {
  try {
    return fn();
  } catch (e) {
    throw e instanceof Precondition ? new PyUncaught("Precondition", e.name) : e;
  }
};
const s = (v: unknown): string => v as string;

const TABLE: Table = {
  redact: (_io, text) => redact(s(text)),
  clean_path: (_io, p) => cleanPath(s(p)),
  clean_path_text: (_io, p) => cleanPathText(s(p)),
  disposable_archive_report: (_io, names) => {
    const r = disposableArchiveReport(names as string[]);
    return r.leftOutDisposable ? new Map<string, V>([["leftOutDisposable", r.leftOutDisposable], ["leftOutDisposableMore", BigInt(r.leftOutDisposableMore!)]]) : new Map();
  },
  has_git_component: (_io, p) => hasGitComponent(s(p)),
  norm: (io, p) => norm(io, s(p)),
  is_inside: (io, root, p, equal) => isInside(io, s(root), s(p), equal as boolean | undefined),
  is_link: (io, p) => isLink(io, s(p)),
  ops_config: (_io, cfg) => {
    const c = opsConfig(cfg);
    return new Map<string, V>([["copyMaxBytes", c.copyMaxBytes], ["worktreeDisposable", c.worktreeDisposable], ["baseBranch", c.baseBranch]]);
  },
  arg_n: (_io, args) => raising(() => argN(args as D)),
  read_args: (_io, req, allowed) => raising(() => readArgs(req as D, allowed as string[])),
  _read: (io, p) => readText(io, s(p)),
  gitfile_target: (io, p) => gitfileTarget(io, s(p)),
  config_value: (io, p, section, key) => configValue(io, s(p), s(section), s(key)),
  // these walk up over the case folder, so they get the file root of a real run
  git_dirs_above: (io, p) => {
    const d = gitDirsAbove(realIo(io), s(p));
    return d && [d.top, d.gitDir, d.common];
  },
  nested_checkout: (io, root, c) => nestedCheckout(realIo(io), s(root), s(c)),
  tree_root_of: (io, cwd, ceiling) => treeRootOf(realIo(io), s(cwd), ceiling as string | null),
  list_gitlinks: async (io: PortIo, cwd) => {
    try {
      return await withGitContext(realIo(io), {}, async (ctx) => [...(await listGitlinks(ctx, s(cwd)))]);
    } catch (e) {
      throw e instanceof Precondition ? new PyUncaught("Precondition", e.name) : e;
    }
  },
};
const values = async (...args: Parameters<typeof sameCalls>): Promise<unknown[] | undefined> => (await sameCalls(...args))?.[0]!.answers.map((a) => a.value ?? a.exception ?? null);

test("redact: tokens, URL credentials, and the letters before `://`", async (t) => {
  const key = "A".repeat(16);
  const texts = [
    `https://user:pw@host/x`, "ü_ß+ssh.x-1://geheim@h", "://x@y", "a://b/c@d", "a://b c@d", "a://b\u2028c@d", "a://b\x1fc@d", "a://b\ufeffc@d", "a://😀@d", "a://@d", "x://a@b@c", "²a://b@c", "٣://b@c", "̈a://b@c",
    `ghp_${key}`, `xghp_${key}`, `üghp_${key}`, `-ghp_${key}`, `ghp_${"A".repeat(15)}`, `xoxb-${key} xoxe.${key} xoxe-${key} xoxe_${key}`, `sk-ant-${key}-_ glpat-${key} npm_${key} github_pat_${key}`,
    `AKIA${key}`, `AKIA${key}Z`, `1AKIA${key}`, `aAKIA${key}b`, "AKIA٣٣٣٣٣٣٣٣٣٣٣٣٣٣٣٣", "nothing", "",
  ];
  const got = await values(t, "safe_ops", TABLE, texts.map((x): Call => ["redact", x]));
  if (got) assert.equal(got[0], "https://***@host/x");
});

test("full display paths and bounded disposable archive reports match Python", async (t) => {
  const long = `${"📝".repeat(128)}\n\u202e\udce9`;
  const names = ["a\t\rb", long, "n\u061c", "fourth", "fifth"];
  const got = await values(t, "safe_ops", TABLE, [["clean_path_text", long], ["clean_path", long], ...[[], names.slice(0, 1), names.slice(0, 3), names].map((p): Call => ["disposable_archive_report", p])]);
  if (got) assert.deepEqual(got, [
    `${"📝".repeat(128)}???`, `${"📝".repeat(117)}...`, {},
    { leftOutDisposable: ["a??b"], leftOutDisposableMore: 0 },
    { leftOutDisposable: ["a??b", `${"📝".repeat(117)}...`, "n?"], leftOutDisposableMore: 0 },
    { leftOutDisposable: ["a??b", `${"📝".repeat(117)}...`, "n?"], leftOutDisposableMore: 2 },
  ]);
});

test("bounded reads fill short reads only up to the limit, including through a checked link", (t) => {
  const tmp = fs.realpathSync.native(mkTestTmp("pf-read-prefix-"));
  t.after(() => rmTestTmp(tmp));
  const based = path.join(tmp, "root");
  const nested = path.join(based, "nested");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "note"), "123456789");
  fs.symlinkSync(nested, path.join(based, "inside"), win ? "junction" : "dir");
  fs.symlinkSync(tmp, path.join(based, "outside"), win ? "junction" : "dir");
  const root = createFileRoot(based);
  assert.throws(() => readPrefix(root, "outside/note", 8), /outside the sandbox/);
  const real = nodeFs.readSync;
  let calls = 0;
  const short = (fd: number, buf: Buffer, offset: number, size: number, position: number | null): number => {
    calls++;
    return real(fd, buf, offset, Math.min(3, size), position);
  };
  Object.assign(nodeFs, { readSync: short });
  syncBuiltinESMExports();
  try {
    assert.equal(readPrefix(root, "inside/note", 8).toString(), "12345678");
    assert.equal(calls, 3);
    assert.equal(readPrefix(root, "inside/note", 9).toString(), "123456789");
    assert.equal(readPrefix(root, "inside/note", 10).toString(), "123456789");
  } finally {
    Object.assign(nodeFs, { readSync: real });
    syncBuiltinESMExports();
  }
});

test("path rules: norm, is_inside and .git parts", async (t) => {
  const calls: Call[] = [];
  for (const p of ["a/.git/b", "a\\.git", ".GIT", ".git2", "a/x.git", "", "//.git", "a/.git "]) calls.push(["has_git_component", p]);
  for (const p of ["a", "a/../b", "A/ü", "./", "", "/x/../y", "//x", "a//b"]) calls.push(["norm", p]);
  for (const [r, p] of [["a", "a/b"], ["a", "ab"], ["a", "a"], ["a", "a/../b"], ["A", "a/b"], ["/", "/a"], ["a", "."], ["a/b", "a"], ["Ä", "ä/x"], ["//x", "/x/y"]]) calls.push(["is_inside", r, p], ["is_inside", r, p, true]);
  await sameCalls(t, "safe_ops", TABLE, calls);
});

test("relpath and commonpath on Windows and POSIX paths", async (t) => {
  const table = (platform: string): Table => ({
    relpath: (io, p, start) => relpath(io, s(p), s(start), platform),
    commonpath: (_io, both) => {
      const c = commonpath((both as string[])[0]!, (both as string[])[1]!, platform);
      if (c === null) throw new PyUncaught("ValueError", "no common path");
      return c;
    },
  });
  const calls = (pairs: string[][], rel = true): Call[] => pairs.flatMap(([a, b]): Call[] => [["commonpath", [a, b]], ...(rel ? [["relpath", a, b] as Call] : [])]);
  await sameCalls(t, "ntpath", table("win32"), calls([
    ["C:\\a\\b", "C:\\a"], ["C:\\a", "D:\\a"], ["C:/A/b", "c:\\a\\c"], ["C:\\", "C:\\a"], ["\\\\srv\\share\\a", "\\\\SRV\\share\\b"], ["\\\\srv\\share\\a", "C:\\a"], ["C:\\a\\.\\b", "C:\\a\\b\\c"], ["C:\\Ü\\x", "C:\\ü\\y"],
  ]));
  await sameCalls(t, "ntpath", table("win32"), calls([["C:a", "C:\\a"], ["a\\b", "a\\c"], ["\\a", "C:\\a"], ["a", "b"]], false));
  if (!win) await sameCalls(t, "posixpath", table("linux"), calls([["/a/b", "/a"], ["/a", "/b/c"], ["/", "/a"], ["/a/b", "/a/bc"], ["//a", "/a/b"], ["a/b", "a"], ["a/./b", "a//b/c"]]));
  if (!win) await sameCalls(t, "posixpath", table("linux"), calls([["a", "/a"]], false));
});

test("fnmatchcase: the matcher for the parts of an ignored path", async (t) => {
  const names = ["a", "A", "ab", "a.b", ".coverage.x", "x.egg-info", "a\nb", "a\n", "ü", "😀", "[a]", "a-b", "", "a*"];
  const patterns = ["a", "*", "?", "??", "*.egg-info", ".coverage.*", "[a-c]", "[!a]*", "[]a]*", "[z-a]", "[", "[a", "a[-]b", "a\\*", "a.b", ""];
  await sameCalls(t, "fnmatch", { fnmatchcase: (_io, name, pattern) => fnmatch(s(name), s(pattern)) }, patterns.flatMap((p) => names.map((n): Call => ["fnmatchcase", n, p])));
});

test("ops_config, arg_n and read_args", async (t) => {
  const configs = [
    null, [], "x", {}, { copyMaxBytes: 0 }, { copyMaxBytes: -1 }, { copyMaxBytes: true }, { copyMaxBytes: 1.5 }, { copyMaxBytes: "5" }, { copyMaxBytes: 7, worktreeDisposable: [] }, { worktreeDisposable: ["a", 1] },
    { worktreeDisposable: "a" }, { baseBranch: " \u2003" }, { baseBranch: " x " }, { baseBranch: "\ufeff" }, { baseBranch: 3 }, { safety: { ops: { baseBranch: "m" } }, baseBranch: "n" }, { safety: {}, baseBranch: "n" }, { safety: { ops: [] }, baseBranch: "n" },
  ];
  const requests = [{}, { args: null }, { args: {} }, { args: [] }, { args: 0 }, { args: "" }, { args: { n: 1 } }, { args: { x: 1 } }, { args: { n: 1, "": 1 } }];
  await sameCalls(t, "safe_ops", TABLE, [
    ...configs.map((c): Call => ["ops_config", c]), ...[{}, { n: 1 }, { n: 200 }, { n: 201 }, { n: false }, { n: null }, { n: "1" }].map((a): Call => ["arg_n", a]), ...requests.map((r): Call => ["read_args", r, ["n"]]),
  ]);
});

test("git files: text, `gitdir:` lines and config values", async (t) => {
  const raw: Record<string, string> = {
    bom: "\xef\xbb\xbfgitdir: a\n", bad: "gitdir: a\xff\xe2\x82b\n", crlf: "x\r\ngitdir:  sub/../b \r\ngitdir: c", cr: "x\rgitdir: d\r", blank: "gitdir:   ", next: "gitdir:\n\n  e\n", late: " gitdir: f", u2028: "gitdir: a\xe2\x80\xa8b\n", zero: "gitdir: a\0b\n", empty: "",
    config: '[core]\n\tworktree = a ; note\n[Core "x"]\nworktree = no\n[ CORE ]\n WorkTree="q ; r"\nworktree\n[other] worktree = z\nworktree = y\n', quoted: '[core]\nworktree = "\n', ctl: "[core]\x0cworktree = a\x1cworktree=b\x85", hash: "[core]\nworktree = a#b # c # d\nworktree-x = 1\n",
    header: '[core"x"]\nworktree=1\n[core]x\nworktree=2\n[co re]\nworktree=3\n',
  };
  const names = [...Object.keys(raw), "missing", "folder"];
  const got = await values(t, "safe_ops", TABLE, names.flatMap((n): Call[] => [["_read", n], ["gitfile_target", n], ["gitfile_target", `folder/../${n}`], ["config_value", n, "core", "worktree"]]), { // the value `"q ; r"` is cut at the ` ;`: Python reads no quotes
    setup: ({ cwd }) => {
      fs.mkdirSync(path.join(cwd, "folder"));
      for (const [n, text] of Object.entries(raw)) fs.writeFileSync(path.join(cwd, n), Buffer.from(text, "latin1"));
    },
  });
  if (got) assert.equal(got[names.indexOf("config") * 4 + 3], '"q');
});

test("nested checkouts, tree root and gitlinks of a real submodule rig", { timeout: 120_000 }, async (t) => {
  const tree = "super.worktrees/round";
  const places = ["super", "super/libs/a", "super/b", tree, `${tree}/libs/a`, `${tree}/b`, `${tree}/libs/a/vendor/foreign`, `${tree}/forged`, `${tree}/stray`, `${tree}/stray/inner`, `${tree}/libs`, `${tree}/broken`, "src/a", ".", "nope", ...(win ? [] : ["link", "link/libs/a", "link/forged"])];
  const got = await values(t, "safe_ops", TABLE, [
    ...places.map((p): Call => ["nested_checkout", tree, p]), ...places.map((p): Call => ["nested_checkout", "super", p]), ["nested_checkout", "super/libs/a", `${tree}/libs/a`], ["nested_checkout", `${tree}/libs`, `${tree}/libs/a`],
    ...places.map((p): Call => ["git_dirs_above", p]), ["git_dirs_above", `super/${"d/".repeat(63)}d`], ["git_dirs_above", `super/${"d/".repeat(62)}d`], // 64 folders are looked at, there or not
    ...places.flatMap((p): Call[] => [["tree_root_of", p, null], ["tree_root_of", p, "."], ["tree_root_of", p, tree], ["tree_root_of", p, `${tree}/libs`]]),
    ...[tree, "super", "src/a", "nope-git"].map((p): Call => ["list_gitlinks", p]),
  ], {
    env: hostPathEnv(), timeoutMs: 120_000,
    setup: ({ cwd }) => {
      buildSubmoduleRig(cwd);
      fs.mkdirSync(path.join(cwd, "nope-git"));
      fs.mkdirSync(path.join(cwd, tree, "broken"));
      fs.writeFileSync(path.join(cwd, tree, "broken", ".git"), "gitdir: nowhere\n");
      if (!win) fs.symlinkSync(path.join(cwd, tree), path.join(cwd, "link"));
    },
  });
  if (!got) return;
  assert.deepEqual(places.filter((_p, i) => got[i] === true).filter((p) => !p.startsWith("link")), [`${tree}/libs/a`, `${tree}/b`]);
  assert.deepEqual(got.slice(-4), [["b", "libs/a"], ["b", "libs/a"], [], "Precondition"]);
});

test("a link is told from its target", { skip: win && "symlinks need a privilege on Windows" }, async (t) => {
  const got = await values(t, "safe_ops", TABLE, ["file", "folder", "to-file", "to-folder", "dangling", "missing", "a\0b", "a\ud800"].map((p): Call => ["is_link", p]), {
    setup: ({ cwd }) => {
      fs.writeFileSync(path.join(cwd, "file"), "");
      fs.mkdirSync(path.join(cwd, "folder"));
      for (const [name, target] of [["to-file", "file"], ["to-folder", "folder"], ["dangling", "nowhere"]]) fs.symlinkSync(target!, path.join(cwd, name!));
    },
  });
  if (got) assert.deepEqual(got.slice(0, 6), [false, false, true, true, true, false]);
});
