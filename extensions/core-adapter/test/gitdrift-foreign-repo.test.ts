// GitDriftWatch.gate routes by the repository of the call's folder: another clone, a submodule worktree or any foreign repository is
// compared with its own stored picture; the session's picture is never read for or overwritten by it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitDriftWatch, locateRepo, stateFileFor, type DriftAskEnv } from "../gitdrift.ts";

const home = fs.realpathSync.native(os.tmpdir());
const noop = (): void => {};
const NOUI: DriftAskEnv = { mode: "print", hasUI: false };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function ui(answer: boolean): { env: DriftAskEnv; msgs: string[] } {
  const msgs: string[] = [];
  return { msgs, env: { mode: "tui", hasUI: true, confirm: async (_t, m) => (msgs.push(m), answer) } };
}
const never: DriftAskEnv = { mode: "tui", hasUI: true, confirm: async (_t, m) => assert.fail(`unexpected dialog: ${m}`) };

interface Rig {
  base: string;
  stateDir: string;
  m: string;
  s: string;
  w: string;
  c: string;
}

/** M (session repo) with an absorbed submodule S (+ linked worktree W of S) and a separate clone C of M. */
function rig(t: { after(fn: () => void): void }): Rig {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-foreign-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sub = path.join(base, "sub-origin");
  fs.mkdirSync(sub);
  git(sub, "init", "-q");
  fs.writeFileSync(path.join(sub, "f"), "1");
  git(sub, "add", "f");
  git(sub, "commit", "-qm", "s");
  const m = path.join(base, "m");
  fs.mkdirSync(m);
  git(m, "init", "-q");
  fs.writeFileSync(path.join(m, "g"), "1");
  git(m, "add", "g");
  git(m, "commit", "-qm", "m");
  git(m, "submodule", "add", "-q", sub, "S");
  git(m, "commit", "-qm", "sub");
  const s = path.join(m, "S");
  const w = path.join(base, "w");
  git(s, "worktree", "add", "-q", "-b", "wb", w);
  const c = path.join(base, "c");
  git(base, "clone", "-q", m, c);
  const stateDir = path.join(base, "state");
  return { base, stateDir, m, s, w, c };
}

const bound = (r: Rig): GitDriftWatch => {
  const w = new GitDriftWatch();
  w.bind(r.stateDir, r.m, home);
  return w;
};
const file = (r: Rig, repo: string): string => stateFileFor(r.stateDir, "gitdrift", locateRepo(repo)!.commonDir);
const bytes = (f: string): string => fs.readFileSync(f, "utf8");
const fsmon = (repo: string): void => void git(repo, "config", "core.fsmonitor", "true");

test("1. absorbed submodule worktree: alternating calls never ask and leave the session file alone", async (t) => {
  const r = rig(t);
  assert.ok(locateRepo(r.w)!.commonDir.includes(`${path.sep}modules${path.sep}`));
  const nested = path.join(r.m, ".git", "modules", "S", "modules", "N");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "config"), "[core]\n\trepositoryformatversion = 0\n");
  const w = bound(r);
  const sess = file(r, r.m);
  const before = bytes(sess);
  assert.equal(await w.gate(r.w, home, "x", never, noop), undefined);
  assert.equal(bytes(sess), before);
  assert.equal(await w.gate(r.m, home, "x", never, noop), undefined);
  assert.equal(await w.gate(r.w, home, "x", never, noop), undefined);
  assert.equal(bytes(sess), before);
  assert.ok(fs.existsSync(file(r, r.w)));
});

test("2. separate clone: first sight is silent and the session is not disturbed", async (t) => {
  const r = rig(t);
  git(r.c, "remote", "set-url", "origin", "https://example.invalid/other.git");
  const w = bound(r);
  assert.equal(await w.gate(r.c, home, "x", never, noop), undefined);
  assert.equal(await w.gate(r.m, home, "x", never, noop), undefined);
  assert.equal(await w.gate(r.c, home, "x", never, noop), undefined);
});

test("3. linked worktree of the session repo is compared with the session picture", async (t) => {
  const r = rig(t);
  const l = path.join(r.base, "l");
  git(r.m, "worktree", "add", "-q", "-b", "lb", l);
  const w = bound(r);
  fsmon(r.m);
  const res = await w.gate(l, home, "x", NOUI, noop);
  assert.ok(res && "block" in res && /fsmonitor/.test(res.reason), JSON.stringify(res));
});

test("4. real drift in the foreign repo asks about it only", async (t) => {
  const r = rig(t);
  const w = bound(r);
  assert.equal(await w.gate(r.c, home, "x", never, noop), undefined);
  const sess = file(r, r.m);
  const sessBytes = bytes(sess);
  const cf = file(r, r.c);
  const cBytes = bytes(cf);
  fsmon(r.c);
  const b = await w.gate(r.c, home, "x", NOUI, noop);
  assert.ok(b && /fsmonitor/.test(b.reason));
  const d = ui(false);
  assert.ok(await w.gate(r.c, home, "x", d.env, noop));
  assert.equal(bytes(cf), cBytes);
  const d2 = ui(false);
  assert.ok(await w.gate(r.c, home, "x", d2.env, noop));
  assert.equal(d2.msgs.length, 1);
  const ok = ui(true);
  assert.equal(await w.gate(r.c, home, "x", ok.env, noop), undefined);
  assert.notEqual(bytes(cf), cBytes);
  assert.equal(await w.gate(r.c, home, "x", never, noop), undefined);
  assert.equal(bytes(sess), sessBytes);
  assert.equal(await w.gate(r.m, home, "x", never, noop), undefined);
});

test("5. after() on a foreign call updates the foreign file, not the session file", async (t) => {
  const r = rig(t);
  const w = bound(r);
  assert.equal(await w.gate(r.c, home, "x", never, noop, "call1"), undefined);
  const sess = file(r, r.m);
  const sessBytes = bytes(sess);
  const cBytes = bytes(file(r, r.c));
  git(r.c, "config", "user.nickname", "zed");
  w.after(r.m, home, "call1");
  assert.notEqual(bytes(file(r, r.c)), cBytes);
  assert.equal(bytes(sess), sessBytes);
});

test("6. relative core.hooksPath in a foreign repo: a planted hook is named, other tops are first sight", async (t) => {
  const r = rig(t);
  git(r.c, "config", "core.hooksPath", ".husky");
  fs.mkdirSync(path.join(r.c, ".husky"));
  fs.writeFileSync(path.join(r.c, ".husky", "pre-commit"), "#!/bin/sh\n");
  git(r.c, "add", ".husky");
  git(r.c, "commit", "-qm", "husky");
  const c2 = path.join(r.base, "c2");
  git(r.c, "worktree", "add", "-q", "-b", "cb", c2);
  const w = bound(r);
  assert.equal(await w.gate(r.c, home, "x", never, noop), undefined);
  assert.equal(await w.gate(c2, home, "x", never, noop), undefined);
  fs.writeFileSync(path.join(c2, ".husky", "pre-push"), "#!/bin/sh\n");
  const b2 = await w.gate(c2, home, "x", NOUI, noop);
  assert.ok(b2 && /hooks: added pre-push/.test(b2.reason), JSON.stringify(b2));
  fs.unlinkSync(path.join(c2, ".husky", "pre-push"));
  fs.writeFileSync(path.join(r.c, ".husky", "pre-push"), "#!/bin/sh\n");
  const b = await w.gate(r.c, home, "x", NOUI, noop);
  assert.ok(b && /hooks: added pre-push/.test(b.reason), JSON.stringify(b));
  const t2 = await w.gateTargetRepo(r.stateDir, r.c, r.m, home, "x", NOUI, noop);
  assert.ok(t2 && /hooks: added pre-push/.test(t2.reason), JSON.stringify(t2));
});

test("7. absorbed submodule first sight runs the session check; a planted hook in a clone is trusted", async (t) => {
  const r = rig(t);
  const w = bound(r);
  const hooks = path.join(r.m, ".git", "modules", "S", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\n");
  const b = await w.gate(r.w, home, "x", NOUI, noop);
  assert.ok(b && /pre-push/.test(b.reason), JSON.stringify(b));
  const ok = ui(true);
  assert.equal(await w.gate(r.w, home, "x", ok.env, noop), undefined);
  assert.equal(ok.msgs.length, 1);
  assert.equal(await w.gate(r.w, home, "x", never, noop), undefined);
  assert.equal(await w.gate(r.m, home, "x", never, noop), undefined);
  fs.mkdirSync(path.join(r.c, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(r.c, ".git", "hooks", "pre-push"), "#!/bin/sh\n");
  assert.equal(await w.gate(r.c, home, "x", never, noop), undefined);
});

test("8. absorbed submodule, later drift: one dialog for both pictures, deny changes neither", async (t) => {
  const r = rig(t);
  const w = bound(r);
  assert.equal(await w.gate(r.w, home, "x", never, noop), undefined);
  const hooks = path.join(r.m, ".git", "modules", "S", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "post-checkout"), "#!/bin/sh\n");
  const sf = file(r, r.m);
  const wf = file(r, r.w);
  const [sb, wb] = [bytes(sf), bytes(wf)];
  const no = ui(false);
  const d = await w.gate(r.w, home, "x", no.env, noop);
  assert.ok(d && /post-checkout/.test(d.reason));
  assert.equal(no.msgs.length, 1);
  assert.ok(/post-checkout/.test(no.msgs[0]));
  assert.deepEqual([bytes(sf), bytes(wf)], [sb, wb]);
  const yes = ui(true);
  assert.equal(await w.gate(r.w, home, "x", yes.env, noop), undefined);
  assert.equal(yes.msgs.length, 1);
  assert.notEqual(bytes(sf), sb);
  assert.notEqual(bytes(wf), wb);
  assert.equal(await w.gate(r.m, home, "x", never, noop), undefined);
  assert.equal(await w.gate(r.w, home, "x", never, noop), undefined);
});
