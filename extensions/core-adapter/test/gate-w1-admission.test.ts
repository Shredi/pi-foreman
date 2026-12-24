import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { trackedTmp } from "./_tmpbase.ts";

function fixture() {
  const base = fs.realpathSync.native(trackedTmp("pf-w1-admission-"));
  const wt = path.join(base, "wt");
  const outside = path.join(base, "outside");
  for (const dir of [path.join(wt, "sub"), path.join(wt, "inner", "deep"), path.join(outside, "deep")]) fs.mkdirSync(dir, { recursive: true });
  for (const [name, dir] of [["in", path.join(wt, "inner", "deep")], ["out", path.join(outside, "deep")]]) {
    fs.symlinkSync(dir, path.join(wt, name), process.platform === "win32" ? "junction" : "dir");
  }
  const run = (command: string, role = "builder", unclassified: "judge" | "allow" = "judge") => {
    const child = role !== "foreman";
    return gateEvaluate("bash", { command }, wt, {
      env: (cwd) => baseFloorEnv(cwd, { child, writeRoots: [wt] }),
      roots: () => ({ worktree: wt, child, role, roundReadOnly: role === "reviewer", scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], tmpAccess: false }),
      unclassified,
    });
  };
  return { wt, outside: outside.replaceAll("\\", "/"), run };
}

test("W1.2: both redirect checks defer an inside parent traversal to the normal judge step", () => {
  const { run } = fixture();
  for (const line of ["echo x > sub/../f", "exec 2> sub/../f", "echo x > in/../f"]) {
    const o = run(line);
    assert.equal(o.result, undefined, line);
    assert.equal(o.danger?.name, "danger-unclassified", line);
  }
});

test("W1.2: outside, outward link, .git, missing pre-parent part and unknown cwd stay fenced", () => {
  const { run } = fixture();
  for (const target of ["../outside/f", "out/../f", "sub/../.git/f", "missing/../f"]) {
    for (const prefix of ["echo x >", "exec 2>"]) assert.equal(run(`${prefix} ${target}`).result?.rule, "child-write-outside", target);
  }
  assert.equal(run('cd "$D" && echo x > sub/../f').result?.rule, "child-write-outside");
  assert.equal(run("echo x > in/../f", "reviewer").result?.rule, "child-readonly-write");
  assert.equal(run("echo x > sub/../f", "foreman").result, undefined);
  assert.equal(run("echo x > sub/../f", "foreman").danger?.name, "danger-unclassified");
});

test("W1.2: win32 uses both absolute spellings from the injected path lookup", () => {
  const wt = "C:\\wt";
  const realpath: GateRoots["realpath"] = (p) => new Map([
    [wt, wt], ["C:\\", "C:\\"], ["C:\\wt\\in", "C:\\wt\\inner\\deep"], ["C:\\wt\\out", "C:\\outside\\deep"],
  ]).get(p) ?? null;
  const run = (target: string) => gateEvaluate("bash", { command: `echo x > '${target}'` }, wt, {
    env: (cwd) => baseFloorEnv(cwd, { child: true, platform: "win32", writeRoots: [wt] }),
    roots: () => ({ worktree: wt, child: true, role: "builder", realpath, scratch: [], tmp: [], owned: [], install: [], roundFlow: [], handoffs: [], tmpAccess: false }),
    unclassified: "judge",
  });
  assert.equal(run("C:/wt/in/../f").danger?.name, "danger-unclassified");
  assert.equal(run("C:/wt/out/../f").result?.rule, "child-write-outside");
});

