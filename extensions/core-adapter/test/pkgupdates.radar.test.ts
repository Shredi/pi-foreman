// The package updates in `foreman radar --json` (scripts/foreman_radar.py) and the TypeScript reader (pkgupdates.ts) over the same folder: same rows,
// same interrupted runs, same block. The real Python script runs; no network, no package manager.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { currentUpdates, ROW_MAX_AGE_MS, updateDirName, updateLock, updatePackages, updatesDir, updatesStateFile } from "../pkgupdates.ts";
import { defaultSpawner } from "../spawn.ts";
import { needPython } from "./_parity.ts";
import { DAY, sha } from "./_pkgrig.ts";

const RADAR = path.resolve(import.meta.dirname, "..", "..", "..", "scripts", "foreman_radar.py");
const DEAD_PID = 2 ** 30; // above every system's highest pid

function rig(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-radar-updates-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const agentDir = path.join(base, "agent");
  const rows: Record<string, unknown>[] = [];
  const sources: unknown[] = [];
  const names: string[] = [];
  const write = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  const r = {
    agentDir, rows, sources, names, write,
    /** One package in every place the reader looks; the caller changes what its case is about. */
    add(name: string, installed: string, row: Record<string, unknown>, o: { entry?: unknown; manifest?: unknown; head?: string } = {}) {
      const dir = path.join(base, "installed", String(names.length));
      if (o.manifest !== null) write(path.join(dir, "package.json"), o.manifest ?? { name, version: installed });
      if (o.head) {
        // the smallest folder git reads as a repository: HEAD on a commit
        for (const d of ["objects", "refs"]) fs.mkdirSync(path.join(dir, ".git", d), { recursive: true });
        write(path.join(dir, ".git", "HEAD"), `${o.head}\n`);
      }
      names.push(name);
      if (o.entry !== null) sources.push(o.entry ?? row.source ?? `npm:${name}`);
      rows.push({ name, source: `npm:${name}`, installedPath: dir, installed: "1.0.0", latest: "1.1.0", tag: "", pin: "none", feed: `npm:${name}`, checkedAt: Date.now(), ...row });
    },
    save() {
      write(updatesStateFile(agentDir), { attemptedAt: Date.now(), runId: "r", piRoot: base, packages: rows, skipped: [] });
      write(path.join(agentDir, "settings.json"), { packages: sources });
      write(path.join(agentDir, "foreman.json"), { updates: { packages: names } });
    },
    run(name: string, phase: string, old: unknown = { name }) {
      const dir = path.join(updatesDir(agentDir), updateDirName(name, new Date(0)), "run");
      write(path.join(dir, "phase"), `${phase}\n`);
      write(path.join(dir, "old.json"), old);
    },
    lock: (pid: number) => write(updateLock(agentDir), `${pid}-${Date.now()}`),
  };
  return r;
}

test("the radar shows what the TypeScript reader shows, for every state of a row and of a run", async (t) => {
  const py = await needPython(t);
  if (!py) return;
  const r = rig(t);
  /** Both readers now; the radar's object is the expected shape, built here from the TypeScript result. */
  const both = async () => {
    const out = await defaultSpawner(py.executable, ["-E", "-s", RADAR, "--json", "--agent-dir", r.agentDir], { timeoutMs: 60_000 });
    assert.equal(out.code, 0, out.stderr);
    const doc = JSON.parse(out.stdout) as { updates: { name: string }[]; updatesBlocked: boolean };
    let config: Record<string, unknown> | null = null;
    try {
      config = JSON.parse(fs.readFileSync(path.join(r.agentDir, "foreman.json"), "utf8")) as Record<string, unknown>;
    } catch { /* the config error case */ }
    const current = await currentUpdates(r.agentDir, updatePackages({ config: config ?? {}, errors: config ? [] : ["unreadable"], safetyFallback: false }));
    const expected = [
      ...current.interrupted.map(({ name, undoLine }) => ({ name, installed: "", latest: "", interrupted: true, undoLine })),
      ...current.updates.map((u) => ({ name: u.name, installed: u.installed, latest: u.latest, ...(u.branch && { branch: u.branch }) })),
    ];
    assert.deepEqual([doc.updates, doc.updatesBlocked], [expected, current.running || current.interrupted.length > 0]);
    return { shown: doc.updates.map((u) => u.name), blocked: doc.updatesBlocked };
  };
  assert.deepEqual(await both(), { shown: [], blocked: false }, "no state file");

  const git = (branch: string, headCommit: string) => ({ source: "https://git.example.invalid/team/tool", feed: "https://git.example.invalid/team/tool", latest: "", branch, headCommit, localHead: sha("a") });
  r.add("waiting", "1.0.0", {});
  r.add("@scope/partly", "1.0.5", { latest: "1.1.0-rc.1" }, { entry: { source: "npm:@scope/partly", skills: [] } });
  r.add("prerelease", "1.0.0-rc.2", { latest: "1.0.0-rc.10" });
  r.add("current", "1.1.0", { latest: "" }, {});
  r.add("updated", "1.1.0", {});
  r.add("removed", "1.0.0", {}, { entry: null });
  r.add("changed-source", "1.0.0", {}, { entry: "npm:changed-source@1.0.0" });
  r.add("gone", "1.0.0", {}, { manifest: null });
  r.add("renamed", "1.0.0", {}, { manifest: { name: "other", version: "1.0.0" } });
  r.add("no-version", "1.0.0", {}, { manifest: { name: "no-version" } });
  r.add("old", "1.0.0", { checkedAt: Date.now() - ROW_MAX_AGE_MS - DAY });
  r.add("almost-old", "1.0.0", { checkedAt: Date.now() - ROW_MAX_AGE_MS + DAY });
  r.add("branch-new", "2.0.0", { ...git("main", sha("b")) }, { head: sha("a") });
  r.add("branch-same", "2.0.0", { ...git("main", sha("a")) }, { head: sha("a") });
  r.add("branch-moved", "2.0.0", { ...git("main", sha("b")) }, { head: sha("c") });
  r.add("tampered-version", "1.0.0", { latest: "1.1.0\n" });
  r.add("tampered-feed", "1.0.0", { feed: "https://u:p@h.example/a" });
  r.add("tampered-branch", "2.0.0", { ...git("a\u001b[31m", sha("b")) }, { head: sha("a") });
  r.save();
  const shown = ["waiting", "@scope/partly", "prerelease", "almost-old", "branch-new"];
  assert.deepEqual(await both(), { shown, blocked: false });

  r.run("ended", "done");
  r.run("undone", "undone");
  r.run("@s/half", "installed");
  r.run("lost", "undoing", { name: "another" });
  assert.deepEqual(await both(), { shown: ["@s/half", "lost", ...shown], blocked: true });
  r.lock(process.pid);
  assert.deepEqual(await both(), { shown, blocked: true }, "a running update script holds the lock: nothing is interrupted, all is blocked");
  r.lock(DEAD_PID);
  assert.deepEqual(await both(), { shown: ["@s/half", "lost", ...shown], blocked: true });

  r.write(path.join(r.agentDir, "foreman.json"), { updates: { packages: [] } });
  assert.deepEqual(await both(), { shown: ["@s/half", "lost"], blocked: true }, "an emptied setting hides the rows, not a run that stopped halfway");
  r.write(path.join(r.agentDir, "foreman.json"), "{");
  assert.deepEqual((await both()).shown, ["@s/half", "lost"], "a config error brings no default back");
});
