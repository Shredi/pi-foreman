// The clean-up after a failed copyExclusive or writeTempExclusive (`discard` in fsroot-ops.ts): it removes the new file only when the folder at its path is still
// the folder it was made in and the entry is still that file. A swap during the copy (from a hook of the call, no race) leaves everything in place, and the
// caller sees its own error, never the check's.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import type { Effect } from "../paritykit.ts";
import { rootAt } from "./_fsroot.ts";
import { inTemp, WIN } from "./_oskinds.ts";

/** `<tmp>/root` (holding the folder `d`, the source `src` and `other`) and `<tmp>/outside`. */
function rig(f: (o: { rootDir: string; out: string; effects: Effect[]; r: ReturnType<typeof rootAt> }) => void): void {
  inTemp((tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const rootDir = path.join(dir, "root");
    const out = path.join(dir, "outside");
    fs.mkdirSync(path.join(rootDir, "d"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "other"));
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(rootDir, "src"), "copied");
    const effects: Effect[] = [];
    f({ rootDir, out, effects, r: rootAt(rootDir, (e) => effects.push(e)) });
  });
}

/** Moves the folder `d` aside and puts a link (a junction on Windows) to `to` in its place. */
function swapFolder(rootDir: string, to: string): void {
  fs.renameSync(path.join(rootDir, "d"), path.join(rootDir, "aside"));
  fs.symlinkSync(to, path.join(rootDir, "d"), WIN ? "junction" : "dir");
}

/** Runs `f` while each `fs.writeSync` first calls `before` and then fails with EIO. */
function failingWrites(before: () => void, f: () => void): void {
  const { writeSync } = nodeFs;
  Object.assign(nodeFs, { writeSync: () => { before(); throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" }); } });
  syncBuiltinESMExports();
  try {
    f();
  } finally {
    Object.assign(nodeFs, { writeSync });
    syncBuiltinESMExports();
  }
}

const ops = (effects: Effect[]): string[] => effects.map((e) => e.op);

test("copyExclusive: a folder of the target swapped for a link out of the root during the copy: the file behind the link stays, the copy's error is reported", () => {
  rig(({ rootDir, out, effects, r }) => {
    fs.writeFileSync(path.join(out, "dst"), "victim");
    r.copyStat = () => { swapFolder(rootDir, out); throw new Error("no times"); };
    assert.throws(() => r.copyExclusive("src", "d/dst"), { message: "no times" });
    assert.equal(fs.readFileSync(path.join(out, "dst"), "utf8"), "victim");
    assert.equal(fs.readFileSync(path.join(rootDir, "aside", "dst"), "utf8"), "copied", "the partial copy stays where it was made");
    assert.deepEqual(ops(effects), ["write"], "no removal is noted");
  });
});

test("copyExclusive: a link to another folder inside the root that holds the same file by a second name: refused by the folder's identity, both names stay", () => {
  rig(({ rootDir, effects, r }) => {
    r.copyStat = () => {
      fs.linkSync(path.join(rootDir, "d", "dst"), path.join(rootDir, "other", "dst"));
      swapFolder(rootDir, path.join(rootDir, "other"));
      throw new Error("no times");
    };
    assert.throws(() => r.copyExclusive("src", "d/dst"), { message: "no times" });
    assert.equal(fs.readFileSync(path.join(rootDir, "other", "dst"), "utf8"), "copied");
    assert.ok(fs.existsSync(path.join(rootDir, "aside", "dst")));
    assert.deepEqual(ops(effects), ["write"]);
  });
});

test("writeTempExclusive: another file put at the name of the new one before the failed write: it stays, the write's error is reported", () => {
  rig(({ rootDir, effects, r }) => {
    const d = path.join(rootDir, "d");
    failingWrites(() => {
      const [made] = fs.readdirSync(d);
      fs.renameSync(path.join(d, made!), path.join(rootDir, "aside-file"));
      fs.writeFileSync(path.join(d, made!), "someone else's");
    }, () => assert.throws(() => r.writeTempExclusive(d, ".t-", ".json", "data"), { code: "EIO" }));
    const [left] = fs.readdirSync(d);
    assert.equal(fs.readFileSync(path.join(d, left!), "utf8"), "someone else's");
    assert.deepEqual(ops(effects), ["write"]);
  });
});

test("writeTempExclusive and copyExclusive undisturbed: a failure removes the new file and notes the removal, as before", () => {
  rig(({ rootDir, effects, r }) => {
    const d = path.join(rootDir, "d");
    failingWrites(() => {}, () => assert.throws(() => r.writeTempExclusive(d, ".t-", ".json", "data"), { code: "EIO" }));
    failingWrites(() => {}, () => assert.throws(() => r.copyExclusive("src", "d/dst"), { code: "EIO" }));
    r.copyStat = () => { throw new Error("no times"); };
    assert.throws(() => r.copyExclusive("src", "d/dst"), { message: "no times" });
    assert.deepEqual(fs.readdirSync(d), []);
    assert.deepEqual(ops(effects), ["write", "remove", "write", "remove", "write", "remove"]);
  });
});
