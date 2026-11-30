// Round gate-correctness-011 review fixes: the normalised-path check only knows the password-hash files, and only `mv` loses the sink skip.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkTestTmp } from "./_tmpbase.ts";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { makeLayout } from "./_gate-gen.ts";
import type { GateRoots } from "../pathrules.ts";

const base = fs.realpathSync(mkTestTmp("pf-gate-c011-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const l = makeLayout(base);

type Role = "builder" | "reviewer";
type Mode = "allow" | "judge";
type Out = "allow" | "silent" | "judge" | "block";

function decide(line: string, role: Role, mode: Mode): Out {
  const roots: GateRoots = {
    worktree: l.worktree, scratch: l.scratch, out: l.out, tmp: [], scratchBase: l.scratchBase, owned: [], install: [], roundFlow: [], handoffs: [], childHandoff: l.handoff, child: true, role, tmpAccess: false,
    ...(role === "reviewer" ? { roundReadOnly: true } : { builder: true }),
  };
  const env = (c: string) => baseFloorEnv(c, { child: true, scratch: l.scratch, ...(l.out ? { out: l.out } : {}), ...(role === "builder" ? { builder: true } : { readOnlyChild: true }) });
  const o = gateEvaluate("bash", { command: line }, l.worktree, { env, roots: () => roots, unclassified: mode });
  const r = o.result as { allow?: boolean; block?: boolean; ask?: boolean } | undefined;
  return r?.block || r?.ask ? "block" : r?.allow ? "allow" : o.danger ? "judge" : "silent";
}


for (const mode of ["allow", "judge"] as const) {
  for (const role of ["builder", "reviewer"] as const) {
    test(`neighbours of the secret-path and sink rules are not blocked (${role}, ${mode})`, () => {
      for (const line of ["cd credentials && cat ./notes.txt", "touch /dev/null", "mkdir -p /dev/null"]) assert.notEqual(decide(line, role, mode), "block", line);
    });
    test(`mv into a sink and shadow spellings stay blocked (${role}, ${mode})`, () => {
      for (const line of ["mv src /dev/null", "mv src /dev/stderr", "cat /etc/./shadow", "cat /etc/../etc/shadow", "cat /private/etc/shadow", "cat /etc/shadow"]) assert.equal(decide(line, role, mode), "block", line);
    });
  }
}
