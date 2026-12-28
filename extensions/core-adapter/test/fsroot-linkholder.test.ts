// The folder that holds the entry of a call (the folder above the top of `rmtree`, the folder of the new file of `copyExclusive` and `writeTempExclusive`) may be a
// link inside the root, or lie behind one (`ln/a`). Undisturbed the call works as before; when the link is pointed elsewhere (inside or outside the root), when
// the folder behind it is replaced, or when the link itself is made anew, the delete is refused and what lies at the other place stays (a link higher up made anew
// to the same folder changes nothing: the delete completes). Each event happens from a
// hook of the call (the `step` callback, `copyStat`, the close of the temp file after a faked failed write, or `lstat`), never from a timed race. No event renames
// a folder while a file in it is open: Windows refuses that (EPERM).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import type { Effect } from "../paritykit.ts";
import { rootAt } from "./_fsroot.ts";
import { inTempAsync, WIN } from "./_oskinds.ts";

type LinkKind = "junction" | "dir";
type Shape = "link" | "higher";
type Event = "undisturbed" | "redirected inside" | "redirected outside" | "replaced" | "made anew";

interface Rig {
  rootDir: string;
  /** The holding folder, relative to the root: `ln`, or `ln/a` behind the link `ln`. */
  held: string;
  /** The folder behind it now. */
  real: string;
  effects: Effect[];
  r: ReturnType<typeof rootAt>;
  /** Makes the event happen; `fill` puts the victims into the folder that the holding path names afterwards. */
  happen: (event: Event, fill: (dir: string) => void) => void;
}

/** `<tmp>/root` with `real`, `other` and the link `ln` to `real`, and `<tmp>/outside`; for `higher` each of them holds `a`. */
async function withRig(kind: LinkKind, shape: Shape, f: (o: Rig) => Promise<void> | void): Promise<void> {
  await inTempAsync(async (tmp) => {
    const dir = fs.realpathSync.native(tmp);
    const rootDir = path.join(dir, "root");
    const out = path.join(dir, "outside");
    const sub = shape === "higher" ? ["a"] : [];
    for (const d of [path.join(rootDir, "real", ...sub), path.join(rootDir, "other", ...sub), path.join(out, ...sub)]) fs.mkdirSync(d, { recursive: true });
    const ln = path.join(rootDir, "ln");
    const link = (to: string): void => fs.symlinkSync(to, ln, kind);
    try {
      link(path.join(rootDir, "real"));
    } catch (e) {
      if (WIN && (e as NodeJS.ErrnoException).code === "EPERM") return; // a directory symlink needs the right to make one
      throw e;
    }
    const real = path.join(rootDir, "real", ...sub);
    let asides = 0;
    const aside = (p: string): void => fs.renameSync(p, `${p}-aside${++asides}`);
    const effects: Effect[] = [];
    await f({
      rootDir, held: path.join("ln", ...sub), real, effects,
      r: rootAt(rootDir, (e) => effects.push(e)),
      happen(event, fill) {
        if (event === "undisturbed") return;
        if (event === "replaced") {
          aside(real);
          fs.mkdirSync(real);
          fill(real);
          return;
        }
        aside(ln);
        if (event === "made anew") return link(path.join(rootDir, "real"));
        const to = event === "redirected inside" ? path.join(rootDir, "other") : out;
        fill(path.join(to, ...sub));
        link(to);
      },
    });
  });
}

/**
 * Runs `f` while each `fs.writeSync` fails with EIO; once the file of the first failed write is closed (`discard` closes it before it looks and checks), `after`
 * runs, at most once and for that file only. Gives whether `after` returned. An error of `after` would be caught by `discard`, so it is kept and thrown here
 * once both functions are restored, also when `f` failed.
 */
function failingWrites(after: () => void, f: () => void): boolean {
  const { writeSync, closeSync } = nodeFs;
  let failed: number | null = null;
  let tried = false;
  let ran = false;
  let afterError: { error: unknown } | null = null;
  Object.assign(nodeFs, {
    writeSync: (fd: number) => {
      failed ??= fd;
      throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    },
    closeSync: (fd: number) => {
      closeSync(fd);
      if (fd !== failed || tried) return;
      tried = true;
      try {
        after();
        ran = true;
      } catch (error) {
        afterError = { error };
      }
    },
  });
  syncBuiltinESMExports();
  let fError: { error: unknown } | null = null;
  try {
    f();
  } catch (error) {
    fError = { error };
  } finally {
    Object.assign(nodeFs, { writeSync, closeSync });
    syncBuiltinESMExports();
  }
  // The event's error wins over an error of `f`, which it may have caused.
  const thrown = (afterError as { error: unknown } | null) ?? fError;
  if (thrown) throw thrown.error;
  return ran;
}

const EVENTS: Event[] = ["undisturbed", "redirected inside", "redirected outside", "replaced", "made anew"];
/** Whether the delete goes ahead: undisturbed, and for a link higher up also when that link is made anew to the same folder (the holding folder is unchanged). */
const goes = (shape: Shape, event: Event): boolean => event === "undisturbed" || (shape === "higher" && event === "made anew");
const ops = (effects: Effect[]): string[] => effects.map((e) => e.op);

for (const kind of (WIN ? ["junction", "dir"] : ["dir"]) as LinkKind[]) {
  for (const shape of ["link", "higher"] as Shape[]) {
    const label = `${shape === "link" ? "a" : "behind a"} ${kind === "junction" ? "junction" : "folder link"}`;
    for (const event of EVENTS) {
      const ok = goes(shape, event);
      const outcome = ok ? "the delete completes" : "the delete is refused and what lies there stays";

      test(`rmtree, the folder above the top is ${label}, ${event} before the top is removed: ${outcome}`, async () => {
        await withRig(kind, shape, async ({ held, real, r, effects, happen }) => {
          fs.mkdirSync(path.join(real, "top"));
          fs.writeFileSync(path.join(real, "top", "f"), "");
          let victim = "";
          let steps = 0;
          const step = (): void => {
            if (++steps === 2) happen(event, (d) => fs.mkdirSync(victim = path.join(d, "top"), { recursive: true }));
          };
          const error = await r.rmtree(path.join(held, "top"), step).then(() => null, (e: unknown) => e);
          assert.equal(steps, 2);
          assert.deepEqual(ops(effects), ["rmtree"]);
          if (ok) {
            assert.equal(error, null);
            assert.equal(fs.existsSync(path.join(real, "top")), false, "nothing is left");
          } else {
            assert.equal((error as Error | null)?.message, "Cannot call rmtree on a symbolic link");
            if (victim) assert.ok(fs.existsSync(victim), "the folder at the other place stays");
            else assert.ok(fs.existsSync(path.join(real, "top")), "the top stays");
          }
        });
      });

      test(`copyExclusive fails, the folder of the copy is ${label}, ${event} before: ${outcome}`, async () => {
        await withRig(kind, shape, ({ rootDir, held, real, r, effects, happen }) => {
          fs.writeFileSync(path.join(rootDir, "src"), "copied");
          let victim = "";
          // The victim is the same file by a second name: only the folder check can tell the places apart.
          r.copyStat = () => {
            const keep = path.join(rootDir, "keep");
            fs.linkSync(path.join(real, "dst"), keep);
            happen(event, (d) => fs.linkSync(keep, victim = path.join(d, "dst")));
            throw new Error("no times");
          };
          assert.throws(() => r.copyExclusive("src", path.join(held, "dst")), { message: "no times" });
          if (ok) {
            assert.equal(fs.existsSync(path.join(real, "dst")), false, "nothing is left");
            assert.deepEqual(ops(effects), ["write", "remove"]);
          } else {
            assert.ok(fs.existsSync(victim || path.join(real, "dst")), "the file at the other place stays");
            assert.deepEqual(ops(effects), ["write"], "no removal is noted");
          }
        });
      });

      test(`writeTempExclusive fails, the folder of the temp file is ${label}, ${event} before: ${outcome}`, async () => {
        await withRig(kind, shape, ({ rootDir, held, real, r, effects, happen }) => {
          let victim = "";
          const ran = failingWrites(() => {
            const made = fs.readdirSync(real).find((n) => n.startsWith(".t-"))!;
            const keep = path.join(rootDir, "keep");
            fs.linkSync(path.join(real, made), keep);
            happen(event, (d) => fs.linkSync(keep, victim = path.join(d, made)));
          }, () => assert.throws(() => r.writeTempExclusive(path.join(r.root, held), ".t-", ".json", "data"), { code: "EIO" }));
          assert.ok(ran, "the event ran after the temp file was closed");
          if (ok) {
            assert.deepEqual(fs.readdirSync(real), [], "nothing is left");
            assert.deepEqual(ops(effects), ["write", "remove"]);
          } else {
            if (victim) assert.ok(fs.existsSync(victim), "the file at the other place stays");
            else assert.equal(fs.readdirSync(real).length, 1, "the temp file stays");
            assert.deepEqual(ops(effects), ["write"], "no removal is noted");
          }
        });
      });
    }
  }
}

const KIND: LinkKind = WIN ? "junction" : "dir";

/** Runs `f` while each `fs.lstatSync` first calls `hook` with the path and how often that path was looked at, this one included; gives the error of `f` or null. */
async function onLstat(hook: (p: string, n: number) => void, f: () => Promise<void>): Promise<unknown> {
  const { lstatSync } = nodeFs;
  const seen = new Map<string, number>();
  Object.assign(nodeFs, {
    lstatSync: (p: fs.PathLike, o?: fs.StatSyncOptions) => {
      const q = String(p);
      const n = (seen.get(q) ?? 0) + 1;
      seen.set(q, n);
      hook(q, n);
      return lstatSync(p, o);
    },
  });
  syncBuiltinESMExports();
  try {
    return await f().then(() => null, (e: unknown) => e);
  } finally {
    Object.assign(nodeFs, { lstatSync });
    syncBuiltinESMExports();
  }
}

/** A folder `top` with the file `f` in `dir`; gives the folder. */
const plantTop = (dir: string, text: string): string => {
  const top = path.join(dir, "top");
  fs.mkdirSync(top, { recursive: true });
  fs.writeFileSync(path.join(top, "f"), text);
  return top;
};

for (const shape of ["link", "higher"] as Shape[]) {
  const label = shape === "link" ? "the link above the top" : "a link higher up";

  test(`rmtree: ${label} pointed out of the root between the root's check and the first look: the root's second check refuses it before the walk, no rmtree note, nothing outside is removed`, async () => {
    await withRig(KIND, shape, async ({ rootDir, held, real, r, effects, happen }) => {
      const inside = plantTop(real, "inside");
      const p = path.join(held, "top");
      const abs = path.join(rootDir, p);
      let victim = "";
      const error = await onLstat((q, n) => {
        if (q === abs && n === 1) happen("redirected outside", (d) => victim = plantTop(d, "victim"));
      }, () => r.rmtree(p));
      assert.ok(victim, "the link was pointed out at the first look");
      assert.match((error as Error | null)?.message ?? "", /outside the sandbox/);
      assert.deepEqual(ops(effects), [], "no removal is noted");
      assert.equal(fs.readFileSync(path.join(victim, "f"), "utf8"), "victim");
      assert.equal(fs.readFileSync(path.join(inside, "f"), "utf8"), "inside");
    });
  });

  test(`rmtree: the top looked at outside the root through ${label}, the link pointed back before the root's second check: the walk's first look refuses the other top, both trees stay`, async () => {
    await withRig(KIND, shape, async ({ rootDir, held, real, r, effects, happen }) => {
      const inside = plantTop(real, "inside");
      const p = path.join(held, "top");
      const abs = path.join(rootDir, p);
      let victim = "";
      let out = false;
      const error = await onLstat((q, n) => {
        if (q === abs && n === 1) {
          happen("redirected outside", (d) => victim = plantTop(d, "victim"));
          out = true;
        } else if (out && q === path.dirname(abs)) {
          out = false;
          happen("made anew", () => {}); // back to the folder in the root, before the folder above the top is held and the root checks again
        }
      }, () => r.rmtree(p));
      assert.ok(victim && !out, "out at the first look, back at the next");
      assert.equal((error as Error | null)?.message, "Cannot call rmtree on a symbolic link");
      assert.deepEqual(ops(effects), ["rmtree"], "the walk began, as at 0d790547 for a top swapped before the walk");
      assert.equal(fs.readFileSync(path.join(victim, "f"), "utf8"), "victim");
      assert.equal(fs.readFileSync(path.join(inside, "f"), "utf8"), "inside");
    });
  });
}

/** Runs `f` on a file system without file ids: every bigint `lstat`, `stat` and `fstat` answers ino 0. */
function withoutIds(f: () => void): void {
  const saved = { lstatSync: nodeFs.lstatSync, statSync: nodeFs.statSync, fstatSync: nodeFs.fstatSync };
  const noId = (st: unknown): unknown => typeof (st as fs.BigIntStats | undefined)?.ino === "bigint"
    ? new Proxy(st as fs.BigIntStats, { get: (t, k) => (k === "ino" ? 0n : Reflect.get(t, k) as unknown) })
    : st;
  const wrap = <A extends unknown[]>(g: (...a: A) => unknown) => (...a: A): unknown => noId(g(...a));
  Object.assign(nodeFs, {
    lstatSync: wrap(saved.lstatSync as (...a: unknown[]) => unknown),
    statSync: wrap(saved.statSync as (...a: unknown[]) => unknown),
    fstatSync: wrap(saved.fstatSync as (...a: unknown[]) => unknown),
  });
  syncBuiltinESMExports();
  try {
    f();
  } finally {
    Object.assign(nodeFs, saved);
    syncBuiltinESMExports();
  }
}

test("copyExclusive fails on a file system without file ids, its folder link pointed out of the root onto a folder that holds a file of that name: the root's check refuses the removal, the file outside stays", async () => {
  await withRig(KIND, "link", ({ rootDir, real, r, effects, happen }) => {
    fs.writeFileSync(path.join(rootDir, "src"), "copied");
    let victim = "";
    r.copyStat = () => {
      happen("redirected outside", (d) => fs.writeFileSync(victim = path.join(d, "dst"), "victim"));
      throw new Error("no times");
    };
    withoutIds(() => assert.throws(() => r.copyExclusive("src", "ln/dst"), { message: "no times" }));
    assert.equal(fs.readFileSync(victim, "utf8"), "victim");
    assert.ok(fs.existsSync(path.join(real, "dst")), "the partial copy stays where it was made");
    assert.deepEqual(ops(effects), ["write"], "no removal is noted");
  });
});
