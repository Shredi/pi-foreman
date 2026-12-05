// A `.workflow` that is a symlink to a folder outside the worktree is not the foreman's own folder: writes through it reach the judge under the shipped
// default; a plain `.workflow` dir stays a silent own-folder write.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { SHIPPED_UNCLASSIFIED } from "./_gate-gen.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

process.env.PI_OFFLINE = "1";
const tmp = fs.realpathSync(mkTestTmp("wflink-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const outside = path.join(tmp, "outside");
fs.mkdirSync(outside);
const linked = path.join(tmp, "linked");
fs.mkdirSync(linked);
fs.symlinkSync(outside, path.join(linked, ".workflow"));
const inside = path.join(tmp, "inside");
fs.mkdirSync(path.join(inside, "src"), { recursive: true });
fs.symlinkSync(path.join(inside, "src"), path.join(inside, ".workflow"));
const plain = path.join(tmp, "plain");
fs.mkdirSync(path.join(plain, ".workflow"), { recursive: true });

function judged(w: string, line: string): { judge: boolean; allowed: boolean } {
  const roots = { role: "foreman" as const, worktree: w, scratch: [], tmp: ["/tmp"], owned: [], install: [], roundFlow: [], handoffs: [], child: false, tmpAccess: true };
  const o = gateEvaluate("bash", { command: line }, w, { env: (c: string) => baseFloorEnv(c, {}), roots: () => roots, unclassified: SHIPPED_UNCLASSIFIED });
  const r = o.result as { allow?: boolean } | undefined;
  return { judge: !!o.danger, allowed: !!r?.allow };
}

for (const line of ["echo x > .workflow/a", "cat /etc/hosts > .workflow/h", `echo x > ${outside}/a`]) {
  test(`linked .workflow: ${line} reaches the judge`, { skip: posixOnly }, () => {
    const j = judged(linked, line);
    assert.equal(j.judge, true, line);
    assert.equal(j.allowed, false, line);
  });
}

test("`.workflow` linked to a folder inside the worktree: a write reaches the judge", { skip: posixOnly }, () => {
  const j = judged(inside, "echo x > .workflow/a");
  assert.equal(j.judge, true);
  assert.equal(j.allowed, false);
});

test("plain .workflow: a write into it runs with no judge call", { skip: posixOnly }, () => {
  const j = judged(plain, "echo x > .workflow/a");
  assert.equal(j.judge, false);
});
