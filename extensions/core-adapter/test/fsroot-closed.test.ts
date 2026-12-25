// File root: a path step the system tells nothing about, or fails on. It may be a link to any place, so no member acts, reads or lists through it; a plain question
// answers false or null. Each place in fsroot-ops.ts and paritykit.ts that turns an error of a look (lstat, stat, realpath, readlink, a listing) into an answer has its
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
const CONTENT = ["readFile", "readdir", "mtime"];

/** POSIX makes a link with any text, as before: nothing is reached by that, and the walk judges the link when a path goes through it. */
const TEXT_ONLY = "symlink target";

/** Behind a step that cannot be looked at: a question gets its "no", content the system's error, every other member refuses. */
async function closedOn(r: Root, paths: string[], code = "EACCES", posix = false): Promise<void> {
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
        await closedOn(r, BEHIND);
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

test("like Windows: any error of lstat but `does not exist` leaves a step unknown, and its link mark decides", { skip: WIN }, async () => {
  await mountedFake((dir) => path.join(dir, "volume"), async (dir, at) => {
    fs.mkdirSync(at("folder"));
    fs.writeFileSync(at("folder", "file"), "f");
    const before = tree(dir);
    for (const code of ["EIO", "EBUSY", "UNKNOWN", "ENAMETOOLONG"]) {
      await likeWindows({ denied: { [at("mnt")]: code, [at("folder")]: code }, lost: [at("mnt"), at("folder")] }, async () => {
        const r = rootAt(at());
        await refusedOn(r, ["mnt/kept", "mnt/new"]);
        assert.equal(r.readFile("folder/file").toString(), "f", "the listing shows that it is no link");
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

test("like Windows: a target that cannot be looked at is no free name; a name with a NUL is one, and no call takes it", { skip: WIN }, async () => {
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

test("POSIX: a link whose resolved spelling is too long for lstat is not taken for a plain entry", { skip: WIN }, async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const root = path.join(dir, "root");
    const outside = path.join(dir, "outside");
    for (const d of [root, outside]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(outside, "secret"), "s");
    fs.writeFileSync(path.join(root, "plain"), "p");
    // Each folder has a link D that leads some 400 characters deeper: D/D/D is short, its real path is longer than the system takes.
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
      const r = rootAt(root);
      await closedOn(r, [`${last}/out/secret`, `${last}/out/new`], "ENAMETOOLONG", true);
      assert.throws(() => r.writeFile(`${last}/dangling`, "evil"), /outside the sandbox/);
      // A name that is too long as written cannot be opened by any call: it is missing, as for Python.
      const long = "n".repeat(300);
      assert.deepEqual([r.exists(long), r.isFile(long), r.realpath(long)], [false, false, path.join(root, long)]);
      assert.throws(() => r.writeFile(long, "w"), { code: "ENAMETOOLONG" });
      assert.deepEqual(tree(outside), { secret: "file with s" });
    } finally {
      for (let i = depth - 1; i >= 0; i--) fs.rmSync(path.join(root, short(i), names[0]!), { recursive: true, force: true });
    }
  });
});

test("POSIX: below a folder that may not be searched every step counts as plain, because no call gets through that folder", { skip: WIN || isRoot }, async () => {
  await closedFolder(async (dir, at) => {
    const before = tree(dir);
    fs.chmodSync(at("closed"), 0o000);
    try {
      const r = rootAt(at());
      for (const p of [...BEHIND, DANGLING]) {
        for (const [name, no] of Object.entries(QUESTIONS)) assert.equal(membersOn(r, p)[name]!(), no, `${name} ${p}`);
        assert.equal(r.entryExists(p), false, "as Python's lexists");
        for (const act of [() => r.writeFile(p, "evil"), () => r.readFile(p), () => r.unlink(p), () => r.lstat(p), () => r.copyExclusive("plain", p)]) assert.throws(act, { code: "EACCES" });
        await assert.rejects(r.rmtree(p), { code: "EACCES" });
      }
    } finally {
      fs.chmodSync(at("closed"), 0o755);
    }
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

test("an entry that vanishes between the listing and the look is left out and not deleted; any other error stops", { skip: WIN }, async () => {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    fs.mkdirSync(path.join(dir, "sub"));
    const file = path.join(dir, "sub", "file");
    fs.writeFileSync(file, "f");
    for (const posix of [true, false]) {
      await likeWindows({ posix, denied: { [file]: "ENOENT" } }, async () => {
        assert.deepEqual(rootAt(dir).scandir("sub"), []);
        await assert.rejects(rootAt(dir).rmtree("sub"), { code: "ENOTEMPTY" });
      });
      await likeWindows({ posix, denied: { [file]: "EIO" } }, async () => {
        assert.throws(() => rootAt(dir).scandir("sub"), { code: "EIO" });
        await assert.rejects(rootAt(dir).rmtree("sub"), { code: "EIO" });
      });
    }
    assert.equal(fs.readFileSync(file, "utf8"), "f");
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
        const r = rootAt(at());
        assert.throws(() => r.writeFile(DANGLING, "evil"), /outside the sandbox/);
        assert.throws(() => r.unlink(BEHIND[0]!), /outside the sandbox/);
        await assert.rejects(r.rmtree(BEHIND[1]!), /outside the sandbox/);
        await closedOn(r, BEHIND);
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
