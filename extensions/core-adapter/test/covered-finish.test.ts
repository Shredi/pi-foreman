// Ledger worktree-containment, part 1: the finish gate leaves out a clean checkout whose HEAD is inside the recorded PASS head of another checkout that stands.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { coveredDropped, type ReviewGates } from "../reviewgates.ts";
import { coveredByHead } from "../settled.ts";
import { build, end, git, launch, settle, setup, tick, worktree } from "./_hsrig.ts";
import type { Rig } from "./_hsrig.ts";

const real = (p: string) => fs.realpathSync.native(p);
const NOPE = { last: null, revised: true } as const;

test("coveredDropped: only a non-standing, non-FAIL entry that the fact covers by a standing entry is left out", () => {
  const g: ReviewGates = {
    "/stand": { last: "pass", revised: false },
    "/stand2": { last: "pass", revised: false },
    "/stale": { last: "pass", revised: true },
    "/built": { ...NOPE },
    "/none": { last: "none", revised: false },
    "/fail": { last: "fail", revised: false, failAt: 3 },
    "/failed": { last: "none", revised: false, failed: true },
    "": { ...NOPE },
  };
  const all = coveredDropped(g, () => "/stand");
  assert.deepEqual(all.covered.map(([k]) => k).sort(), ["/built", "/none", "/stale"]);
  assert.ok(all.covered.every(([, by]) => by === "/stand"));
  assert.deepEqual(Object.keys(all.gates).sort(), ["", "/fail", "/failed", "/stand", "/stand2"]);
  assert.equal(all.gates["/stand"], g["/stand"], "a standing PASS is untouched");
  assert.deepEqual(coveredDropped(g, () => null).covered, []);
  assert.deepEqual(coveredDropped(g, (k) => (k === "/built" ? "/stand" : null)).covered, [["/built", "/stand"]], "only the keys the fact names");
  assert.deepEqual(coveredDropped(g, () => "/stale").covered, [], "covered only by an entry that stands");
  assert.deepEqual(coveredDropped(g, () => "/fail").covered, [], "a FAIL entry never covers");
  assert.deepEqual(coveredDropped(g, (k) => k).covered, [], "never by itself");
  assert.deepEqual(coveredDropped({ ...g, "": { last: "pass", revised: false } }, () => "").covered, [], "the session-wide entry covers nothing");
});

test("coveredByHead: clean and an ancestor of a given head; the index of the head that holds it", async (t) => {
  const { w } = await setup(t);
  const b = worktree(w, "wtb");
  const scratch = path.join(b, "..", "scratch");
  const base = git(w.project, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(b, "b.txt"), "b\n");
  git(b, "add", "-A");
  git(b, "commit", "-q", "-m", "b");
  const bHead = git(b, "rev-parse", "HEAD");
  assert.equal(await coveredByHead(b, [base], scratch), -1, "base does not hold the commit");
  assert.equal(await coveredByHead(b, [base, bHead], scratch), 1);
  assert.equal(await coveredByHead(b, [], scratch), -1);
  assert.equal(await coveredByHead(b, ["not-a-sha"], scratch), -1);
  assert.equal(await coveredByHead(b, ["0123456789abcdef0123456789abcdef01234567"], scratch), -1, "an unknown object fails closed");
  fs.writeFileSync(path.join(b, "dirty.txt"), "x\n");
  assert.equal(await coveredByHead(b, [bHead], scratch), -1, "dirty");
});

async function rig(t: Parameters<typeof setup>[0]) {
  const s = await setup(t);
  const b = worktree(s.w, "wtb");
  s.w.state.answer = "allow once"; // a launch in another checkout asks the gate
  return { ...s, b };
}
const builder = async (a: Rig, cwd: string, file: string) => {
  const r = await launch(a, "builder", "build the widget", { cwd });
  assert.equal(r.blocked, null, String(r.blocked));
  fs.writeFileSync(path.join(cwd, file), "export const x = 1;\n");
  await end(a, r, "builder", "done", cwd);
};
const commitAll = (dir: string, msg = "work") => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
};
/** A builder worktree with a commit, merged into the own checkout, which is then reviewed (PASS head contains it). */
async function merged(a: Rig, project: string, b: string) {
  await builder(a, b, "b.ts");
  commitAll(b);
  git(project, "merge", "-q", "--no-edit", "wtb");
  await build(a);
  await tick(300);
}

test("a builder worktree merged into the reviewed checkout is left out at finish, with one notice", async (t) => {
  const { a, w, b } = await rig(t);
  await merged(a, w.project, b);
  assert.equal(await settle(a), "");
  assert.equal(w.notes.filter((n) => n.includes(`${real(b)}: contained in the reviewed head of`)).length, 1, w.notes.join("\n"));
  assert.equal(await settle(a), "");
  assert.equal(w.notes.filter((n) => n.includes("contained in the reviewed head")).length, 1, "one notice per checkout");
});

test("an extra commit in the worktree keeps it open", async (t) => {
  const { a, w, b } = await rig(t);
  await merged(a, w.project, b);
  fs.writeFileSync(path.join(b, "more.txt"), "more\n");
  commitAll(b, "more");
  assert.ok((await settle(a)).includes(`${real(b)}: built, no review yet`));
});

test("a dirty worktree keeps it open", async (t) => {
  const { a, w, b } = await rig(t);
  await merged(a, w.project, b);
  fs.writeFileSync(path.join(b, "dirty.txt"), "x\n");
  assert.ok((await settle(a)).includes(real(b)));
});

test("a worktree whose last verdict was FAIL stays open, even when contained", async (t) => {
  const { a, w, b } = await rig(t);
  await merged(a, w.project, b);
  await end(a, await launch(a, "reviewer", "[pre-pr] review the branch", { cwd: b }), "reviewer", "1. FAIL src/x.ts:1 broken\nOverall verdict: FAIL", b);
  const text = await settle(a);
  assert.match(text, /requires reviewer/);
  assert.ok(text.includes(real(b)), text);
});

test("a commit made in the reviewed checkout after its PASS does not cover the worktree", async (t) => {
  const { a, w, b } = await rig(t);
  await builder(a, b, "b.ts");
  commitAll(b);
  await build(a);
  await tick(300);
  git(w.project, "merge", "-q", "--no-edit", "wtb"); // merged only after the PASS: the recorded head lacks it
  assert.ok((await settle(a)).includes(real(b)));
});
