// File root: a path step the system tells nothing about, or fails on. It may be a link to any place, so no member acts, reads or lists through it; a plain question
// answers false or null. Only "does not exist" (ENOENT, ENOTDIR) says that a step is no link; every other error stops, whatever its code. Each place in fsroot-ops.ts and paritykit.ts that turns an error of a look (lstat, stat, realpath, readlink, a listing) into an answer has its
// case here, unless fsroot-ops.test.ts or parity-kit-fsroot.test.ts has it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import { likeWindows, membersOn, mountedFake, notProven, refusedOn, rootAt, type Root } from "./_fsroot.ts";
import { attempt, inTempAsync, NotProven, tree, WIN } from "./_oskinds.ts";

const isRoot = process.getuid?.() === 0;

const QUESTIONS: Record<string, false | null> = { exists: false, isDir: false, lexists: false, isFile: false, isExecutable: false, readlink: null, statfs: null, mode: null };
const CONTENT = ["readFile", "readPrefix", "readdir", "scanNames", "mtime"];

/** POSIX makes a link with any text, as before: nothing is reached by that, and the walk judges the link when a path goes through it. */
const TEXT_ONLY = "symlink target";

/** Behind a step that cannot be looked at: a question gets its "no", content the system's error, every other member refuses. */
async function closedOn(r: Root, paths: string[], code: string, posix = false): Promise<void> {
  for (const p of paths) {
    const all = membersOn(r, p);
    for (const [name, no] of Object.entries(QUESTIONS)) assert.equal(all[name]!(), no, `${name} ${p}`);
    for (const name of CONTENT) assert.throws(() => all[name]!(), (e: NodeJS.ErrnoException) => e.code === code && !/sandbox/.test(e.message), `${name} ${p}`);
    await refusedOn(r, [p], Object.keys(all).filter((n) => !(n in QUESTIONS) && !CONTENT.includes(n) && !(posix && n === TEXT_ONLY)));
  }
}

/** root/closed with a junction to outside/ and a dangling link to outside/new. */
async function closedFolder(f: (dir: string, at: (...n: string[]) => string) => Promise<void>): Promise<void> {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const at = (...n: string[]): string => path.join(dir, "root", ...n);
    fs.mkdirSync(at("closed"), { recursive: true });
    fs.mkdirSync(path.join(dir, "beyond", "outside", "sub"), { recursive: true });
    fs.writeFileSync(at("plain"), "p");
    fs.writeFileSync(path.join(dir, "beyond", "outside", "secret"), "s");
    fs.writeFileSync(path.join(dir, "beyond", "outside", "sub", "inner"), "i");
    try {
      fs.symlinkSync(path.join(dir, "beyond", "outside"), at("closed", "junc"), WIN ? "junction" : "dir");
      fs.symlinkSync(path.join(dir, "beyond", "outside", "new"), at("closed", "dangling"), "file");
    } catch {
      throw new NotProven("no right to create a link");
    }
    await f(dir, at);
  });
}
const BEHIND = ["secret", "sub", "new"].map((n) => path.join("closed", "junc", n));
const DANGLING = path.join("closed", "dangling");
/** The members that follow the last link: on a dangling link they would make or change its target. The others take the link itself. */
const FOLLOWING = ["resolve", "realpath", "realpathRaw", "scandir", "writeFile", "remove", "remove recursive", "rename from", "rename to", "mkdir", "rmdir", "copyFile from", "copyFile to", "move from", "move to",
  "utime", "copyTimes from", "copyTimes to", "chmod", "link from", "copyStat from", "copyStat to", "writeTempExclusive", "symlink target"];

test("like Windows: a closed link in a folder that cannot be listed: nothing is written, moved, deleted, read or listed through it", { skip: WIN }, async () => {
  await closedFolder(async (dir, at) => {
    const before = tree(dir);
    for (const code of ["EPERM", "EACCES", "EIO", "EBUSY"]) {
      await likeWindows({ denied: { [at("closed", "junc")]: code, [at("closed", "dangling")]: code }, lost: [at("closed", "junc"), at("closed", "dangling")], closed: [at("closed")] }, async () => {
        const r = rootAt(at());
        assert.throws(() => r.writeFile("closed/dangling", "evil"), /outside the sandbox/);
        assert.throws(() => r.unlink("closed/junc/secret"), /outside the sandbox/);
        await assert.rejects(r.rmtree("closed/junc/sub"), /outside the sandbox/);
        await closedOn(r, BEHIND, code);
        await refusedOn(r, [DANGLING], FOLLOWING);
        for (const [name, no] of Object.entries(QUESTIONS).filter(([n]) => n !== "readlink")) assert.equal(membersOn(r, DANGLING)[name]!(), no, name);
        for (const act of [() => r.copyExclusive("plain", DANGLING), () => r.renameEntry("plain", DANGLING)]) assert.throws(act, { code: "EEXIST" });
        // A root that is the whole drive holds folders of other users: a question about them stays a question.
        const wide = rootAt("/");
        for (const p of BEHIND) for (const [name, no] of Object.entries(QUESTIONS)) assert.equal(membersOn(wide, at(p))[name]!(), no, `${name} ${p}, whole drive`);
        assert.throws(() => wide.writeFile(at(DANGLING), "evil"), /outside the sandbox/);
      });
    }
    assert.deepEqual(tree(dir), before);
  });
});

test("like Windows: any error of lstat but `does not exist` stops the path, also for a folder the listing shows without a link mark", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    fs.mkdirSync(at("folder"));
    fs.writeFileSync(at("folder", "file"), "f");
    const before = tree(dir);
    for (const code of ["EIO", "EBUSY", "UNKNOWN", "ENAMETOOLONG"]) {
      await likeWindows({ denied: { [at("mnt")]: code, [at("folder")]: code }, lost: [at("mnt"), at("folder")] }, async () => {
        const r = rootAt(at());
        await refusedOn(r, ["mnt/kept", "mnt/new"]);
        await closedOn(r, ["folder/file", "folder/new"], code);
      });
    }
    assert.deepEqual(tree(dir), before);
  });
});

test("the root itself is not below the root: it needs no real path and no mark, and the folder it lies in is never listed", async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const root = path.join(dir, "above", "root");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "plain"), "p");
    const names = [root, ...(WIN ? [path.join(dir, "above", "ROOT")] : [])];
    let r!: Root;
    await likeWindows({}, () => { r = rootAt(root); }); // made while its real path still answers
    const posix = rootAt(root);
    for (const code of [undefined, "EPERM", "EIO", "EBUSY"]) {
      const above = path.dirname(root);
      const denied = code ? Object.fromEntries([above, ...names].map((n) => [n, code])) : {};
      await likeWindows({ denied, lost: [above], closed: [dir, above] }, (listed) => {
        for (const n of names) {
          assert.equal(r.readFile(path.join(n, "plain")).toString(), "p", `${n} ${code}`);
          assert.equal(r.isDir!(n), true);
          r.writeFile(path.join(n, "plain"), "p");
        }
        assert.deepEqual([...new Set(listed)].filter((l) => path.relative(root, l) !== ""), [], "nothing above the root is listed");
      });
      if (!WIN) await likeWindows({ denied, posix: true }, () => assert.equal(posix.readFile("plain").toString(), "p", `POSIX ${code}`));
    }
  });
});

test("like Windows: a short name whose entry cannot be compared with the listing is refused; an entry deleted meanwhile counts as missing", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    fs.symlinkSync(path.join(dir, "volume"), at("MNT~1"), "dir");
    await likeWindows({ mounts: [at("MNT~1")], lost: [at("MNT~1")], denied: { [at("mnt")]: "EBUSY" } }, async () => {
      const { readdirSync } = nodeFs;
      Object.assign(nodeFs, { readdirSync: (...a: Parameters<typeof readdirSync>) => (readdirSync(...a) as unknown as fs.Dirent[]).filter((e) => e.name !== "MNT~1") });
      syncBuiltinESMExports();
      await refusedOn(rootAt(at()), ["MNT~1/kept", "MNT~1/new"]);
    });
    assert.deepEqual(tree(path.join(dir, "volume")), { kept: "file with kept" });

    const acts: Record<string, (r: Root) => void> = {
      "a question": (r) => assert.equal(r.exists("going/file"), false),
      "a write": (r) => assert.throws(() => r.writeFile("going/file", "w"), { code: "ENOENT" }),
    };
    for (const [name, act] of Object.entries(acts)) {
      fs.mkdirSync(at("going"));
      await likeWindows({}, () => {
        const r = rootAt(at());
        const { native } = nodeFs.realpathSync;
        nodeFs.realpathSync.native = ((p: string) => { // likeWindows puts the real one back
          if (p === at("going") && fs.existsSync(p)) fs.rmdirSync(p);
          return native(p);
        }) as typeof native;
        act(r);
      });
      assert.equal(fs.existsSync(at("going")), false, name);
    }
  });
});

test("like Windows: a target that cannot be looked at is no free name; no entry can have a name with a NUL", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    fs.symlinkSync(path.join(dir, "volume", "new"), at("dangling"), "file");
    const before = tree(dir);
    for (const code of ["EIO", "EBUSY", "EPERM"]) {
      await likeWindows({ denied: { [at("dangling")]: code } }, () => {
        const r = rootAt(at());
        assert.equal(r.entryExists("dangling"), true, code);
        assert.throws(() => r.renameEntry("plain", "dangling"), { code: "EEXIST" }, code);
        assert.throws(() => r.copyExclusive("plain", "dangling"), { code: "EEXIST" }, code);
      });
    }
    await likeWindows({}, () => {
      const r = rootAt(at());
      assert.deepEqual([r.isFile("a\0b"), r.exists("a\0b"), r.isFile("a\0b/c"), r.entryExists("a\0b")], [false, false, false, false]);
      for (const act of [() => r.writeFile("a\0b", "w"), () => r.copyExclusive("plain", "a\0b"), () => r.unlink("a\0b")]) assert.throws(act, { code: "ERR_INVALID_ARG_VALUE" });
    });
    assert.deepEqual(tree(dir), before);
  });
});

test("like Windows: rmdir of a folder whose read-only mark or link mark cannot be read refuses", { skip: WIN }, async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    fs.mkdirSync(path.join(dir, "locked"));
    fs.chmodSync(path.join(dir, "locked"), 0o555);
    await likeWindows({ closed: [dir] }, () => assert.throws(() => rootAt(dir).rmdirEntry("locked"), { code: "EPERM" }));
    await likeWindows({ denied: { [path.join(dir, "locked")]: "EIO" } }, () => assert.throws(() => rootAt(dir).rmdirEntry("locked"), { code: "EIO" }));
    assert.deepEqual(tree(dir), { locked: "folder" });
    // An access list alone does not stop it: the entry itself goes, as in Python, never what lies behind it.
    await likeWindows({ denied: { [path.join(dir, "locked")]: "EPERM" } }, () => rootAt(dir).rmdirEntry("locked"));
    assert.deepEqual(tree(dir), {});
  });
});

test("POSIX: a step lstat fails on may be a link: nothing goes through it", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    const before = tree(dir);
    for (const code of ["EIO", "EPERM", "ESTALE", "ETIMEDOUT"]) await likeWindows({ posix: true, denied: { [at("mnt")]: code } }, () => closedOn(rootAt(at()), ["mnt/kept", "mnt/new"], code, true));
    assert.deepEqual(tree(dir), before);
  });
});

/** root with a link D in each folder that leads some 400 characters deeper: `last` (D/D/D) is short, its real path is longer than the system takes. */
async function deepLinks(f: (o: { root: string; outside: string; last: string }) => Promise<void>): Promise<void> {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const root = path.join(dir, "root");
    const outside = path.join(dir, "outside");
    for (const d of [root, outside]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(outside, "secret"), "s");
    fs.writeFileSync(path.join(root, "plain"), "p");
    const names = ["a".repeat(200), "b".repeat(200)];
    const depth = process.platform === "linux" ? 11 : 3;
    const short = (n: number): string => Array.from({ length: n }, () => "D").join("/");
    for (let i = 0; i < depth; i++) {
      fs.mkdirSync(path.join(root, short(i), ...names), { recursive: true });
      fs.symlinkSync(path.join(...names), path.join(root, short(i), "D"));
    }
    const last = short(depth);
    try {
      fs.symlinkSync(outside, path.join(root, last, "out"));
      fs.symlinkSync(path.join(outside, "new"), path.join(root, last, "dangling"));
      assert.throws(() => fs.lstatSync(path.join(root, ...Array.from({ length: depth }, () => names).flat(), "out")), { code: "ENAMETOOLONG" });
      assert.equal(fs.readFileSync(path.join(root, last, "out", "secret"), "utf8"), "s", "the system follows the short spelling");
      await f({ root, outside, last });
    } finally {
      for (let i = depth - 1; i >= 0; i--) fs.rmSync(path.join(root, short(i), names[0]!), { recursive: true, force: true });
    }
  });
}

test("POSIX: a link whose resolved spelling is too long for lstat is not taken for a plain entry", { skip: WIN }, async () => {
  await deepLinks(async ({ root, outside, last }) => {
    const r = rootAt(root);
    await closedOn(r, [`${last}/out/secret`, `${last}/out/new`], "ENAMETOOLONG", true);
    assert.throws(() => r.writeFile(`${last}/dangling`, "evil"), /outside the sandbox/);
    // A name that is too long as written stops too: the system does not say that nothing is there.
    const long = "n".repeat(300);
    assert.deepEqual([r.exists(long), r.isFile(long)], [false, false]);
    for (const act of [() => r.realpath(long), () => r.writeFile(long, "w")]) assert.throws(act, /outside the sandbox/);
    assert.deepEqual(tree(outside), { secret: "file with s" });
  });
});

test("POSIX: a long chain of links to an entry outside that is itself a link with a target too long to open: it is neither looked at nor deleted", { skip: WIN }, async () => {
  await deepLinks(async ({ root, outside, last }) => {
    const evil = path.join(outside, "evil");
    fs.symlinkSync("x".repeat(256), evil);
    assert.throws(() => fs.statSync(path.join(root, last, "out", "evil")), { code: "ENAMETOOLONG" }, "the short spelling fails with the same code");
    const r = rootAt(root);
    assert.throws(() => r.unlink(`${last}/out/evil`), /outside the sandbox/);
    assert.equal(fs.lstatSync(evil).isSymbolicLink(), true);
    await closedOn(r, [`${last}/out/evil`], "ENAMETOOLONG", true);
    assert.deepEqual(tree(outside), { evil: "link", secret: "file with s" });
  });
});

test("POSIX: nothing goes through a folder that may not be searched; its own entries keep the system's error", { skip: WIN || isRoot }, async () => {
  await closedFolder(async (dir, at) => {
    const before = tree(dir);
    fs.chmodSync(at("closed"), 0o000);
    try {
      const r = rootAt(at());
      await closedOn(r, BEHIND, "EACCES", true);
      await refusedOn(r, [DANGLING], FOLLOWING.filter((n) => n !== TEXT_ONLY));
      assert.equal(r.entryExists(DANGLING), false, "as Python's lexists");
      for (const act of [() => r.unlink(DANGLING), () => r.lstat(DANGLING), () => r.copyExclusive("plain", DANGLING)]) assert.throws(act, { code: "EACCES" });
    } finally {
      fs.chmodSync(at("closed"), 0o755);
    }
    assert.deepEqual(tree(dir), before);
  });
});

test("POSIX: a path through a loop stops; the loop itself stays an entry", { skip: WIN }, async () => {
  await closedFolder(async (dir, at) => {
    fs.symlinkSync("loop", at("loop"));
    const before = tree(dir);
    const r = rootAt(at());
    assert.throws(() => fs.lstatSync(at("loop", "x")), { code: "ELOOP" });
    await closedOn(r, ["loop/x", "loop/x/y"], "ELOOP", true);
    assert.deepEqual([r.realpath("loop"), r.lstat("loop").kind, r.exists("loop")], [at("loop"), "link", false]);
    assert.deepEqual(tree(dir), before);
  });
});

test("macOS: a link whose access list denies its attributes: lstat fails, the system still follows it, and no member does", { skip: process.platform !== "darwin" }, async (t) => {
  await closedFolder(async (dir, at) => {
    const junc = at("closed", "junc");
    const outside = path.join(dir, "beyond", "outside");
    const before = tree(outside);
    const chmod = (...args: string[]): string => {
      const c = spawnSync("/bin/chmod", ["-h", ...args, junc], { encoding: "utf8" });
      return `exit ${c.status} ${c.error?.message ?? c.stderr}`.trim();
    };
    const set = chmod("+a", "everyone deny readattr");
    try {
      const look = attempt(() => fs.lstatSync(junc)).code;
      const through = attempt(() => fs.readFileSync(path.join(junc, "secret"))).code;
      t.diagnostic(`access list: chmod ${set}; lstat of the link: ${look ?? "answers"}; read through it: ${through ?? "answers"}`);
      assert.deepEqual([set, look, through], ["exit 0", "EACCES", null], "the setup took effect");
      const r = rootAt(at());
      assert.throws(() => r.writeFile("closed/junc/new", "evil"), /outside the sandbox/);
      assert.throws(() => r.unlink("closed/junc/secret"), /outside the sandbox/);
      await closedOn(r, BEHIND, "EACCES", true);
    } finally {
      t.diagnostic(`access list removed: ${chmod("-N")}`);
    }
    assert.deepEqual(tree(outside), before);
  });
});

// EWHATEVER is a code nobody has listed: the rule is about the two that mean "nothing is there", not about a table of the others.
for (const code of ["EACCES", "EPERM", "ELOOP", "ENAMETOOLONG", "EIO", "EINVAL", "ENOMEM", "EOVERFLOW", "EMFILE", "ENOSYS", "UNKNOWN", "EWHATEVER"]) {
  test(`lstat fails on a step with ${code}: each member that acts refuses, content throws ${code}, a question answers no`, { skip: WIN }, async () => {
    await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
      fs.mkdirSync(at("folder"));
      fs.writeFileSync(at("folder", "file"), "f");
      const before = tree(dir);
      const denied = { [at("mnt")]: code, [at("folder")]: code };
      const paths = ["mnt/kept", "mnt/new", "folder/file", "folder/new"];
      await likeWindows({ posix: true, denied }, () => closedOn(rootAt(at()), paths, code, true));
      await likeWindows({ denied, lost: [at("mnt")], closed: [at()] }, () => closedOn(rootAt(at()), paths, code));
      assert.deepEqual(tree(dir), before);
    });
  });
}

test("like Windows: an entry the listing lacks counts as deleted only when its real path says so too", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    const before = tree(dir);
    for (const lostAs of ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EIO", "EBUSY", "UNKNOWN"]) {
      // The entry is a mounted volume outside the root: a wrong "deleted" would let the calls through.
      await likeWindows({ mounts: [at("mnt")], lost: [at("mnt")], unlisted: [at("mnt")], lostAs }, async () => {
        const r = rootAt(at());
        if (lostAs.startsWith("ENO")) assert.equal(r.realpath("mnt/new"), at("mnt", "new"), lostAs);
        else await refusedOn(r, ["mnt/kept", "mnt/new"]);
      });
    }
    assert.deepEqual(tree(dir), before);
  });
});

test("like Windows: 63 links in a row are followed, the end of a longer chain is unknown; a cycle keeps its path and takes no write", { skip: WIN }, async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const at = (...n: string[]): string => path.join(dir, ...n);
    fs.mkdirSync(at("folder"));
    fs.writeFileSync(at("folder", "file"), "f");
    fs.writeFileSync(at("plain"), "p");
    for (let i = 1; i <= 64; i++) fs.symlinkSync(i === 1 ? "folder" : `c${i - 1}`, at(`c${i}`));
    for (const [from, to] of [["a", "b"], ["b", "a"], ["into", "a"]] as const) fs.symlinkSync(to, at(from));
    const before = tree(dir);
    await likeWindows({}, async () => {
      const r = rootAt(dir);
      assert.equal(r.realpath("c63/file"), at("folder", "file"));
      await closedOn(r, ["c64/file", "c64/new"], "ELOOP");
      for (const p of ["a/x", "into/x"]) {
        assert.equal(r.realpath(p), at(p));
        for (const act of [() => r.writeFile(p, "w"), () => r.unlink(p), () => r.lstat(p)]) assert.throws(act, /outside the sandbox/);
      }
    });
    assert.deepEqual(tree(dir), before);
  });
});

test("a link that readlink fails on is refused by every member", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    const before = tree(dir);
    for (const posix of [true, false]) await likeWindows({ posix, noLink: { [at("mnt")]: "EIO" } }, async () => {
      const r = rootAt(at());
      await refusedOn(r, ["mnt/kept", "mnt/new"], Object.keys(membersOn(r, "mnt")).filter((n) => !(posix && n === TEXT_ONLY)));
      assert.equal(r.readlink!("mnt"), null, "of the entry itself: no text, and nothing is done with it");
    });
    assert.deepEqual(tree(dir), before);
  });
});

test("an error of stat after the walk: a question answers no, content and copies report it, a new link is a file link", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    const kept = tree(path.join(dir, "volume"));
    for (const posix of [true, false]) await likeWindows({ posix, noStat: { [at("plain")]: "EIO" } }, () => {
      const r = rootAt(at());
      assert.deepEqual([r.isFile("plain"), r.isDir!("plain"), r.isExecutable!("plain"), r.mode!("plain")], [false, false, false, null]);
      for (const act of [() => r.mtime("plain"), () => r.copyStat("plain", "x"), () => r.copyTimes!("plain", "x")]) assert.throws(act, { code: "EIO" });
      r.copyFile("plain", "copy"); // only the check for a pipe or socket is skipped
      assert.equal(r.readFile("copy").toString(), "p");
      r.symlink!("plain", "link");
      assert.equal(r.readlink!("link"), "plain");
      for (const n of ["copy", "link"]) r.unlink(n);
    });
    assert.deepEqual(tree(path.join(dir, "volume")), kept);
  });
});

test("a failed look is reported by the eager scan and does not erase the listed name; rmtree still unlinks a listed leaf", { skip: WIN }, async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    fs.mkdirSync(path.join(dir, "sub"));
    const file = path.join(dir, "sub", "file");
    fs.writeFileSync(file, "f");
    for (const posix of [true, false]) {
      await likeWindows({ posix, denied: { [file]: "ENOENT" } }, () => {
        assert.throws(() => rootAt(dir).scandir("sub"), { code: "ENOENT" });
        assert.deepEqual(rootAt(dir).scanNames("sub"), [{ name: "file", dir: false, file: true }]);
      });
      await likeWindows({ posix, denied: { [file]: "EIO" } }, async () => {
        assert.throws(() => rootAt(dir).scandir("sub"), { code: "EIO" });
        if (!posix) await assert.rejects(rootAt(dir).rmtree("sub"), { code: "EIO" });
      });
    }
    assert.equal(fs.readFileSync(file, "utf8"), "f");
    await likeWindows({ posix: true, denied: { [file]: "EIO" } }, () => rootAt(dir).rmtree("sub"));
    assert.equal(fs.existsSync(file), false);
  });
});

test("Windows: links that deny their attributes in a folder that denies its listing: nothing outside the root is made or deleted", { skip: !WIN }, async (t) => {
  const EVERYONE = "*S-1-1-0";
  const icacls = (p: string, ...args: string[]): string | null => {
    const r = spawnSync("icacls", [p, ...args, "/L"], { encoding: "utf8", windowsHide: true });
    return r.status === 0 ? null : `icacls ${path.basename(p)} ${args.join(" ")}: exit ${r.status}: ${r.error?.message ?? r.stderr}`;
  };
  try {
    await closedFolder(async (dir, at) => {
      const [closed, junc, dangling] = [at("closed"), at("closed", "junc"), at("closed", "dangling")];
      const [beyond, outside] = [path.join(dir, "beyond"), path.join(dir, "beyond", "outside")];
      const before = tree(outside);
      // icacls finds an entry by a listing of its folder: the folders are closed last and opened first.
      const rights = [[junc, "RA"], [dangling, "RA"], [outside, "RA"], [closed, "RD"], [beyond, "RD"]] as const;
      const undo: string[] = [];
      try {
        for (const [p, right] of rights) {
          undo.unshift(p);
          const failed = icacls(p, "/deny", `${EVERYONE}:(${right})`);
          if (failed) throw new NotProven(failed);
        }
        const looks = { "lstat of the junction": () => fs.lstatSync(junc), "lstat of the dangling link": () => fs.lstatSync(dangling), "listing of their folder": () => fs.readdirSync(closed) };
        const passed = Object.entries(looks).filter(([, f]) => attempt(f).code === null).map(([n]) => n);
        t.diagnostic(`closed links: real path of the junction ${attempt(() => fs.realpathSync.native(junc)).code ?? "found"}; still possible: ${passed.join(", ") || "none"}`);
        if (passed.length > 0) {
          t.diagnostic(`NOT PROVEN: the rights of this account defeat the setup (${passed.join(", ")})`);
          throw new NotProven(`the account passes the denied rights: ${passed.join(", ")}`);
        }
        const { code } = attempt(() => fs.lstatSync(junc)); // content throws what lstat gave: libuv calls denied access EPERM
        assert.ok(code === "EPERM" || code === "EACCES", `lstat of the junction: ${code}`);
        const r = rootAt(at());
        assert.throws(() => r.writeFile(DANGLING, "evil"), /outside the sandbox/);
        assert.throws(() => r.unlink(BEHIND[0]!), /outside the sandbox/);
        await assert.rejects(r.rmtree(BEHIND[1]!), /outside the sandbox/);
        await closedOn(r, BEHIND, code);
        await refusedOn(r, [DANGLING], FOLLOWING);
        assert.throws(() => r.copyExclusive("plain", DANGLING), { code: "EEXIST" });
      } finally {
        for (const p of undo) {
          const failed = icacls(p, "/remove:d", EVERYONE);
          if (failed) t.diagnostic(`access rights not restored: ${failed}`);
        }
      }
      assert.deepEqual(tree(outside), before);
      assert.deepEqual(tree(at()), { closed: "folder", "closed/dangling": "link", "closed/junc": "link", plain: "file with p" });
    });
  } catch (e) {
    notProven(t, e);
  }
});
