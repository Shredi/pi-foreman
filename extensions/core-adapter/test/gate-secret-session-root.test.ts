import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateEvaluate, type GateDeps } from "../gate.ts";
import { slash } from "../pathrules.ts";
import { trackedTmp } from "./_tmpbase.ts";

test("a reviewer's scratch Git-config exemption does not clear a link into the session root", async (t) => {
  const base = fs.realpathSync.native(trackedTmp("pf-session-root-"));
  const real = path.join(base, "credentials");
  const wt = path.join(base, "work");
  const scratch = path.join(base, "scratch");
  const config = "clone/.git/config";
  for (const root of [real, scratch]) {
    const file = path.join(root, config);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "[core]\n\tbare = false\n");
  }
  const win = process.platform === "win32";
  fs.symlinkSync(real, wt, win ? "junction" : "dir");
  fs.mkdirSync(path.join(real, "notes"));
  fs.writeFileSync(path.join(real, "notes", "readme.txt"), "fixture\n");
  fs.symlinkSync(path.join(real, "notes"), path.join(real, "docs"), win ? "junction" : "dir");
  const quote = (p: string): string => `'${slash(p).replaceAll("'", "'\\''")}'`;
  const fromScratch = `cd ${quote(scratch)} && cat`;
  const deps: GateDeps = {
    unclassified: "judge",
    env: (cwd) => ({ cwd, platform: process.platform, scratch: [scratch], child: true, readOnlyChild: true }),
    roots: () => ({ worktree: wt, scratch: [scratch], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], child: true, roundReadOnly: true, role: "reviewer", tmpAccess: true }),
  };
  const evaluate = (command: string) => gateEvaluate("bash", { command }, wt, deps);
  await t.test("session-root-relative secret target is not a scratch read", (sub) => {
    try {
      fs.symlinkSync(path.join(real, config), path.join(real, "linked"), "file");
    } catch (e) {
      if (!win) throw e;
      sub.skip("Windows runner lacks file symlinks");
      return;
    }
    for (const line of ["cat linked", `${fromScratch} ${quote(path.join(wt, "linked"))}`]) {
      const answer = evaluate(line);
      assert.equal(answer.result?.rule, "floor-secret-path", line);
      assert.ok(answer.result && "block" in answer.result);
      assert.match(answer.result.reason, /through a link/);
    }
  });
  await t.test("the reviewer's scratch clone and a harmless session link still read", () => {
    for (const operand of [config, path.join(wt, "docs", "readme.txt")]) {
      const answer = evaluate(`${fromScratch} ${quote(operand)}`);
      assert.equal(answer.result?.rule, "default-read", operand);
      assert.ok(answer.result && "allow" in answer.result);
    }
  });
});
