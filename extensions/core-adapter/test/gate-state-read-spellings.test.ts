import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { trackedTmp } from "./_tmpbase.ts";

const home = fs.realpathSync.native(trackedTmp("pf-state-read-"));
const worktree = path.join(home, "wt");
const agentDir = path.join(home, "agent");
const state = path.join(agentDir, "pi-foreman", "state");
const handoff = path.join(agentDir, "pi-foreman", "handoffs", "own");
const scratch = path.join(home, "scratch", "own");
const neighbour = path.join(state, "neighbour");
const folders = {
  "test-map": path.join(state, "test-map"),
  "test-history": path.join(state, "test-history"),
  "parity corpus": path.join(state, "parity", "corpus"),
  "parity blobs": path.join(state, "parity", "blobs"),
  "own handoff": handoff,
  "own scratch": scratch,
};

const linkType = process.platform === "win32" ? "junction" : "dir";
const shellPath = (p: string): string => p.replaceAll("\\", "/");
const quotedPath = (p: string): string => `'${shellPath(p).replaceAll("'", "'\\''")}'`;
const gate = (command: string) => gateEvaluate("bash", { command }, worktree, {
  env: (cwd) => baseFloorEnv(cwd, { agentDir, home, child: true, builder: true, scratch: [scratch] }),
  roots: () => ({ worktree, agentDir, home, child: true, builder: true, role: "builder", handoffs: [handoff], scratch: [scratch], owned: [], tmp: [], install: [], roundFlow: [], tmpAccess: false }),
  unclassified: "allow",
});

fs.mkdirSync(path.join(worktree, "sub"), { recursive: true });
fs.writeFileSync(path.join(worktree, "sample"), "worktree fixture\n");
fs.mkdirSync(path.join(neighbour, "sub"), { recursive: true });
fs.writeFileSync(path.join(neighbour, "sample"), "neighbour fixture\n");
fs.writeFileSync(path.join(neighbour, "sub", "sample"), "direct link fixture\n");

for (const [name, folder] of Object.entries(folders)) {
  fs.mkdirSync(path.join(folder, "sub", "deep"), { recursive: true });
  fs.writeFileSync(path.join(folder, "sample"), "readable fixture\n");
  fs.writeFileSync(path.join(folder, "sub", "sample"), "readable fixture\n");
  fs.symlinkSync(path.join(neighbour, "sub"), path.join(folder, "link"), linkType);
  fs.symlinkSync(path.join(folder, "sub", "deep"), path.join(folder, "inside"), linkType);

  const cd = `cd ${quotedPath(folder)} && `;
  const target = "link/../sample";
  const refusals = {
    absolute: `cat ${quotedPath(`${folder}/${target}`)}`,
    home: `cat ~/${shellPath(path.relative(home, folder))}/${target}`,
    "relative to cwd": `cat ${quotedPath(`${path.relative(worktree, folder)}/${target}`)}`,
    "after cd into folder": `${cd}cat ${target}`,
    "after cd into link": `${cd}cd link && cat ../sample`,
    "input redirect": `cat < ${quotedPath(`${folder}/${target}`)}`,
    "direct link": `cat ${quotedPath(path.join(folder, "link", "sample"))}`,
  };
  for (const [spelling, command] of Object.entries(refusals)) {
    test(`child state read: ${name}, ${spelling} stays closed`, () => {
      const { result } = gate(command);
      assert.equal(result?.rule, "selfmod-state-read", command);
      assert.ok(result && "block" in result, command);
    });
  }

  test(`child state read: ${name}, ordinary and inside-link reads stay open`, () => {
    for (const suffix of ["sample", "sub/../sample", "inside/../sample"]) {
      const command = `cat ${quotedPath(`${folder}/${suffix}`)}`;
      const { result, danger } = gate(command);
      assert.ok(!result || "allow" in result, command);
      assert.ok(!danger, command);
    }
  });
}

test("child state read: parent traversal inside the worktree stays open", () => {
  const { result, danger } = gate("cat sub/../sample");
  assert.ok(!result || "allow" in result);
  assert.ok(!danger);
});
