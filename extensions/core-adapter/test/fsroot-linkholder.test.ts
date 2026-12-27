// The folder that holds the entry of a call (the folder above the top of `rmtree`, the folder of the new file of `copyExclusive` and `writeTempExclusive`) may be a
// link inside the root, or lie behind one (`ln/a`). Undisturbed the call works as before; when the link is pointed elsewhere (inside or outside the root), when
// the folder behind it is replaced, or when the link itself is made anew, the delete is refused and what lies at the other place stays (a link higher up made anew
// to the same folder changes nothing: the delete completes). Each event happens from a
// hook of the call (the `step` callback, `copyStat`, a faked write), never from a timed race.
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
          failingWrites(() => {
            const made = fs.readdirSync(real).find((n) => n.startsWith(".t-"))!;
            const keep = path.join(rootDir, "keep");
            fs.linkSync(path.join(real, made), keep);
            happen(event, (d) => fs.linkSync(keep, victim = path.join(d, made)));
          }, () => assert.throws(() => r.writeTempExclusive(path.join(r.root, held), ".t-", ".json", "data"), { code: "EIO" }));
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
