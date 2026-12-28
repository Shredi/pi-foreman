// D118: a foreman session started by hand in a primary checkout gets its own linked worktree at its first builder launch (sessionfolder.ts).
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { roundWorktrees } from "../roundsurface.ts";
import * as sessionFolder from "../sessionfolder.ts";
import { folderSlug, primaryCheckout, FETCH_TIMEOUT_MS } from "../sessionfolder.ts";
import { tick, world } from "./_r46world.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { r11Rig, reviewAllowOpts } from "./_r11rig.ts";
import { BARE_ORIGIN_OFF, gitTemplate } from "./_git-template.ts";

type Rig = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();

type Origin = "ahead" | "broken" | "none";
const originTemplate = (origin: Origin) => gitTemplate(os.tmpdir, (root) => {
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(project, ".gitignore"), ".workflow/\n");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "seed");
  if (origin === "none") return "";
  const bare = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  for (const [k, v] of BARE_ORIGIN_OFF) git(root, "--git-dir", bare, "config", k, v);
  git(project, "remote", "add", "origin", bare);
  git(project, "push", "-q", "origin", "main");
  git(project, "remote", "set-head", "origin", "main");
  const other = path.join(root, "other");
  git(root, "clone", "-q", bare, other);
  fs.writeFileSync(path.join(other, "newer.txt"), "newer\n");
  git(other, "add", "-A");
  git(other, "commit", "-q", "-m", "newer");
  git(other, "push", "-q", "origin", "main");
  const originTip = git(other, "rev-parse", "HEAD");
  rmTestTmp(other);
  if (origin === "broken") git(project, "remote", "set-url", "origin", path.join(root, "gone.git"));
  return originTip;
});
const templates = { none: originTemplate("none"), ahead: originTemplate("ahead"), broken: originTemplate("broken") };

/** A standard-tier world over a real repo on `main`; `origin` (a bare repo) gets one commit more than the local `main`. */
async function setup(t: Parameters<typeof world>[0], o: { origin?: Origin; tier?: string; linked?: boolean; child?: boolean; remote?: boolean; headless?: boolean; realGit?: boolean } = {}) {
  const w = world(t, { git: o.realGit ? "real" : "files", ceremony: { default: o.tier ?? "standard" }, headless: o.headless ?? false });
  const root = path.dirname(w.project);
  const origin = o.origin ?? "none";
  const copy = templates[origin].copy();
  const project = path.join(copy.root, "project");
  const dotGit = path.join(w.project, ".git");
  fs.rmSync(dotGit, { recursive: true });
  fs.renameSync(path.join(project, ".git"), dotGit);
  fs.renameSync(path.join(project, ".gitignore"), path.join(w.project, ".gitignore"));
  if (origin !== "none") {
    fs.renameSync(path.join(copy.root, "origin.git"), path.join(root, "origin.git"));
    // The template relinks to copy.root; the world moves the copy into its own root.
    git(w.project, "remote", "set-url", "origin", path.join(root, origin === "ahead" ? "origin.git" : "gone.git"));
  }
  rmTestTmp(copy.root);
  if (o.linked) {
    // the session's folder is a linked worktree of another checkout: its .git file replaces the project's
    const linked = path.join(root, "linked");
    git(w.project, "worktree", "add", "-q", "-b", "lk", linked);
    fs.rmSync(path.join(w.project, ".git"), { recursive: true });
    fs.copyFileSync(path.join(linked, ".git"), path.join(w.project, ".git"));
  }
  const a = await w.adapter("startup");
  await a.command("ceremony", o.tier ?? "standard");
  await a.writeLedger(`# Ledger: x\nTier: ${o.tier ?? "standard"}\n\n- [ ] 1. item\n`);
  const stateDir = path.join(root, "agent", "pi-foreman", "state");
  const slug = `s-${(a.ctx.sessionManager.getSessionId() as string).slice(0, 8)}`;
  return { w, a, root, originTip: copy.built, stateDir, slug, sid: a.ctx.sessionManager.getSessionId() as string };
}

/** A launch through the adapter; `input` is what the hooks left of it, `note` the text the result gained. */
async function launch(a: Rig, input: Record<string, unknown>) {
  const id = `f${Math.random().toString(36).slice(2, 8)}`;
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const res = (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { block?: boolean; reason?: string } | undefined;
  if (res?.block) return { blocked: res.reason ?? "blocked", input, note: "" };
  const r = (await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false })) as { content?: { text?: string }[] } | undefined;
  return { blocked: null as string | null, input, note: (r?.content ?? []).map((c) => c.text ?? "").join("\n") };
}
const builder = (a: Rig, extra: Record<string, unknown> = {}) => launch(a, { agent: "builder", task: "build the widget", ...extra });
const worktrees = (dir: string) => git(dir, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "));

test("folderSlug: the session name lowercased, other runs as `-`, 40 characters, the id for an empty or reserved name", () => {
  assert.equal(folderSlug("My Big_Session!! v2", "abcdef1234"), "my-big-session-v2");
  assert.equal(folderSlug("x".repeat(60), "id"), "x".repeat(40));
  assert.equal(folderSlug("worktrees", "abcdef1234"), "s-abcdef12");
  assert.equal(folderSlug("  !!  ", "abcdef1234"), "s-abcdef12");
  assert.equal(folderSlug(undefined, "abcdef1234"), "s-abcdef12");
});

test("D118: the first builder launch without cwd at standard gets a new worktree from the fetched default branch; a second launch reuses it; the manifest holds it", async (t) => {
  const { w, a, originTip, stateDir, slug, sid } = await setup(t, { origin: "ahead", realGit: true });
  const first = await builder(a);
  assert.equal(first.blocked, null, String(first.blocked));
  const cwd = String(first.input.cwd);
  const real = (p: string): string => fs.realpathSync.native(p);
  assert.equal(real(cwd), path.join(real(path.dirname(cwd)), slug), "the folder is <project>.worktrees/<slug>");
  assert.equal(real(path.dirname(cwd)), real(w.project) + ".worktrees");
  assert.ok(fs.existsSync(path.join(cwd, ".git")), "the worktree exists");
  assert.equal(git(cwd, "rev-parse", "HEAD"), originTip, "the base is the fetched origin/main, not the stale local main");
  assert.equal(git(cwd, "symbolic-ref", "--short", "HEAD"), `round/${slug}`);
  assert.ok(first.note.includes(`own folder ${cwd} (branch round/${slug}, from origin/main)`), first.note);
  assert.match(first.note, /pass it as cwd to pr_create/);
  await tick(200);
  assert.deepEqual(roundWorktrees(stateDir, sid).map((p) => fs.realpathSync(p)), [fs.realpathSync(cwd)], "the close manifest holds the folder");

  const second = await launch(a, { agent: "explorer", task: "look around" });
  assert.equal(second.blocked, null, String(second.blocked));
  assert.equal(second.input.cwd, cwd, "a later entry without cwd gets the folder");
  assert.equal(worktrees(w.project).length, 2, "no second worktree");
  const third = await builder(a);
  assert.equal(third.input.cwd, cwd);
  assert.equal(worktrees(w.project).length, 2);
});

test("D118: a dirty primary checkout is named in the launch line", async (t) => {
  const { w, a } = await setup(t, { origin: "none" });
  fs.writeFileSync(path.join(w.project, "wip.txt"), "wip\n");
  const r = await builder(a);
  assert.equal(r.blocked, null, String(r.blocked));
  assert.match(r.note, /uncommitted changes; they are not in the session folder/);
  assert.equal(git(String(r.input.cwd), "rev-parse", "HEAD"), git(w.project, "rev-parse", "HEAD"), "no origin: the base is HEAD");
});

test("D118: an explicit cwd is untouched and makes no worktree", async (t) => {
  const { w, a } = await setup(t);
  const other = path.join(w.project, "..", "elsewhere");
  git(w.project, "worktree", "add", "-q", "-b", "else", other);
  const r = await builder(a, { cwd: other });
  assert.equal(r.input.cwd, other);
  assert.equal(worktrees(w.project).length, 2, "only the one the test made");
  const tasks = await launch(a, { tasks: [{ agent: "builder", task: "x", cwd: other }, { agent: "builder", task: "y", cwd: other }] });
  assert.equal(tasks.blocked, null, String(tasks.blocked));
  assert.equal(worktrees(w.project).length, 2);
});

test("D118: a launch of a read-only role before any builder makes no worktree", async (t) => {
  const { w, a } = await setup(t);
  const r = await launch(a, { agent: "explorer", task: "look around" });
  assert.equal(r.blocked, null, String(r.blocked));
  assert.equal(r.input.cwd, undefined);
  assert.equal(worktrees(w.project).length, 1);
});

test("D118: the trivial tier is untouched", async (t) => {
  const { w, a } = await setup(t, { tier: "trivial" });
  const r = await builder(a);
  assert.equal(r.input.cwd, undefined);
  assert.equal(worktrees(w.project).length, 1);
});

test("D118: a session in a linked worktree is untouched", async (t) => {
  const { w, a } = await setup(t, { linked: true, realGit: true });
  assert.equal(await primaryCheckout(w.project), null, "a linked worktree is not a primary checkout");
  const r = await builder(a);
  assert.equal(r.blocked, null, String(r.blocked));
  assert.equal(r.input.cwd, undefined);
});

test("primaryCheckout: the top of a primary checkout, null outside git", async (t) => {
  const { w } = await setup(t);
  assert.equal(await primaryCheckout(path.join(w.project, "sub", "..")), fs.realpathSync.native(w.project));
  assert.equal(await primaryCheckout(path.join(w.project, "..", "..")), null);
});

test("D118: a session folder under a reload is reused (a second adapter over the same session file)", async (t) => {
  const { w, a } = await setup(t, { realGit: true });
  const first = await builder(a);
  const cwd = String(first.input.cwd);
  await a.down();
  const b = await w.adapter("resume");
  const again = await launch(b, { agent: "builder", task: "build more" });
  assert.equal(again.blocked, null, String(again.blocked));
  assert.equal(again.input.cwd, cwd);
  assert.equal(worktrees(w.project).length, 2);
});

test("D118: a taken path gets the next suffix, path and branch together", async (t) => {
  const { w, a, slug } = await setup(t);
  git(w.project, "branch", `round/${slug}`); // the branch is taken, the path is free
  const r = await builder(a);
  assert.equal(r.blocked, null, String(r.blocked));
  assert.equal(path.basename(String(r.input.cwd)), `${slug}-2`);
  assert.equal(git(String(r.input.cwd), "symbolic-ref", "--short", "HEAD"), `round/${slug}-2`);
});

test("D118: no origin/main to build on after a failed fetch refuses the launch with the route; nothing is created", async (t) => {
  const { w, a } = await setup(t, { origin: "broken" });
  git(w.project, "update-ref", "-d", "refs/remotes/origin/main");
  const r = await builder(a);
  assert.match(r.blocked ?? "", /launch refused \[session_folder\].*git fetch origin failed/s);
  assert.match(r.blocked ?? "", /explicit `cwd`.*foreman_session_open/s);
  assert.equal(worktrees(w.project).length, 1);
  assert.equal(fs.existsSync(w.project + ".worktrees"), false);
});

test("D118: a failed fetch with a fetched origin/main builds on it and says the base may be stale", async (t) => {
  const { w, a } = await setup(t, { origin: "broken" });
  const r = await builder(a);
  assert.equal(r.blocked, null, String(r.blocked));
  assert.match(r.note, /may be stale/);
  assert.equal(git(String(r.input.cwd), "rev-parse", "HEAD"), git(w.project, "rev-parse", "origin/main"));
});

test("D118: a launch with the folder as cwd is the owned-root default; another checkout outside the worktree root is not", async (t) => {
  const { w, a, root } = await setup(t);
  const first = await builder(a);
  const cwd = String(first.input.cwd);
  const rules = async () => ((await w.traceEvents()) as { event?: string; guard?: string; toolFamily?: string; rule?: string }[]).filter((e) => e.event === "guard" && e.guard === "gate" && e.toolFamily === "subagent").map((e) => e.rule);
  const before = (await rules()).length;
  const inside = await builder(a, { cwd });
  assert.equal(inside.blocked, null, String(inside.blocked));
  const outside = path.join(root, "wt2");
  git(w.project, "worktree", "add", "-q", "-b", "other", outside);
  const out = await builder(a, { cwd: outside });
  assert.equal(out.blocked, null, String(out.blocked));
  const got = (await rules()).slice(before);
  assert.equal(got[0], "default-role-launch", "the folder is in the owned worktree root: no review, no ask");
  assert.notEqual(got[1], "default-role-launch", "a checkout outside the root is not a default allow");
});

test("D118: a child session is untouched", async (t) => {
  const { w } = await setup(t);
  process.env.PI_SUBAGENT_CHILD = "1"; // the world restores the environment at the end
  const a = await w.adapter("startup");
  const r = await builder(a);
  assert.equal(r.input.cwd, undefined);
  assert.equal(worktrees(w.project).length, 1);
});

test("D118: a remote launch (machine) is an explicit choice: no folder is made or injected, also as the first launch", async (t) => {
  const { w, a } = await setup(t);
  const r = await builder(a, { machine: "box1" });
  assert.equal(r.input.cwd, undefined);
  assert.equal(worktrees(w.project).length, 1);
  const mixed = await launch(a, { tasks: [{ agent: "builder", task: "x", machine: "box1" }, { agent: "builder", task: "y" }] });
  const tasks = mixed.input.tasks as { cwd?: string }[];
  assert.equal(tasks[0].cwd, undefined, "the remote entry gets no local path");
  assert.ok(typeof tasks[1].cwd === "string" && fs.existsSync(path.join(tasks[1].cwd, ".git")), "the local entry gets the folder");
});

test("D118: a builder that ran in the primary checkout at trivial keeps later launches there after an escalation; the line says why once, also after a reload", async (t) => {
  const { w, a } = await setup(t, { tier: "trivial" });
  const first = await builder(a);
  assert.equal(first.input.cwd, undefined);
  fs.writeFileSync(path.join(w.project, "work.txt"), "work\n");
  git(w.project, "add", "work.txt");
  git(w.project, "commit", "-q", "-m", "trivial work");
  await a.command("ceremony", "standard");
  const next = await builder(a);
  assert.equal(next.blocked, null, String(next.blocked));
  assert.equal(next.input.cwd, undefined, "no folder is injected");
  assert.equal(worktrees(w.project).length, 1);
  assert.match(next.note, /no session folder was made: a builder already worked in this session's own checkout/);
  const again = await builder(a);
  assert.doesNotMatch(again.note, /no session folder was made/);
  await a.down();
  const b = await w.adapter("resume");
  const after = await launch(b, { agent: "builder", task: "more" });
  assert.equal(after.input.cwd, undefined, "the decision survives a reload");
  assert.equal(worktrees(w.project).length, 1);
});

test("D118: local commits of the primary checkout that origin/main lacks are named in the launch line", async (t) => {
  const { w, a } = await setup(t, { origin: "ahead" });
  fs.writeFileSync(path.join(w.project, "local.txt"), "local\n");
  git(w.project, "add", "local.txt");
  git(w.project, "commit", "-q", "-m", "local");
  const r = await builder(a);
  assert.equal(r.blocked, null, String(r.blocked));
  assert.match(r.note, /primary checkout has 1 local commit not on origin\/main; it is not in the session folder/);
});

test("D118: a standard builder with an explicit cwd of the primary is work in the primary: a later launch without cwd gets no folder", async (t) => {
  const { w, a } = await setup(t);
  const first = await builder(a, { cwd: w.project });
  assert.equal(first.blocked, null, String(first.blocked));
  const next = await builder(a);
  assert.equal(next.input.cwd, undefined, "no folder is injected");
  assert.equal(worktrees(w.project).length, 1);
});

test("D118: a `cwd` of `.` counts as the primary too", async (t) => {
  const { w, a } = await setup(t);
  const first = await builder(a, { cwd: "." });
  assert.equal(first.blocked, null, String(first.blocked));
  const next = await builder(a);
  assert.equal(next.input.cwd, undefined);
  assert.equal(worktrees(w.project).length, 1);
});

test("D118: a trivial builder with an explicit cwd of the primary, after an escalation, leaves no folder to a launch without cwd", async (t) => {
  const { w, a } = await setup(t, { tier: "trivial" });
  const first = await builder(a, { cwd: w.project });
  assert.equal(first.blocked, null, String(first.blocked));
  await a.command("ceremony", "standard");
  const next = await builder(a);
  assert.equal(next.input.cwd, undefined);
  assert.equal(worktrees(w.project).length, 1);
});

test("D118: a trivial builder refused by a later gate leaves no mark: after the escalation the next builder gets the folder", async (t) => {
  const { w, a } = await setup(t, { tier: "trivial" });
  const refused = await builder(a, { size: "nonsense" });
  assert.ok(refused.blocked, "the launch is refused by a later gate");
  await a.command("ceremony", "standard");
  const next = await builder(a);
  assert.equal(next.blocked, null, String(next.blocked));
  assert.ok(next.input.cwd, "the folder is made");
  assert.equal(worktrees(w.project).length, 2);
});

test("D118: a trivial builder that escalates in the same call and runs in the primary counts as primary work", async (t) => {
  const { w, a } = await setup(t, { tier: "trivial" });
  const first = await launch(a, { tasks: [{ agent: "builder", task: "build" }, { agent: "explorer", task: "look" }] });
  assert.equal(first.blocked, null, String(first.blocked));
  const next = await builder(a);
  assert.equal(next.input.cwd, undefined, "no folder after work in the primary");
  assert.equal(worktrees(w.project).length, 1);
});

test("D118: a repository without a commit refuses the launch with git's own error and names close.worktreeDir and the explicit cwd", async (t) => {
  const { w, a } = await setup(t, { origin: "none" });
  fs.rmSync(path.join(w.project, ".git"), { recursive: true });
  git(w.project, "init", "-q", "-b", "main");
  const r = await builder(a);
  assert.match(r.blocked ?? "", /launch refused \[session_folder\]: git worktree add .* failed \(branch round\/s-.*, base HEAD\): .*invalid reference: HEAD/s);
  assert.match(r.blocked ?? "", /`close\.worktreeDir`.*explicit `cwd`.*foreman_session_open/s);
});

test("D118: a headless session (no UI) launching a builder without cwd in a primary checkout makes no folder, runs in the checkout and persists nothing", async (t) => {
  const { w, a, stateDir, sid } = await setup(t, { origin: "none", headless: true });
  assert.equal((a.ctx as { hasUI: boolean }).hasUI, false);
  (a.ctx as { mode: string }).mode = "print";
  const first = await builder(a);
  assert.equal(first.blocked, null, String(first.blocked));
  assert.equal(first.input.cwd, undefined, "the launch keeps no cwd: it runs in the session checkout");
  assert.doesNotMatch(first.note, /own folder|no session folder/);
  const second = await builder(a);
  assert.equal(second.blocked, null, String(second.blocked));
  assert.equal(second.input.cwd, undefined);
  assert.equal(worktrees(w.project).length, 1, "no worktree");
  assert.deepEqual(w.entries.filter((e) => e.customType === "pi-foreman-session-folder"), [], "no folder or primary mark in the session file");
  await tick(200);
  assert.deepEqual(roundWorktrees(stateDir, sid), [], "nothing in the close manifest");
});

test("D118: an RPC session (hasUI true, mode rpc: bench, replay, drivers) makes no folder and persists nothing", async (t) => {
  const { w, a, stateDir, sid } = await setup(t, { origin: "none" });
  (a.ctx as { mode: string }).mode = "rpc";
  assert.equal((a.ctx as { hasUI: boolean }).hasUI, true);
  const first = await builder(a);
  assert.equal(first.blocked, null, String(first.blocked));
  assert.equal(first.input.cwd, undefined, "the launch keeps no cwd");
  assert.doesNotMatch(first.note, /own folder|no session folder/);
  assert.equal(worktrees(w.project).length, 1, "no worktree");
  assert.deepEqual(w.entries.filter((e) => e.customType === "pi-foreman-session-folder"), []);
  await tick(200);
  assert.deepEqual(roundWorktrees(stateDir, sid), []);
});

test("D118: a failed fetch with no origin/<default> ref refuses with git's fetch error and names close.worktreeDir", async (t) => {
  const { w, a, root } = await setup(t, { origin: "broken" });
  git(w.project, "update-ref", "-d", "refs/remotes/origin/main");
  const r = await builder(a);
  assert.match(r.blocked ?? "", /launch refused \[session_folder\]: .*git fetch origin failed in .* and origin\/main does not exist locally: /s);
  assert.ok((r.blocked ?? "").includes("gone.git"), `git's error text names the missing remote ${path.join(root, "gone.git")}: ${r.blocked}`);
  assert.match(r.blocked ?? "", /`close\.worktreeDir`/);
  assert.equal(worktrees(w.project).length, 1, "no worktree");
});

// A real linked worktree left at the old tip; only the remotes and child state are varied.
const idle = async () => "none" as const;
function refreshRig(t: TestContext, remote = false) {
  const root = mkTestTmp("pf-folder-refresh-");
  t.after(() => rmTestTmp(root));
  const main = path.join(root, "primary");
  fs.mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(main, ".gitignore"), "/build\n/ignored.txt\n");
  fs.writeFileSync(path.join(main, "seed.txt"), "seed\n");
  git(main, "add", "-A");
  git(main, "commit", "-qm", "seed");
  const old = git(main, "rev-parse", "HEAD");
  const folder = { path: path.join(root, "session"), branch: "round/recorded" };
  git(main, "worktree", "add", "-qb", folder.branch, folder.path);
  if (remote) {
    const bare = path.join(root, "origin.git");
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    git(main, "remote", "add", "origin", bare);
    git(main, "push", "-q", "origin", "main");
    git(main, "remote", "set-head", "origin", "main");
  }
  const advance = (name = "incoming.txt", force = false) => {
    fs.mkdirSync(path.dirname(path.join(main, name)), { recursive: true });
    fs.writeFileSync(path.join(main, name), "incoming\n");
    git(main, "add", ...(force ? ["-f"] : []), "--", name);
    git(main, "commit", "-qm", "incoming");
    if (remote) git(main, "push", "-q", "origin", "main");
    return git(main, "rev-parse", "HEAD");
  };
  const head = () => git(folder.path, "rev-parse", "HEAD");
  const refresh = (childState: () => Promise<"none" | "active" | "unknown"> = idle) => sessionFolder.refreshSessionFolder({ main, folder, childState });
  return { root, main, folder, old, advance, head, refresh };
}

test("refresh: a clean folder fast-forwards to the fetched default branch, then gives no note when current", async (t) => {
  const h = refreshRig(t, true);
  const tip = h.advance();
  git(h.main, "update-ref", "refs/remotes/origin/main", h.old);
  git(h.main, "branch", "--no-track", "origin/main", h.old); // a local branch must not shadow the tracking ref
  assert.match(await h.refresh() ?? "", /brought up to origin\/main \(1 commits\)/);
  assert.equal(h.head(), tip);
  assert.equal(await h.refresh(), undefined);
});

for (const options of ["--squash", "--quit"]) {
  test(`refresh: branch mergeOptions=${options} cannot override the fast-forward`, async (t) => {
    const h = refreshRig(t);
    git(h.main, "config", `branch.${h.folder.branch}.mergeOptions`, options);
    const tip = h.advance();
    const note = await h.refresh();
    assert.equal(git(h.folder.path, "diff", "--cached", "--name-only"), "", "no staged leftovers");
    assert.equal(h.head(), tip);
    assert.match(note ?? "", /brought up to .* \(1 commits\)/);
  });
}

test("refresh: a successful git merge that leaves HEAD unchanged is reported as not updated", async (t) => {
  const h = refreshRig(t);
  h.advance();
  const real = childProcess.execFile;
  patchExecFile(t, (file, args, opts, cb) => file === "git" && args.includes("merge")
    ? real(file, ["rev-parse", "HEAD"], opts, cb) : real(file, args, opts, cb));
  const note = await h.refresh();
  assert.equal(h.head(), h.old);
  assert.match(note ?? "", /1 commits behind .*; not updated: .*HEAD.*target/);
  assert.doesNotMatch(note ?? "", /brought up/);
});

test("refresh: HEAD is pinned to the primary commit, with or without origin on a non-default branch", async (t) => {
  for (const remote of [false, true]) {
    const h = refreshRig(t, remote);
    if (remote) git(h.main, "switch", "-qc", "topic");
    if (remote) git(h.main, "remote", "set-url", "origin", path.join(h.root, "gone.git"));
    fs.writeFileSync(path.join(h.main, "primary.txt"), "from primary\n");
    git(h.main, "add", "primary.txt");
    git(h.main, "commit", "-qm", "primary work");
    const tip = git(h.main, "rev-parse", "HEAD");
    const short = git(h.main, "rev-parse", "--short", "HEAD");
    assert.equal(await h.refresh(), `brought up to the primary checkout's ${remote ? "topic" : "main"} at ${short} (1 commits)`);
    assert.equal(h.head(), tip);
  }
});

for (const kind of ["tracked changes", "untracked despite status.showUntrackedFiles=no", "own commits", "early collision", "ignored parent collision", "active child", "unknown child", "newly active child", "branch switch", "newly dirty", "merge failure"] as const) {
  test(`refresh: ${kind} leaves the folder behind`, async (t) => {
    const h = refreshRig(t);
    const at = (name: string) => path.join(h.folder.path, name);
    let want: RegExp;
    if (kind === "early collision") h.advance("ignored.txt", true);
    else if (kind === "ignored parent collision") h.advance("build/readme", true);
    else h.advance();
    let checks = 0;
    switch (kind) {
      case "tracked changes": fs.writeFileSync(at("seed.txt"), "edit\n"); want = /uncommitted or untracked changes/; break;
      case "untracked despite status.showUntrackedFiles=no":
        git(h.main, "config", "status.showUntrackedFiles", "no");
        fs.writeFileSync(at("new.txt"), "untracked\n"); want = /uncommitted or untracked changes/; break;
      case "own commits":
        fs.writeFileSync(at("own.txt"), "own\n");
        git(h.folder.path, "add", "own.txt");
        git(h.folder.path, "commit", "-qm", "own"); want = /1 own commits/; break;
      case "early collision": fs.writeFileSync(at("ignored.txt"), "keep me\n"); want = /it would overwrite untracked file ignored\.txt/; break;
      case "ignored parent collision": fs.writeFileSync(at("build"), "keep me\n"); want = /would be overwritten by merge/; break;
      case "active child": case "newly active child": want = /a child run is active/; break;
      case "unknown child": want = /child state unknown/; break;
      case "branch switch": want = /the folder is not the recorded session folder .*branch/; break;
      case "newly dirty": want = /uncommitted or untracked changes/; break;
      case "merge failure":
        fs.writeFileSync(path.resolve(h.folder.path, git(h.folder.path, "rev-parse", "--git-path", "index.lock")), "held\n");
        want = /index\.lock/; break;
    }
    const before = h.head();
    const note = await h.refresh(async () => {
      checks++;
      if (kind === "active child" || (kind === "newly active child" && checks === 2)) return "active";
      if (kind === "unknown child") return "unknown";
      if (checks === 1 && kind === "branch switch") git(h.folder.path, "switch", "-qc", "other");
      if (checks === 1 && kind === "newly dirty") fs.writeFileSync(at("new.txt"), "keep me\n");
      return "none";
    });
    assert.match(note ?? "", /session folder is 1 commits behind .*; not updated:/);
    assert.match(note ?? "", want);
    assert.equal(h.head(), before);
    if (kind === "early collision" || kind === "ignored parent collision") {
      assert.equal(fs.readFileSync(at(kind === "early collision" ? "ignored.txt" : "build"), "utf8"), "keep me\n");
      assert.equal(checks, kind === "early collision" ? 0 : 2);
    }
  });
}

test("refresh: a branch switch during the final child-state check leaves both branches unmoved", async (t) => {
  const h = refreshRig(t);
  h.advance();
  let checks = 0;
  const note = await h.refresh(async () => {
    if (++checks === 2) git(h.folder.path, "switch", "-qc", "other");
    return "none";
  });
  assert.equal(checks, 2);
  assert.equal(git(h.folder.path, "branch", "--show-current"), "other");
  assert.equal(h.head(), h.old);
  assert.equal(git(h.main, "rev-parse", h.folder.branch), h.old);
  assert.match(note ?? "", /1 commits behind .*; not updated: .*current branch is other, expected round\/recorded/);
});

for (const failure of ["unreachable", "timeout"] as const) {
  for (const cached of ["behind", "current"] as const) {
    test(`refresh: ${failure} origin, cached comparison ${cached}`, async (t) => {
      const h = refreshRig(t, true);
      const tip = h.advance();
      if (cached === "current") git(h.folder.path, "merge", "-q", "--ff-only", tip);
      if (failure === "unreachable") git(h.main, "remote", "set-url", "origin", path.join(h.root, "gone.git"));
      if (failure === "timeout") {
        const real = childProcess.execFile;
        let fetches = 0;
        patchExecFile(t, (file, args, opts, cb) => {
          if (file !== "git" || !args.includes("fetch")) return real(file, args, opts, cb);
          fetches++;
          assert.equal(opts.timeout, FETCH_TIMEOUT_MS);
          return real(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { ...opts, timeout: 40 }, cb);
        });
        t.after(() => assert.equal(fetches, 1));
      }
      const note = await h.refresh();
      assert.match(note ?? "", /fetch failed; compared with the last fetched origin\/main/);
      if (cached === "behind") assert.match(note ?? "", /brought up to origin\/main \(1 commits\)/);
      else assert.doesNotMatch(note ?? "", /brought up|not updated/);
      assert.equal(h.head(), tip);
    });
  }
}

function patchExecFile(t: TestContext, run: (file: string, args: string[], opts: childProcess.ExecFileOptionsWithStringEncoding, cb: (error: childProcess.ExecFileException | null, stdout: string, stderr: string) => void) => childProcess.ChildProcess) {
  const patch = t.mock.method(childProcess, "execFile", run);
  syncBuiltinESMExports();
  t.after(() => { patch.mock.restore(); syncBuiltinESMExports(); });
}

test("refresh: a missing base ref reports the failed comparison and does not update", async (t) => {
  const h = refreshRig(t, true);
  h.advance();
  git(h.main, "remote", "set-url", "origin", path.join(h.root, "gone.git"));
  git(h.main, "update-ref", "-d", "refs/remotes/origin/main");
  assert.match(await h.refresh() ?? "", /not checked against the base:.*fetch origin failed.*origin\/main does not exist locally/s);
  assert.equal(h.head(), h.old);
});

test("refresh: a status failure reports both counts already read", async (t) => {
  const h = refreshRig(t);
  h.advance();
  fs.writeFileSync(path.resolve(h.folder.path, git(h.folder.path, "rev-parse", "--git-path", "index")), "broken index contents\n");
  const note = await h.refresh();
  assert.match(note ?? "", /not checked against the base:.*index/s);
  assert.match(note ?? "", /1 commits behind.*0 own commits/s);
  assert.equal(h.head(), h.old);
});

test("refresh: a failing own-commit count names the error and keeps the behind count only", async (t) => {
  const h = refreshRig(t);
  h.advance();
  const real = childProcess.execFile;
  patchExecFile(t, (file, args, opts, cb) => file === "git" && args.includes("rev-list") && args.some((a) => a.endsWith("..HEAD"))
    ? real(file, ["rev-list", "--count", "no-such-object..HEAD"], opts, cb) : real(file, args, opts, cb));
  const note = await h.refresh();
  assert.match(note ?? "", /not checked against the base:.*no-such-object/s);
  assert.match(note ?? "", /1 commits behind/);
  assert.doesNotMatch(note ?? "", /own commits/);
  assert.equal(h.head(), h.old);
});

test("refresh: a worktree on the wrong branch is not the recorded session folder", async (t) => {
  const h = refreshRig(t);
  h.advance();
  git(h.folder.path, "switch", "-qc", "other");
  assert.match(await h.refresh() ?? "", /not updated: the folder is not the recorded session folder \(.*branch/);
  assert.equal(h.head(), h.old);
});

test("refresh: replacing a moved worktree with a clone on the recorded branch does not update it", async (t) => {
  const h = refreshRig(t);
  h.advance();
  git(h.main, "worktree", "move", h.folder.path, path.join(h.root, "old-session"));
  git(h.root, "clone", "-qb", h.folder.branch, h.main, h.folder.path);
  assert.match(await h.refresh() ?? "", /not updated: the folder is not the recorded session folder \(.*\.git/);
  assert.equal(h.head(), h.old);
});

test("refresh: a .git file that points to a different top-level path does not update", async (t) => {
  const h = refreshRig(t);
  h.advance();
  git(h.main, "config", "extensions.worktreeConfig", "true");
  git(h.folder.path, "config", "--worktree", "core.worktree", h.main);
  assert.match(await h.refresh() ?? "", /not updated: the folder is not the recorded session folder \(top-level path differs\)/);
  assert.equal(h.head(), h.old);
});

test("refresh: a copied .git file does not register the folder path", async (t) => {
  const h = refreshRig(t);
  h.advance();
  const moved = path.join(h.root, "old-session");
  git(h.main, "worktree", "move", h.folder.path, moved);
  fs.mkdirSync(h.folder.path);
  fs.copyFileSync(path.join(moved, ".git"), path.join(h.folder.path, ".git"));
  assert.match(await h.refresh() ?? "", /not updated: the folder is not the recorded session folder \(path and branch are not registered together\)/);
  assert.equal(h.head(), h.old);
});

test("refresh: another repository's linked worktree on the same path and branch does not update", async (t) => {
  const h = refreshRig(t);
  h.advance();
  git(h.main, "worktree", "move", h.folder.path, path.join(h.root, "old-session"));
  const clone = path.join(h.root, "clone");
  git(h.root, "clone", "-q", h.main, clone);
  git(clone, "worktree", "add", "-q", "-b", h.folder.branch, h.folder.path, h.old);
  assert.match(await h.refresh() ?? "", /not updated: the folder is not the recorded session folder \(.*common/);
  assert.equal(h.head(), h.old);
});

test("refresh adapter: failed fetch with no cached ref is a launch note, not a refusal", async (t) => {
  const { w, a, root } = await setup(t, { origin: "ahead", realGit: true });
  const created = await builder(a);
  assert.equal(created.blocked, null);
  fs.renameSync(path.join(root, "origin.git"), path.join(root, "offline.git"));
  git(w.project, "update-ref", "-d", "refs/remotes/origin/main");
  const reused = await builder(a);
  assert.equal(reused.blocked, null);
  assert.equal(reused.input.cwd, created.input.cwd);
  assert.match(reused.note, /not checked against the base:.*fetch origin failed.*origin\/main does not exist locally/s);
});

const subagentEntry = (args: Record<string, unknown>) => ({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "subagent", arguments: args }] } });

for (const [name, reason, earlier, offBranch, rpc, local, want] of [
  ["fresh idle", "startup", null, false, 0, null, "none"],
  ["reload with earlier launch and RPC zero", "reload", { agent: "builder" }, false, 0, null, "unknown"],
  ["startup reopening a prior launch", "startup", { agent: "builder" }, false, 0, null, "unknown"],
  ["earlier launch on another branch", "reload", { agent: "builder" }, true, 0, null, "unknown"],
  ["reload without earlier call", "reload", null, false, 0, null, "none"],
  ["earlier management call", "reload", { action: "get" }, false, 0, null, "unknown"],
  ["RPC active", "startup", null, false, 1, null, "active"],
  ["RPC timeout with no other evidence", "startup", null, false, "timeout", null, "none"],
  ["RPC unavailable with earlier call", "startup", { action: "get" }, false, "unavailable", null, "unknown"],
  ["tracked active run", "startup", null, false, 0, "active", "active"],
  ["pending launch", "startup", null, false, 0, "pending", "active"],
  ["steer this process with RPC zero", "startup", null, false, 0, "steer", "unknown"],
  ["steer this process with RPC absent", "startup", null, false, "timeout", "steer", "unknown"],
] as const) {
  test(`refresh adapter: ${name}`, async (t) => {
    const h = refreshRig(t);
    const record = { type: "custom", customType: "pi-foreman-session-folder", data: { v: 1, ...h.folder } };
    const prior = earlier ? [subagentEntry(earlier)] : [];
    const entries = [record, ...(reason === "startup" ? prior : [])];
    const subs = new Map<string, (d: unknown) => void>();
    let statusReads = 0;
    const allow = reviewAllowOpts();
    const r = await r11Rig(t, { default: "standard" }, {
      config: allow.config,
      ctx: { ...allow.ctx, cwd: h.main, sessionManager: { getSessionId: () => path.basename(h.root), getSessionFile: () => undefined, getEntries: () => entries, getBranch: () => offBranch ? [record] : entries } },
      piExtra: {
        events: {
          on: (n: string, f: (d: unknown) => void) => { subs.set(n, f); return () => subs.delete(n); },
          emit: (n: string, data: { requestId: string; method: string }) => {
            if (n !== "subagents:rpc:v1:request" || data.method !== "status") return;
            statusReads++;
            if (rpc === "timeout") return;
            subs.get(`subagents:rpc:v1:reply:${data.requestId}`)?.({ version: 1, requestId: data.requestId, success: rpc !== "unavailable", data: { fleet: { totalActive: rpc } } });
          },
        },
      },
    });
    if (reason === "reload") {
      entries.push(...prior);
      await r.fire("session_shutdown", { reason });
      await r.fire("session_start", { reason });
    }
    if (local === "steer") entries.push(subagentEntry({ action: "steer" }));
    if (local === "active" || local === "pending") {
      const input = { agent: "builder", task: "working without a folder refresh", cwd: h.folder.path };
      const first = await r.launch(input);
      assert.equal(first.res?.block, undefined, first.res?.reason);
      if (local === "active") await r.started(first.id, input, "existing-run");
    }
    const tip = h.advance();
    const input: Record<string, unknown> = { agent: "builder", task: "check refreshed folder" };
    const next = await r.launch(input);
    assert.equal(next.res?.block, undefined, next.res?.reason);
    assert.equal(input.cwd, h.folder.path);
    const result = await r.started(next.id, input, "next-run") as { content?: { text?: string }[] } | undefined;
    const note = result?.content?.map((c) => c.text).join("\n") ?? "";
    if (want === "none") {
      assert.match(note, /brought up to the primary checkout/);
      assert.equal(h.head(), tip);
    } else {
      assert.match(note, /session folder is 1 commits behind/);
      assert.match(note, want === "active" ? /a child run is active/ : /child state unknown/);
      assert.equal(h.head(), h.old);
    }
    if (local !== "active" && local !== "pending") assert.ok(statusReads > 0);
  });
}
