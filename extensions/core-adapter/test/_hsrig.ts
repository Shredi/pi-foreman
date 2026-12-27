// Shared rig of the high-stakes risk wiring tests: a standard-tier world over a real git repo (`main` seeded, optionally with a bare local origin), the launch and
// run-end helpers of a foreman session, worktree and commit helpers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { countsForItems, occasionOf } from "../occasion.ts";
import { REVIEW_ROLES } from "../rounds.ts";
import { gitTemplate } from "./_git-template.ts";
import { patientSpawner } from "./_light-spawner.ts";
import { tick, world } from "./_r46world.ts";
import { legacySpec, type RecSpec } from "./_verdict-rig.ts";

process.env.PI_OFFLINE = "1";

export type Rig = Awaited<ReturnType<ReturnType<typeof world>["adapter"]>>;
export type World = ReturnType<typeof world>;
type Settle = { entries?: { customType?: string; content?: string }[] } | undefined;

export const MODEL = "fake/hs";
export const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();
const seedTemplate = gitTemplate(os.tmpdir, (dir) => {
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, ".gitignore"), ".workflow/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "seed");
  return git(dir, "rev-parse", "HEAD");
});
const ledger = (tier: string) => `# Ledger: x\nTier: ${tier}\n\n- [x] 1. item\n- [x] V. fresh-eyes verification passed\n`;

export interface SetupOpts {
  ceremony?: Record<string, unknown>;
  tier?: string;
  cfg?: Record<string, unknown>;
  /** A bare local repository as `origin` (main pushed). */
  remote?: boolean;
  /** The session starts on `main` instead of a `feature` branch. */
  onMain?: boolean;
  /** No `/ceremony` command and no ledger: the tier comes from `ceremony.default` alone (source default). */
  noOwner?: boolean;
  /** No real repository: the world keeps its `.git` placeholder and its default without Git, `seed` is ""; `remote` and `onMain` have no effect. */
  noRepo?: boolean;
  /** Route every gitask question to real Git instead of reading simple answers from files. */
  realGit?: boolean;
  /** More options of the world (e.g. a handoff dir and a parent: a session opened by another session). */
  world?: Record<string, unknown>;
  /** Runs on the seeded checkout before the session starts (a checkout that is already dirty). */
  before?: (project: string) => void;
}

export async function setup(t: Parameters<typeof world>[0], o: SetupOpts = {}) {
  const tier = o.tier ?? "standard";
  const w = world(t, { spawner: patientSpawner(), ...o.world, git: o.noRepo ? undefined : o.realGit ? "real" : "files", ceremony: { default: tier, highStakes: { model: MODEL }, ...o.ceremony } });
  let seed = "";
  if (!o.noRepo) {
    const copy = seedTemplate.copy();
    seed = copy.built;
    const dotGit = path.join(w.project, ".git");
    fs.rmSync(dotGit, { recursive: true });
    fs.renameSync(path.join(copy.root, ".git"), dotGit);
    fs.renameSync(path.join(copy.root, ".gitignore"), path.join(w.project, ".gitignore"));
    fs.rmdirSync(copy.root);
  }
  const root = fs.realpathSync.native(path.join(w.project, ".."));
  if (o.remote && !o.noRepo) {
    const origin = path.join(root, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    git(w.project, "remote", "add", "origin", origin);
    // an inherited url.*.pushInsteadOf rewrite of every URL does not apply to the fixture's own origin: it keeps its path
    git(w.project, "-c", `url.${origin}.pushInsteadOf=${origin}`, "push", "-q", "origin", "main");
  }
  const cfgFile = path.join(root, "agent", "foreman.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8")) as Record<string, unknown>;
  cfg.safety = { ops: { baseBranch: "main" } };
  cfg.presence = { enabled: false };
  Object.assign(cfg, o.cfg);
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  if (!o.noRepo) {
    if (!o.onMain) {
      fs.writeFileSync(path.join(w.project, ".git", "refs", "heads", "feature"), `${seed}\n`);
      fs.writeFileSync(path.join(w.project, ".git", "HEAD"), "ref: refs/heads/feature\n");
    }
    assert.equal(git(w.project, "status", "--porcelain"), "", "the copied checkout starts clean");
  }
  o.before?.(w.project);
  const a = await w.adapter("startup");
  if (!o.noOwner) {
    await a.command("ceremony", tier);
    await a.writeLedger(ledger(tier));
  }
  if (tier === "heavy") {
    // the plan passes its review and the owner approves it: a builder may launch
    assert.equal(await a.review("PASS"), null);
    assert.equal((await a.checkpoint()).decision, "approve");
  }
  // A before hook may add its own baseline commits; the caller expects that starting HEAD.
  return { w, a, root, seed: !o.noRepo && o.before ? git(w.project, "rev-parse", "HEAD") : seed };
}

/** A worktree of the repo of `w` on a new branch off HEAD; `own`: with a commit of its own. */
export function worktree(w: World, name: string, own = false): string {
  const dir = path.join(fs.realpathSync.native(path.join(w.project, "..")), name);
  git(w.project, "worktree", "add", "-q", "-b", name, dir);
  if (own) { // a commit of its own: the checkout is not inside the head another checkout's review recorded (the finish gate's covered drop)
    fs.writeFileSync(path.join(dir, `own-${name}.txt`), "own\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `own ${name}`);
  }
  return dir;
}

export const commitIn = (dir: string, name: string, text = "x\n") => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `work ${name}`);
};

export async function launch(a: Rig, agent: string, task: string, extra: Record<string, unknown> = {}) {
  const id = `k${Math.random().toString(36).slice(2, 8)}`;
  const input: Record<string, unknown> = { agent, task, ...extra };
  const reason = input.reason; // the task is rewritten by the launch hook (facts, findings); the end reads the occasion from the text the test passed
  await a.fire("message_end", { message: { role: "assistant", content: [{ type: "toolCall", id, name: "subagent", arguments: input }] } });
  const res = (await a.fire("tool_call", { toolName: "subagent", toolCallId: id, input })) as { block?: boolean; reason?: string } | undefined;
  if (res?.block) return { blocked: res.reason ?? "blocked", id, input, task, reason };
  await a.fire("tool_result", { toolName: "subagent", toolCallId: id, input, details: { runId: `run-${id}` }, content: [{ type: "text", text: "started" }], isError: false });
  return { blocked: null as string | null, id, input, task, reason };
}

/** A launch as `end` reads it: its run id and, for a reviewer, the task the test passed and the launch's `reason`. */
export interface Ended { id: string; blocked?: string | null; task?: string; reason?: unknown }

/**
 * Whether the end of this run writes a review record (`review_recorded` or `review_high_stakes`): a started, counting or high-stakes reviewer whose output
 * names a verdict. The verdict record itself is left by the world's `endRunAs` (report text of the legacy shape becomes a record, see _verdict-rig.ts).
 */
const writesRecord = (s: Ended, agent: string, output: string): boolean => {
  const spec = legacySpec(output);
  if (s.blocked || typeof s.task !== "string" || !REVIEW_ROLES.includes(agent) || spec === null || spec.verdict === "incomplete") return false;
  const occasion = occasionOf(s.task, s.reason);
  return countsForItems(occasion) || occasion === "high-stakes";
};

/** Delivers the run end through `fire`, then waits (15 s at most) for its review record when it writes one; every other run end waits one event-loop turn. */
export async function endWith(a: Rig, s: Ended, agent: string, output: string, fire: () => unknown): Promise<void> {
  if (!writesRecord(s, agent, output)) {
    fire();
    await new Promise((r) => setImmediate(r));
    return;
  }
  const before = await a.recordTraces();
  fire();
  const stop = Date.now() + 15000;
  let now = await a.recordTraces();
  while (now <= before && Date.now() < stop) now = await a.recordTraces();
  assert.ok(now > before, `the run end of ${agent} (run-${s.id}) wrote no review record (review_recorded / review_high_stakes) within 15 s`);
}
export const end = (a: Rig, s: Ended, agent: string, output: string, cwd?: string) => endWith(a, s, agent, output, () => a.endRunAs(s.id, agent, output, cwd));
/** `end` after the reviewer's `review_verdict` call `spec` (an explicit record: items, findings, `incomplete`); the report text names no verdict. */
export async function endRecord(a: Rig, s: Ended, agent: string, spec: RecSpec, cwd?: string): Promise<void> {
  a.record(s.id, spec);
  const report = spec.verdict === "incomplete" ? "report" : `Overall verdict: ${spec.verdict.toUpperCase()}`;
  await endWith(a, s, agent, report, () => a.endRunAs(s.id, agent, "report", cwd));
}
export const settle = async (a: Rig): Promise<string> => {
  const r = (await a.fire("agent_before_settle", { outcome: "completed", entries: [] })) as Settle;
  return (r?.entries ?? []).find((e) => e.customType === "pi-foreman-ceremony-gate")?.content ?? "";
};
export const pr = async (a: Rig, input: Record<string, unknown> = {}): Promise<string> => (await a.checkCall("create_pull_request", input))?.reason ?? "";
/** The text the adapter adds to a successful PR tool result (the due-review reminder), "" when it adds none. */
export const prNote = async (a: Rig, input: Record<string, unknown> = {}): Promise<string> => {
  const r = (await a.fire("tool_result", { toolName: "create_pull_request", toolCallId: `pn${Math.random()}`, input, details: {}, content: [{ type: "text", text: "created" }], isError: false })) as { content?: { text?: string }[] } | undefined;
  return (r?.content ?? []).map((c) => c.text ?? "").filter((x) => x !== "created").join("\n");
};
export const REMINDER = /a \[high-stakes\] review is due \([^)]*\); launch it if the change warrants it/;
export const traces = async (w: World, event: string) => (await w.traceEvents()).filter((e) => e.event === event);
export const stakes = async (w: World) => (await traces(w, "review_stakes")).map((e) => e.reasons);

/** A builder launch and its end, then a normal `[pre-pr]` PASS, in `cwd` (the own checkout by default). */
export const build = async (a: Rig, extra: Record<string, unknown> = {}, cwd?: string) => {
  const c = cwd ? { cwd } : {};
  const b = await launch(a, "builder", "build the widget", { ...c, ...extra });
  assert.equal(b.blocked, null, String(b.blocked));
  await end(a, b, "builder", "done", cwd);
  await end(a, await launch(a, "reviewer", "[pre-pr] review the branch", c), "reviewer", "Overall verdict: PASS", cwd);
};
export const hsRun = async (a: Rig, verdict: "PASS" | "FAIL", cwd?: string) => {
  const s = await launch(a, "reviewer", "[high-stakes] review the whole change", cwd ? { cwd } : {});
  assert.equal(s.blocked, null, String(s.blocked));
  await end(a, s, "reviewer", verdict === "PASS" ? "Overall verdict: PASS" : "1. FAIL src/x.ts:1 broken\nOverall verdict: FAIL", cwd);
  return s;
};
export const hsPass = (a: Rig, cwd?: string) => hsRun(a, "PASS", cwd);

/** Waits until the newest ceremony-state entry satisfies `ok(highStakes, wholeEntry)`. */
export async function persisted(w: World, ok: (hs: any, entry: { highStakes?: unknown; reviews?: unknown[] } | undefined) => boolean): Promise<void> {
  const stop = Date.now() + 8000;
  const entry = () => w.ceremonyEntries().at(-1)?.data as { highStakes?: unknown; reviews?: unknown[] } | undefined;
  const good = () => ok(entry()?.highStakes, entry());
  while (Date.now() < stop && !good()) await tick(50);
  assert.ok(good(), "the high-stakes state was persisted");
}
export { tick };
