// Item 6: a relative write after a `cd` the parser cannot follow (the line reassigns FOREMAN_SCRATCH first) is refused as before; only the text changes:
// it says the folder is unknown, names the word as written and the literal scratch path, and never a worktree path the line did not write to.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { baseFloorEnv, gateEvaluate } from "../gate.ts";
import { mkTestTmp } from "./_tmpbase.ts";

const base = fs.realpathSync(mkTestTmp("pf-unk-cwd-"));
const wt = path.join(base, "wt");
const scr = path.join(base, "tmp", "pi-foreman-scratch", "mine");
for (const d of [wt, scr]) fs.mkdirSync(d, { recursive: true });
after(() => fs.rmSync(base, { recursive: true, force: true }));

type V = { block?: boolean; rule?: string; reason?: string } | undefined;
const run = (command: string): V =>
  gateEvaluate("bash", { command }, wt, {
    env: (c) => baseFloorEnv(c, { child: true }),
    roots: () => ({ worktree: wt, scratch: [scr], tmp: [], scratchBase: path.join(base, "tmp", "pi-foreman-scratch"), owned: [], install: [], roundFlow: [], handoffs: [], child: true, role: "builder", tmpAccess: false }),
  }).result as V;

// a win32 path has backslashes, which the shell parser reads as escapes: the commands spell the scratch dir with `/` there (as gate-child-scratch-missing.test.ts does)
const slash = (p: string): string => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const PRE = "FOREMAN_SCRATCH=$FOREMAN_SCRATCH node -e 1; cd $FOREMAN_SCRATCH; ";
const refusedText = (v: V): string => /Refused: (.*?)\. Sanctioned targets/s.exec(v?.reason ?? "")?.[1] ?? "";

for (const [line, word] of [[PRE + "mkdir out", "out"], [PRE + "tar -xf x.tar", "."], [PRE + "npm install", "."]] as const) {
  test(`${line.slice(PRE.length)} after an unknown cd: still refused, text says the folder is unknown and gives the scratch path`, () => {
    const v = run(line);
    assert.equal(v?.block, true);
    assert.equal(v?.rule, "child-write-outside");
    const t = refusedText(v);
    assert.match(t, /unknown/);
    if (word) assert.ok(t.includes(`\`${word}\``), t);
    assert.ok(t.includes(`$FOREMAN_SCRATCH/<name> (${scr}/<name>)`), t);
    assert.ok(!t.split("(worktree")[0].includes(wt) && !t.includes(`${wt}/out`) && !t.includes(`${wt},`), t); // the write roots list names the worktree, the target never
    assert.ok(!/, which is outside every write root/.test(t), t);
  });
}

test("a known absolute cd into scratch keeps its allow", () => {
  const v = run(`cd ${slash(scr)} && mkdir out`);
  assert.ok(!v?.block, JSON.stringify(v));
});

test("an absolute outside target keeps the old text", () => {
  const v = run("touch /etc/x");
  assert.equal(v?.rule, "child-write-outside");
  // the gate resolves the absolute target against the child's worktree, so the expectation resolves against the same base (on win32 the worktree's drive, not the test process cwd's)
  assert.ok((v?.reason ?? "").includes(`Refused: ${path.resolve(wt, "/etc/x")}, which is outside every write root`), v?.reason);
});

test("a relative write after an unreadable cd word (cd \"$X\" && touch f) says the folder is unknown and names f, not the worktree", () => {
  const t = refusedText(run('cd "$X" && touch f'));
  assert.match(t, /^a write to `f` after a `cd` whose folder is unknown/);
  assert.ok(!t.split("(worktree")[0].includes(wt), t);
});

test("the refusal text does not claim the line reassigns a variable or runs code (a plain cd \"$X\" does neither)", () => {
  for (const line of ['cd "$X" && touch f', PRE + "mkdir out"]) {
    const t = refusedText(run(line));
    assert.match(t, /unknown/);
    assert.ok(!/reassigns a variable|runs code/.test(t), t);
  }
});
