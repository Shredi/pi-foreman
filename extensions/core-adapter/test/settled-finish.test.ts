// Ledger finish-stale-checkouts: the finish gate leaves out a clean checkout whose state is already in the default branch, and a refusal names the checkout without a standing PASS.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openPathList, openPathNote, settledDropped, type ReviewGates } from "../reviewgates.ts";
import { isSettled } from "../settled.ts";
import { build, end, git, launch, settle, setup, tick, worktree } from "./_hsrig.ts";
import type { Rig } from "./_hsrig.ts";

const real = (p: string) => fs.realpathSync.native(p);
const NOPE = { last: null, revised: true } as const;

// ---------------------------------------------------------------- T7: the pure view

test("settledDropped: a non-standing, non-FAIL entry that is settled is left out; everything else stays", () => {
  const g: ReviewGates = {
    "/stand": { last: "pass", revised: false },
    "/stale": { last: "pass", revised: true },
    "/built": { ...NOPE },
    "/none": { last: "none", revised: false },
    "/fail": { last: "fail", revised: false, failAt: 3 },
    "/failed": { last: "none", revised: false, failed: true },
    "": { ...NOPE },
  };
  const all = settledDropped(g, () => true);
  assert.deepEqual(all.settled.sort(), ["/built", "/none", "/stale"]);
  assert.deepEqual(Object.keys(all.gates).sort(), ["", "/fail", "/failed", "/stand"]);
  assert.deepEqual(settledDropped(g, () => false).settled, []);
  assert.equal(settledDropped(g, () => false).gates["/stale"], g["/stale"]);
  assert.deepEqual(settledDropped(g, (k) => k === "/built").settled, ["/built"], "only the keys the fact names");
  assert.equal(all.gates["/stand"], g["/stand"], "a standing PASS is untouched");
});

test("openPathNote / openPathList: the own checkout, the session-wide one, none; side checkouts are left to openHint", () => {
  const o = { cwd: "/p", own: "/p" };
  assert.equal(openPathNote({ "/p": { ...NOPE } }, o), "Checkout without a standing PASS: . (built, no review yet).");
  assert.equal(openPathNote({ "": { ...NOPE } }, o), "Checkout without a standing PASS: unknown checkout (built, no review yet).");
  assert.equal(openPathNote({}, o), "No reviewer PASS stands in any checkout.");
  assert.equal(openPathNote({ "/p": { ...NOPE }, "/q": { ...NOPE } }, o), "", "several open keys: openHint names them");
  assert.equal(openPathNote({ "/q": { ...NOPE } }, o), "", "a side checkout: openHint names it");
  assert.equal(openPathList({ "/p": { ...NOPE }, "/q": { ...NOPE } }, o), " (checkouts without a standing PASS: ., /q)");
  assert.equal(openPathList({}, o), " (No reviewer PASS stands in any checkout.)");
});

test("openPathNote / openPathList: an own or session-wide entry whose hint already gives a reason adds nothing", () => {
  const o = { cwd: "/p", own: "/p" };
  const FAIL = { last: "fail", revised: false, failAt: 1 } as const;
  const REV = { last: "pass", revised: true } as const;
  const cases: ReviewGates[] = [{ "/p": { ...FAIL } }, { "": { ...FAIL } }, { "/p": { ...REV } }];
  for (const g of cases) {
    assert.equal(openPathNote(g, o), "");
    assert.equal(openPathList(g, o), "");
  }
});

// ---------------------------------------------------------------- T8: the git fact

function repo(t: { after(fn: () => void): void }) {
  const root = real(fs.mkdtempSync(path.join(os.tmpdir(), "pf-settled-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, "origin.git");
  const main = path.join(root, "main");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  fs.mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(main, "a.txt"), "1\n2\n3\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "seed");
  git(main, "remote", "add", "origin", origin);
  const push = (dir: string, spec: string) => git(dir, "-c", `url.${origin}.pushInsteadOf=${origin}`, "push", "-q", "origin", spec);
  push(main, "main");
  git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const scratch = path.join(root, "scratch");
  const wt = (name: string) => {
    const d = path.join(root, name);
    git(main, "worktree", "add", "-q", "-b", name, d);
    return d;
  };
  const commit = (dir: string, file: string, text: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `edit ${file}`);
  };
  const land = (spec: string) => {
    push(main, spec);
    git(main, "fetch", "-q", "origin");
  };
  return { root, main, scratch, wt, commit, land, push };
}

test("isSettled: clean and an ancestor of origin/HEAD", async (t) => {
  const r = repo(t);
  assert.equal(await isSettled(r.main, r.scratch), true, "the seed itself");
  const b = r.wt("b");
  r.commit(b, "b.txt", "b\n");
  assert.equal(await isSettled(b, r.scratch), false, "a commit origin does not have");
  r.land("b:main");
  assert.equal(await isSettled(b, r.scratch), true, "fast-forward merged");
  fs.writeFileSync(path.join(b, "dirty.txt"), "x\n");
  assert.equal(await isSettled(b, r.scratch), false, "an untracked file");
});

test("isSettled: a squash-merged branch is settled, one with an extra commit is not", async (t) => {
  const r = repo(t);
  const b = r.wt("b");
  r.commit(b, "b.txt", "b\n");
  r.commit(b, "c.txt", "c\n");
  const tree = git(b, "rev-parse", "HEAD^{tree}");
  const squash = git(b, "commit-tree", tree, "-p", git(r.main, "rev-parse", "main"), "-m", "squash");
  r.land(`${squash}:refs/heads/main`);
  assert.notEqual(git(b, "merge-base", "HEAD", "origin/main"), git(b, "rev-parse", "HEAD"), "not an ancestor");
  assert.equal(await isSettled(b, r.scratch), true);
  r.commit(b, "d.txt", "d\n");
  assert.equal(await isSettled(b, r.scratch), false, "an extra commit");
});

test("isSettled: no origin/HEAD, a merge conflict, a non-git directory and a missing directory are not settled", async (t) => {
  const r = repo(t);
  const b = r.wt("b");
  r.commit(b, "a.txt", "1\nB\n3\n");
  const c = r.wt("c");
  r.commit(c, "a.txt", "1\nC\n3\n");
  git(c, "-c", `url.${path.join(r.root, "origin.git")}.pushInsteadOf=${path.join(r.root, "origin.git")}`, "push", "-q", "origin", "c:main");
  git(r.main, "fetch", "-q", "origin");
  assert.equal(await isSettled(b, r.scratch), false, "conflicting change");
  assert.equal(await isSettled(c, r.scratch), true);
  git(r.main, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  assert.equal(await isSettled(c, r.scratch), false, "no origin/HEAD");
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "pf-nogit-"));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.equal(await isSettled(plain, r.scratch), false);
  assert.equal(await isSettled(path.join(r.root, "missing"), r.scratch), false);
});

// ---------------------------------------------------------------- the finish gate, end to end

async function rig(t: Parameters<typeof setup>[0], ceremony?: Record<string, unknown>) {
  const s = await setup(t, { remote: true, ceremony });
  const origin = path.join(s.root, "origin.git");
  git(s.w.project, "fetch", "-q", "origin"); // the seed push went through the rewritten url: no tracking ref yet
  git(s.w.project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const b = worktree(s.w, "wtb");
  s.w.state.answer = "allow once"; // a launch in another checkout asks the gate
  const land = (dir: string, spec: string) => {
    git(dir, "-c", `url.${origin}.pushInsteadOf=${origin}`, "push", "-q", "origin", spec);
    git(s.w.project, "fetch", "-q", "origin");
  };
  return { ...s, b, land };
}
const builder = async (a: Rig, cwd: string, file = `built-${Math.random().toString(36).slice(2)}.ts`) => {
  const r = await launch(a, "builder", "build the widget", { cwd });
  assert.equal(r.blocked, null, String(r.blocked));
  fs.writeFileSync(path.join(cwd, file), "export const x = 1;\n");
  await end(a, r, "builder", "done", cwd);
};
const review = async (a: Rig, verdict: string, cwd: string) => end(a, await launch(a, "reviewer", "[pre-pr] review the branch", { cwd }), "reviewer", verdict, cwd);
const commitAll = (dir: string, msg = "work") => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
};

test("T1 a removed worktree is dropped: no review stands anywhere, and the refusal does not name it", async (t) => {
  const { a, w, b } = await rig(t);
  await builder(a, b);
  git(w.project, "worktree", "remove", "--force", b);
  const text = await settle(a);
  assert.match(text, /requires reviewer/);
  assert.ok(text.endsWith("No reviewer PASS stands in any checkout."), text);
  assert.ok(!text.includes("wtb"), text);
});

test("T2 a merged worktree no longer blocks while a PASS stands in the own checkout; unmerged, dirty and extra-commit states still refuse and name the path", async (t) => {
  const { a, w, b, land } = await rig(t);
  await build(a);
  await tick(300);
  assert.equal(await settle(a), "", "A: PASS stands");
  await builder(a, b);
  const open = await settle(a);
  assert.ok(open.includes(`${real(b)}: built, no review yet`), open);
  commitAll(b);
  land(b, "wtb:main");
  fs.writeFileSync(path.join(b, "dirty.txt"), "x\n");
  assert.ok((await settle(a)).includes(real(b)), "merged but dirty: still refused");
  fs.rmSync(path.join(b, "dirty.txt"));
  assert.equal(await settle(a), "", "merged and clean: left out");
  assert.equal(w.notes.filter((n) => n.includes("no own changes (clean, in origin/main)")).length, 1, w.notes.join("\n"));
  assert.equal(await settle(a), "");
  assert.equal(w.notes.filter((n) => n.includes("no own changes")).length, 1, "one notice per checkout");
});

test("T2 an extra commit that origin lacks keeps the checkout open", async (t) => {
  const { a, b, land } = await rig(t);
  await build(a);
  await tick(300);
  await builder(a, b);
  commitAll(b);
  land(b, "wtb:main");
  fs.writeFileSync(path.join(b, "more.txt"), "more\n");
  commitAll(b, "more");
  assert.ok((await settle(a)).includes(`${real(b)}: built, no review yet`));
});

test("T2s a squash-merged worktree is left out", async (t) => {
  const { a, w, b, land } = await rig(t);
  await build(a);
  await tick(300);
  await builder(a, b);
  fs.writeFileSync(path.join(b, "second.ts"), "export const y = 2;\n");
  commitAll(b);
  const squash = git(b, "commit-tree", git(b, "rev-parse", "HEAD^{tree}"), "-p", git(w.project, "rev-parse", "origin/main"), "-m", "squash");
  land(w.project, `${squash}:refs/heads/main`);
  assert.equal(await settle(a), "");
});

test("T3 a main checkout recorded as built, with nothing of its own, does not demand a review while a PASS stands elsewhere; the refusal names it until then", async (t) => {
  const { a, w, b, root } = await rig(t, { requireTriage: false, foremanEdits: "bounded" });
  await build(a, {}, b);
  await tick(300);
  git(w.project, "commit", "-q", "--allow-empty", "-m", "own"); // the own checkout is not inside b's reviewed head (the covered drop); only in the default branch once landed
  git(w.project, "-c", `url.${path.join(root, "origin.git")}.pushInsteadOf=${path.join(root, "origin.git")}`, "push", "-q", "origin", "HEAD:main");
  git(w.project, "fetch", "-q", "origin");
  const file = path.join(w.project, ".gitignore"); // a write without dirtying the landed checkout
  const content = fs.readFileSync(file, "utf8");
  await a.fileCall("write", { path: file, content }, () => fs.writeFileSync(file, content));
  git(w.project, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  const text = await settle(a);
  assert.match(text, /requires reviewer/);
  assert.ok(text.endsWith("Checkout without a standing PASS: . (built, no review yet)."), text);
  git(w.project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  assert.equal(await settle(a), "");
});

test("T4 a FAIL entry is never settled, even clean and merged", async (t) => {
  const { a, b, land } = await rig(t);
  await build(a);
  await tick(300);
  await builder(a, b);
  commitAll(b);
  land(b, "wtb:main");
  await review(a, "1. FAIL src/x.ts:1 broken\nOverall verdict: FAIL", b);
  const text = await settle(a);
  assert.match(text, /requires reviewer/);
  assert.ok(text.includes(real(b)), text);
});

test("T5 every entry settled and the PASS stale: no PASS stands, the refusal says so", async (t) => {
  const { a, b, land } = await rig(t);
  await build(a, {}, b);
  await tick(300);
  await builder(a, b);
  commitAll(b);
  land(b, "wtb:main");
  const text = await settle(a);
  assert.match(text, /requires reviewer/);
  assert.ok(text.endsWith("No reviewer PASS stands in any checkout."), text);
});

test("T6 the incomplete text lists the paths in pass mode, not in verdict mode", async (t) => {
  const run = async (cfg: Record<string, unknown>) => {
    const s = await setup(t, { remote: true, ceremony: cfg });
    s.w.state.answer = "allow once";
    await builder(s.a, s.w.project);
    await settle(s.a);
    await settle(s.a);
    const r = (await s.a.fire("agent_before_settle", { outcome: "completed", entries: [] })) as { entries?: { customType?: string; content?: string }[] } | undefined;
    return (r?.entries ?? []).find((e) => e.customType === "pi-foreman-ceremony-incomplete")?.content ?? "";
  };
  assert.match(await run({}), /missing reviewer \(checkouts without a standing PASS: \.\)$/);
  const verdict = await run({ reviewGate: "verdict" });
  assert.match(verdict, /finished with ceremony incomplete: missing reviewer$/);
});
