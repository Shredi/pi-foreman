import assert from "node:assert/strict";
import nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import { rootAt } from "./_fsroot.ts";
import { inTempAsync, WIN } from "./_oskinds.ts";

const link = (target: string, name: string): void => nodeFs.symlinkSync(target, name, WIN ? "junction" : "dir");
const TOP_LINK = "Cannot call rmtree on a symbolic link";

for (const missing of [false, true]) {
  test(`T10: a queued folder missing at its first look, its parent ${missing ? "missing" : "swapped"} after its second look`, async () => {
    await inTempAsync(async (tmp) => {
      const top = nodeFs.realpathSync.native(tmp);
      const r = rootAt(top);
      const parent = path.join(top, "root"), child = path.join(parent, "child"), outside = path.join(top, "outside");
      const victim = path.join(outside, "child", "nested", "victim");
      const held = path.join(top, "held"), moved = path.join(top, "moved");
      nodeFs.mkdirSync(child, { recursive: true });
      nodeFs.mkdirSync(path.dirname(victim), { recursive: true });
      nodeFs.writeFileSync(victim, "foreign");
      const { lstatSync, opendirSync } = nodeFs;
      let looks = 0, listed = false;
      Object.assign(nodeFs, {
        lstatSync(p: Parameters<typeof lstatSync>[0], opts?: Parameters<typeof lstatSync>[1]) {
          if (String(p) !== child) return lstatSync(p, opts);
          if (++looks === 1) {
            nodeFs.renameSync(child, held);
            try {
              return lstatSync(p, opts);
            } finally {
              nodeFs.renameSync(held, child);
            }
          }
          const st = lstatSync(p, opts);
          if (looks === 2) {
            nodeFs.renameSync(parent, moved);
            if (!missing) link(outside, parent);
          }
          return st;
        },
        opendirSync(p: Parameters<typeof opendirSync>[0], opts?: Parameters<typeof opendirSync>[1]) {
          if (String(p) === child) listed = true;
          return opendirSync(p, opts);
        },
      });
      syncBuiltinESMExports();
      let failure: unknown;
      try {
        await r.rmtree("root");
      } catch (e) {
        failure = e;
      } finally {
        Object.assign(nodeFs, { lstatSync, opendirSync });
        syncBuiltinESMExports();
      }
      assert.ok(looks >= 2, "both child looks happened");
      assert.equal(listed, false, "the queued child is not listed behind the changed parent");
      assert.equal(nodeFs.readFileSync(victim, "utf8"), "foreign");
      if (!missing) assert.equal((failure as Error)?.message, TOP_LINK);
      else if (!WIN) assert.equal((failure as NodeJS.ErrnoException)?.code, "ENOENT");
      else assert.equal(failure, undefined);
    });
  });
}

test("T11: one swap between look(dir) and children(dir) never reaches an outside subfolder", async (t) => {
  await inTempAsync(async (tmp) => {
    const top = nodeFs.realpathSync.native(tmp);
    const root = path.join(top, "root"), outside = path.join(top, "outside");
    const dir = path.join(root, "dir"), victim = path.join(outside, "subfolder", "victim");
    nodeFs.mkdirSync(dir, { recursive: true });
    nodeFs.mkdirSync(path.dirname(victim), { recursive: true });
    nodeFs.writeFileSync(victim, "foreign");
    const r = rootAt(root);
    const { opendirSync } = nodeFs;
    let swapped = false, entered = false;
    Object.assign(nodeFs, { opendirSync(p: Parameters<typeof opendirSync>[0], opts?: Parameters<typeof opendirSync>[1]) {
      if (String(p) === dir && !swapped) {
        nodeFs.renameSync(dir, path.join(root, "saved"));
        link(outside, dir);
        swapped = true;
      }
      if (String(p) === path.join(dir, "subfolder")) entered = true;
      return opendirSync(p, opts);
    } });
    syncBuiltinESMExports();
    let failure: unknown;
    try {
      await r.rmtree("dir");
    } catch (e) {
      failure = e;
    } finally {
      Object.assign(nodeFs, { opendirSync });
      syncBuiltinESMExports();
    }
    const survived = nodeFs.existsSync(victim);
    t.diagnostic(`swapped=${swapped}, outside subfolder listed=${entered}, outside file survived=${survived}`);
    assert.ok(swapped);
    assert.equal(entered, false);
    assert.equal(nodeFs.readFileSync(victim, "utf8"), "foreign");
    assert.equal((failure as Error)?.message, TOP_LINK);
  });
});
