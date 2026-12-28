// The shared rigs give every spawn at least 60 s. On a saturated machine the config CLI can pass the adapter's 10 s limit; the session then runs
// on the built-in defaults (`launchWait: "detach"`), and a rig configured with `launchWait: "block"` returns a launch at once.
// The same holds for the git questions of gitask.ts. The slow HEAD cases at the end run without that patience: the product's own limit must bear a read of over 2 s.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { branchMerge, pushConfig, setGitMinTimeoutForTest } from "../gitask.ts";
import { detachedLaunchLine } from "../launchwait.ts";
import type { Spawner } from "../spawn.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { patientGit, patientSpawner } from "./_light-spawner.ts";
import { build, end, git, launch, persisted, setup, traces } from "./_hsrig.ts";
import { r11Rig } from "./_r11rig.ts";
import { world } from "./_r46world.ts";
import { asyncRig } from "./_script-async-rig.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

const input = { agent: "builder", task: "build it" };
const textOf = (res: unknown): string => ((res as { content?: { text: string }[] } | undefined)?.content ?? []).map((c) => c.text).join("\n");
const isMerged = (args: readonly string[]): boolean => args.some((a) => a.endsWith("foreman_config.py")) && args.includes("merged");

/** A machine on which the config CLI needs just under 60 s: a `merged` call with a shorter limit times out at once. `limits` collects the limit of each. */
function slowConfig(limits: number[] = []): Spawner {
  const real = probeSpawner();
  return async (command, args, options) => {
    if (!isMerged(args)) return real(command, args, options);
    limits.push(options.timeoutMs);
    return options.timeoutMs < 60_000 ? { code: null, stdout: "", stderr: "", timedOut: true } : real(command, args, options);
  };
}

test("rig patience: a config call that times out turns a held launch into the detach receipt", async (t) => {
  const limits: number[] = [];
  const r = await r11Rig(t, { launchWait: "block" }, { deps: { spawner: slowConfig(limits) } });
  assert.ok(limits.length > 0, "the session loaded its config through the spawner");
  const { id } = await r.launch(input);
  const res = await r.started(id, input, "run-t");
  assert.equal(textOf(res).split("\n").at(-1), detachedLaunchLine({ runId: "run-t", role: "builder", resultPath: null }));
});

test("rig patience: patientSpawner over the same slow config call keeps the launch held", async (t) => {
  const r = await r11Rig(t, { launchWait: "block" }, { deps: { spawner: patientSpawner(60_000, slowConfig()) } });
  const { id } = await r.launch(input);
  const held = r.started(id, input, "run-p");
  r.end({ runId: "run-p", agent: "builder", success: true, summary: "built", asyncDir: "/tmp/x/run-p" });
  assert.match(textOf(await held), /pi-foreman launch-wait: run run-p \(builder\) ended completed/);
  assert.equal(r.events("launch_wait")[0]?.outcome, "done");
});

const patient = (limits: number[]): void => {
  assert.ok(limits.length > 0, "the session loaded its config through the rig's default spawner");
  assert.ok(limits.every((ms) => ms >= 60_000), `config limits ${limits.join(", ")} ms, need at least 60000`);
};

test("rig patience: r11Rig's default spawner gives the config call at least 60 s", async (t) => {
  const limits: number[] = [];
  await r11Rig(t, {}, { baseSpawner: slowConfig(limits) });
  patient(limits);
});

test("rig patience: the r46 world's default spawner gives the config call at least 60 s", async (t) => {
  const limits: number[] = [];
  await world(t, { baseSpawner: slowConfig(limits) }).adapter();
  patient(limits);
});

test("rig patience: asyncRig's spawner gives the config call at least 60 s", async (t) => {
  const limits: number[] = [];
  await asyncRig(t, { baseSpawner: slowConfig(limits) });
  patient(limits);
});

/** A repository whose git config takes git more than 1 ms to read, so a question with a 1 ms limit times out (as in gitask-contract.test.ts). */
function slowRepo(t: { after(fn: () => void): void }): string {
  const dir = fs.realpathSync.native(mkTestTmp("pf-rig-patient-"));
  t.after(() => rmTestTmp(dir));
  execFileSync("git", ["init", "-q", "--template="], { cwd: dir, windowsHide: true });
  fs.appendFileSync(path.join(dir, ".git", "config"), `[padding]\n${"key = abcdefghijklmnop\n".repeat(200_000)}[branch "main"]\nmerge = refs/heads/main\npushRemote = origin\n`);
  return dir;
}

const rigs: [string, (t: import("node:test").TestContext) => Promise<unknown>][] = [
  ["r11Rig", (t) => r11Rig(t)],
  ["the r46 world", async (t) => world(t)],
  ["asyncRig", (t) => asyncRig(t)],
];
for (const [name, make] of rigs) {
  test(`rig patience: ${name} raises the time limit of the git questions; a case can take the callers' own limits back`, async (t) => {
    const repo = slowRepo(t);
    setGitMinTimeoutForTest(null); // an earlier rig of this file raised it
    await make(t);
    assert.deepEqual(await branchMerge(repo, 1, "main"), { ok: true, out: "refs/heads/main\n" });
    assert.deepEqual(pushConfig(repo, 1), { ok: true, out: "branch.main.pushremote origin\n" });
    setGitMinTimeoutForTest(null);
    assert.deepEqual(await branchMerge(repo, 1, "main"), { ok: false, status: null });
    assert.deepEqual(pushConfig(repo, 1), { ok: false, status: null });
  });
}

const posixOnly = { skip: process.platform === "win32" ? "POSIX-only fake git on PATH (a #!/bin/sh script)" : false };

/** Call after `setup`: takes the rig's git patience back for this case and puts a git on PATH whose HEAD reads take 2.5 s while `slow(true)` holds. `reads` counts the slow ones. */
function slowHead(t: { after(fn: () => void): void }): { slow(on: boolean): void; reads(): number } {
  const bin = mkTestTmp("pf-slow-git-");
  const armed = path.join(bin, "armed");
  const log = path.join(bin, "log");
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(log, "");
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$*" = "rev-parse --verify --quiet HEAD^{commit}" ] && [ -e '${armed}' ]; then echo slow >> '${log}'; sleep 2.5; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
    patientGit();
    rmTestTmp(bin);
  });
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  setGitMinTimeoutForTest(null);
  return {
    slow: (on) => (on ? fs.writeFileSync(armed, "") : fs.rmSync(armed)),
    reads: () => fs.readFileSync(log, "utf8").split("\n").length - 1,
  };
}

test("slow HEAD: a read of over 2 s at the repeated launch does not make passed work look changed", posixOnly, async (t) => {
  const s = await setup(t, { realGit: true });
  await build(s.a);
  const head = slowHead(t);
  head.slow(true);
  const again = await launch(s.a, "reviewer", "review the branch again");
  assert.ok(head.reads() > 0, "a HEAD read of the launch was slow");
  assert.deepEqual((await traces(s.w, "review_dup_allowed")).map((e) => e.signals), [], "no signal of a change");
  assert.match(again.blocked ?? "", /the last review passed/);
});

test("slow HEAD: a read of over 2 s at the PASS mark of the run end does not make passed work look changed", posixOnly, async (t) => {
  const s = await setup(t, { realGit: true });
  await end(s.a, await launch(s.a, "builder", "build the widget"), "builder", "done");
  const review = await launch(s.a, "reviewer", "[pre-pr] review the branch");
  const head = slowHead(t);
  head.slow(true);
  await end(s.a, review, "reviewer", "Overall verdict: PASS");
  await persisted(s.w, (_hs, entry) => Object.keys((entry as { gate?: { passMarks?: object } } | undefined)?.gate?.passMarks ?? {}).length > 0);
  assert.ok(head.reads() > 0, "a HEAD read of the run end was slow");
  head.slow(false);
  const again = await launch(s.a, "reviewer", "review the branch again");
  assert.deepEqual((await traces(s.w, "review_dup_allowed")).map((e) => e.signals), [], "no signal of a change");
  assert.match(again.blocked ?? "", /the last review passed/);
});

test("slow HEAD: a new commit after the PASS still lets the review through", posixOnly, async (t) => {
  const s = await setup(t, { realGit: true });
  await build(s.a);
  git(s.w.project, "commit", "-q", "--allow-empty", "-m", "same tree, new commit"); // HEAD is the only signal
  const head = slowHead(t);
  head.slow(true);
  const again = await launch(s.a, "reviewer", "review the branch again");
  assert.ok(head.reads() > 0, "a HEAD read of the launch was slow");
  assert.equal(again.blocked, null, String(again.blocked));
  assert.deepEqual((await traces(s.w, "review_dup_allowed")).map((e) => e.signals), ["head"]);
});
