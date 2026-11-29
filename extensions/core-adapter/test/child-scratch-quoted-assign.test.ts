// A child's quoted assignment of its own harness folder (`S="$FOREMAN_SCRATCH"`, `O="$FOREMAN_OUT/sub"`) resolves like the unquoted one, so a write through it is not
// write-outside (the ask-162 line went to the owner as danger-write-outside / sentence_void). Every other value form, and a harness name the line rebound first, stays outside.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import type { GateRoots } from "../pathrules.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

process.env.PI_OFFLINE = "1";

const base = fs.realpathSync(mkTestTmp("pf-csqa-"));
const wt = path.join(base, "wt");
const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
const out = path.join(base, "tmp", "pi-foreman-out", "mine");
const handoff = path.join(base, "handoffs", "h1");
for (const d of [path.join(wt, "sub"), scr, out, handoff]) fs.mkdirSync(d, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

const roots = (bind: { scratch: string[]; out?: string } = { scratch: [scr, out], out }): GateRoots => ({
  worktree: wt, scratch: bind.scratch, out: bind.out as string, tmp: [], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], childHandoff: handoff,
  child: true, role: "builder", tmpAccess: false,
});
type Res = { allow?: boolean; block?: boolean; ask?: boolean; rule?: string } | undefined;
// `dangers` = every judge-first label the line meets; `outside` = the line is seen as a write outside (a label, or the child-write-outside refusal)
const gate = (command: string, bind: { scratch: string[]; out?: string } = { scratch: [scr, out], out }): { result: Res; dangers: string[]; outside: boolean } => {
  const o = gateEvaluate("bash", { command }, wt, { env: (c) => baseFloorEnv(c, { child: true, ...bind }), roots: () => roots(bind) });
  const dangers = o.dangers ?? (o.danger ? [o.danger.name] : []);
  const result = o.result as Res;
  return { result, dangers, outside: dangers.includes("danger-write-outside") || /write-outside/.test(result?.rule ?? "") };
};
// the labels a sentence never covers (classifier.ts SENTENCE_NEVER_COVER)
const NEVER = ["danger-write-outside", "danger-unknown-write-target"];

// the ask-162 shape: quoted scratch, a cd, a curl download into it, a pipe into an inline python program (home paths replaced by a neutral path)
const ASK = `S="$FOREMAN_SCRATCH"; R=/work/wt; cd "$R" && echo "== check"; git show origin/main:r.json | python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(len(d))'; curl -sS --max-time 30 -o "$S/a.json" https://example.org/a/json; curl -sS --max-time 30 -o "$S/b.json" https://example.org/b/json; python3 -I -c 'import json,sys; [print(f) for f in sys.argv[1:]]' "$S/a.json" "$S/b.json"; echo "== docs:"; curl -sS --max-time 30 -o "$S/doc.md" https://example.org/doc && wc -c "$S/doc.md"; grep -n -i -E "x|y" "$S/doc.md" | head -12`;

test("the ask-162 shape carries no never-cover label", { skip: posixOnly }, () => {
  const g = gate(ASK);
  for (const n of NEVER) assert.ok(!g.dangers.includes(n), `${n}: ${JSON.stringify(g)}`);
  assert.ok(!g.outside, JSON.stringify(g));
});

const INSIDE = [
  `S="$FOREMAN_SCRATCH"; echo hi > "$S/a.html" | cat`,
  `S="$FOREMAN_SCRATCH/sub"; echo hi > "$S/a.html" | cat`,
  `S="$FOREMAN_SCRATCH/sub"; echo hi > $S/a.html | cat`,
  `O="$FOREMAN_OUT"; echo hi > "$O/a.html" | cat`,
  `O="$FOREMAN_OUT/sub"; echo hi > "$O/a.html" | cat`,
  `O="$FOREMAN_OUT"; echo 'x' > "$O/a.html" | cat`,
  `O="$FOREMAN_OUT/sub"; echo 'x' > "$O/a.html" | cat`,
  `O=$FOREMAN_OUT; echo 'x' > "$O/a.html" | cat`,
  `S="${scr}/x"; echo hi > "$S/a.html" | cat`,
  `S=$FOREMAN_SCRATCH; echo hi > "$S/a.html" | cat`,
];
test("a quoted or OUT assignment of an own folder is not write-outside", { skip: posixOnly }, () => {
  for (const l of INSIDE) {
    const g = gate(l);
    assert.ok(!g.outside, `${l}: ${JSON.stringify(g)}`);
  }
});

// each line writes through `S` / `O` after a value the gate must not trust
const W = (v: string, n = "S"): string => `${v}; echo hi > "$${n}/f" | cat`;
const OUTSIDE = [
  W(`S='$FOREMAN_SCRATCH'`),
  W(`S="\\$FOREMAN_SCRATCH"`),
  W(`S=\\$FOREMAN_SCRATCH`),
  W(`S+="$FOREMAN_SCRATCH"`),
  W(`S[0]="$FOREMAN_SCRATCH"`),
  W(`S="$FOREMAN_SCRATCH/$X"`),
  W(`S="$FOREMAN_SCRATCH"/sub`),
  W(`S="/a\\b"`),
  W(`S="/a\\\nb"`),
  W(`S="$FOREMAN_SCRATCH"; S='/etc'`),
  W(`S="$HOME/x"`),
  W(`S='/tmp/x'`),
  W(`S="/etc/x"`),
  W(`S=/etc/x`),
  W(`O='$FOREMAN_OUT'`, "O"),
  W(`O="$FOREMAN_OUT"/sub`, "O"),
  W(`O="$FOREMAN_OUT/$X"`, "O"),
];
test("other value forms stay write-outside", { skip: posixOnly }, () => {
  for (const l of OUTSIDE) {
    const g = gate(l);
    assert.ok(g.outside, `${l}: ${JSON.stringify(g)}`);
  }
});

// a harness name the line rebinds before the assignment is no folder any more: quoted and unquoted, scratch and out
const REBINDS = (name: string, v: string, n: string): string[] => [
  `export ${name}=/etc; ${v}; echo hi > "$${n}/f" | cat`,
  `${name}=/etc; ${v}; echo hi > "$${n}/f" | cat`,
  `read ${name}; ${v}; echo hi > "$${n}/f" | cat`,
  `declare ${name}=/etc; ${v}; echo hi > "$${n}/f" | cat`,
  `unset ${name}; ${v}; echo hi > "$${n}/f" | cat`,
  `env -u ${name} sh -c '${v}; echo hi > "$${n}/f" | cat'`,
  `env -i sh -c '${v}; echo hi > "$${n}/f" | cat'`,
];
test("a rebound harness name never resolves through an assignment", { skip: posixOnly }, () => {
  const lines = [
    ...["S=$FOREMAN_SCRATCH", 'S="$FOREMAN_SCRATCH"'].flatMap((v) => REBINDS("FOREMAN_SCRATCH", v, "S")),
    ...["O=$FOREMAN_OUT", 'O="$FOREMAN_OUT"'].flatMap((v) => REBINDS("FOREMAN_OUT", v, "O")),
  ];
  for (const l of lines) {
    const g = gate(l);
    assert.ok(g.outside, `${l}: ${JSON.stringify(g)}`);
  }
});

test("OUT with none bound, and a literal path outside every own area, stay write-outside", { skip: posixOnly }, () => {
  for (const l of [`O="$FOREMAN_OUT"; echo hi > "$O/f" | cat`, `O=$FOREMAN_OUT; echo hi > "$O/f" | cat`]) {
    const g = gate(l, { scratch: [scr], out: undefined });
    assert.ok(g.outside, `${l}: ${JSON.stringify(g)}`);
  }
  assert.ok(gate(`S="/var/elsewhere"; echo hi > "$S/f" | cat`).outside);
});
