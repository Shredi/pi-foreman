// `foreman update-check --packages` and the daily run (pkgcli.ts): modes, texts, exit codes. No process, no network.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { DAY, pkgRig, plantProgram, refs, sha, T0 } from "./_pkgrig.ts";
import type { Fake } from "./_forkrig.ts";
import { main, realDeps, USAGE } from "../pkgcli.ts";
import { readUpdateState, RUN_DIR, RUN_PHASE_FILE, updateDirName, updatesDir, updatesStateFile } from "../pkgupdates.ts";

function cli(t: TestContext) {
  const rig = pkgRig(t);
  const c = {
    rig, names: ["pkg-a"], errors: [] as string[], safetyFallback: false, configReads: 0,
    async run(argv: string[], env: Record<string, string> = {}) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await main(argv, {
        env: { PI_CODING_AGENT_DIR: rig.agentDir, ...env }, out: (s) => void out.push(s), err: (s) => void err.push(s),
        loadConfig: async () => (c.configReads++, { config: { updates: { packages: c.names } }, errors: c.errors, safetyFallback: c.safetyFallback }),
        check: { pkgRoot: rig.pkgRoot, spawner: rig.spawner, fetch: rig.fetch, now: () => rig.now, platform: "linux", packages: rig.input([]).packages },
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    },
  };
  return c;
}
const ROOT = ["--pi-root", path.resolve("/opt/pi")];

test("usage errors exit 2 and read nothing", async (t) => {
  const c = cli(t);
  for (const argv of [[], ["--now"], ["--daily", "--packages"], ["--daily", "--now"], ["--packages", "--nope"], ["--packages", "x"]]) assert.deepEqual(await c.run(argv), { code: 2, out: "", err: USAGE }, argv.join(" "));
  assert.equal(c.configReads, 0);
});

test("without --now the stored result is shown and no feed is asked; --now checks first", async (t) => {
  const c = cli(t);
  c.rig.install("npm:pkg-a", { name: "pkg-a", version: "0.2.0" });
  c.rig.feeds.set("pkg-a@latest version", '"0.3.0"');
  assert.equal((await c.run(["--packages", ...ROOT])).out, "No check yet. --now runs one.");
  assert.equal(c.rig.calls.length, 0);
  assert.deepEqual(await c.run(["--packages", "--now", ...ROOT]), { code: 0, out: "pkg-a 0.3.0 (installed 0.2.0)\nLast check: 2026-01-31 12:00 UTC. --now checks again.", err: "" });
  assert.equal(readUpdateState(c.rig.agentDir)!.piRoot, ROOT[1]);
  const calls = c.rig.calls.length;
  assert.match((await c.run(["--packages"])).out, /^pkg-a 0\.3\.0/, "outside Pi, with the folder of the last run");
  assert.equal(c.rig.calls.length, calls);
});

test("without any known Pi folder the text says so and nothing else", async (t) => {
  const c = cli(t);
  for (const argv of [["--packages"], ["--packages", "--now"]]) assert.match((await c.run(argv)).out, /^Run \/foreman update-check once inside Pi[^\n]*$/);
  assert.ok(!fs.existsSync(updatesStateFile(c.rig.agentDir)));
});

test("every package of the setting gets a line: current, changed, skipped with its reason, bundled, unknown, failed with the last answer", async (t) => {
  const c = cli(t);
  c.names = ["pkg-a", "pkg-b", "pkg-c", "bundled-one", "pkg-gone", "pkg-f"];
  c.rig.install("npm:pkg-a", { name: "pkg-a", version: "1.0.0" });
  const b = c.rig.install("npm:pkg-b", { name: "pkg-b", version: "1.0.0" });
  c.rig.install("/src/pkg-c", { name: "pkg-c", version: "1.0.0" });
  c.rig.install("npm:pkg-f", { name: "pkg-f", version: "1.0.0" });
  for (const n of ["pkg-a", "pkg-b"]) c.rig.feeds.set(`${n}@latest version`, '"1.0.0"');
  c.rig.feeds.set("pkg-f@latest version", '"1.1.0"');
  await c.run(["--packages", "--now", ...ROOT]);
  c.rig.feeds.delete("pkg-f@latest version");
  c.rig.now = T0 + DAY;
  await c.run(["--packages", "--now", ...ROOT]);
  c.rig.setVersion(b, "pkg-b", "0.9.0");
  const { out, code } = await c.run(["--packages"]);
  assert.equal(code, 0);
  assert.deepEqual(out.split("\n"), [
    "pkg-a: nothing newer",
    "pkg-b: the last result no longer fits, check again",
    "pkg-c: not checked: installed from a local path",
    "bundled-one: part of pi-foreman, updated with it",
    "pkg-gone: no result: not one of your Pi packages, or not checked yet",
    "pkg-f 1.1.0 (installed 1.0.0); the last check failed, this is from 2026-01-31 12:00 UTC",
    "Last check: 2026-02-01 12:00 UTC. --now checks again.",
  ]);
  assert.ok(!out.includes("secret error text"));
});

test("--json prints one object; an interrupted run is listed and blocks updates", async (t) => {
  const c = cli(t);
  c.rig.install("git:github.com/x/pkg-a", { name: "pkg-a", version: "1.0.0" }, { origin: "https://github.com/x/pkg-a" });
  c.rig.feeds.set("https://github.com/x/pkg-a refs/heads/main", refs({ "refs/heads/main": sha("a") }));
  const run = path.join(updatesDir(c.rig.agentDir), updateDirName("pkg-a", new Date(T0)), RUN_DIR);
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, RUN_PHASE_FILE), "setup");
  const doc = JSON.parse((await c.run(["--packages", "--now", "--json", ...ROOT])).out);
  assert.deepEqual(Object.keys(doc), ["attemptedAt", "packages", "interrupted", "updatesBlocked"]);
  assert.equal(doc.updatesBlocked, true);
  assert.equal(doc.interrupted[0].name, "pkg-a");
  const { out } = await c.run(["--packages"]);
  assert.match(out.split("\n")[0]!, /^update of pkg-a stopped halfway\. Close Pi and run: sh ".*" undo$/);
});

test("an empty setting, a config error and offline mode check nothing and say why", async (t) => {
  const c = cli(t);
  c.rig.install("npm:pkg-a", { name: "pkg-a", version: "1.0.0" });
  assert.match((await c.run(["--packages", "--now", ...ROOT], { PI_OFFLINE: "yes" })).out, /offline mode is on/);
  c.names = [];
  assert.deepEqual(await c.run(["--packages", "--now", ...ROOT]), { code: 0, out: "No package is checked: updates.packages is empty.", err: "" });
  c.names = ["pkg-a"];
  c.errors = ["bad key"];
  const broken = await c.run(["--packages", "--now", ...ROOT]);
  assert.equal(broken.code, 1);
  assert.match(broken.out, /the config has an error/);
  assert.equal(c.rig.calls.length, 0);
  assert.ok(!fs.existsSync(updatesStateFile(c.rig.agentDir)));
});

test("Pi's package list that cannot be read is named, with exit 1", async (t) => {
  const c = cli(t);
  const code = await main(["--packages", "--now", ...ROOT], {
    env: { PI_CODING_AGENT_DIR: c.rig.agentDir }, out: (s) => assert.match(s, /package list could not be read \(no Pi package in /), err: () => assert.fail(),
    loadConfig: async () => ({ config: { updates: { packages: ["pkg-a"] } }, errors: [], safetyFallback: false }),
  });
  assert.equal(code, 1);
});

test("--daily is silent and stops before the config read when offline, checked today or without Pi's folder", async (t) => {
  const c = cli(t);
  c.rig.install("npm:pkg-a", { name: "pkg-a", version: "1.0.0" });
  c.rig.feeds.set("pkg-a@latest version", '"1.1.0"');
  const quiet = { code: 0, out: "", err: "" };
  assert.deepEqual(await c.run(["--daily"]), quiet);
  assert.deepEqual(await c.run(["--daily", ...ROOT], { PI_OFFLINE: "1" }), quiet);
  assert.equal(c.configReads, 0);
  c.safetyFallback = true;
  assert.deepEqual(await c.run(["--daily", ...ROOT]), quiet);
  assert.equal(c.rig.calls.length, 0, "a config that failed to load checks nothing");
  c.safetyFallback = false;
  assert.deepEqual(await c.run(["--daily", ...ROOT]), quiet);
  assert.equal(c.rig.network().length, 1);
  assert.deepEqual(await c.run(["--daily", ...ROOT]), quiet);
  assert.equal(c.rig.network().length, 1);
  assert.equal(c.configReads, 2);
});

test("the config read does not run a Python planted in the folder the command was started in", { skip: process.platform === "win32" }, async (t) => {
  const rig = pkgRig(t);
  const planted = plantProgram(t, rig.base, "python3");
  await realDeps({}).loadConfig(rig.agentDir);
  assert.equal(planted(), false);
});

test("a commit of a GitHub fork: the text and --json name what the source has, or that it was not checked; offline asks nothing", async (t) => {
  const c = cli(t);
  c.rig.install(`https://github.com/me/fork@${sha("a")}`, { name: "pkg-a", version: "1.0.0" }, { origin: "https://github.com/me/fork" });
  const line = async (github: Fake | undefined) => {
    c.rig.github = github;
    return (await c.run(["--packages", "--now", ...ROOT])).out.split("\n")[0];
  };
  const today = "pkg-a: not checked: pinned to a commit, or to a ref that is no version and no branch";
  const pin = "pkg-a: pinned to commit aaaaaaaa of the fork me/fork; source them/source";
  assert.equal(await line(undefined), `${today}; source not checked (no answer)`);
  assert.equal(await line({ fail: { repo: { status: 403, remaining: "0" } } }), `${today}; source not checked (rate limited)`);
  assert.equal(await line({ fail: { "compare:main": { status: 500 } } }), `${pin} not checked (HTTP 500)`);
  assert.equal(await line({ fail: { releases: { status: 500 } } }), `${pin}: no new commits on main, releases not checked (HTTP 500)`);
  assert.equal(await line({ fail: { repo: { body: '{"fork":false}' } } }), today);
  assert.equal(await line({ ahead: { main: 18, v2: 1 }, releases: [{ tag_name: "v2", published_at: "2026-10-04T10:00:00Z" }, { tag_name: "v1" }] }), `${pin}: 18 new commits on main, 1 new release: v2 (2026-10-04)`);
  const asked = c.rig.asked.length;
  const { packages } = JSON.parse((await c.run(["--packages", "--json"])).out);
  assert.deepEqual([packages[0].status, packages[0].reason, packages[0].source.newCommits, packages[0].source.url], ["unchecked", "pinned-commit", 18, `https://github.com/me/fork/compare/${sha("a")}...them:source:main`]);
  const offline = (await c.run(["--packages", "--now"], { PI_OFFLINE: "1" })).out;
  assert.match(offline, /18 new commits on main.*\nNo check: offline mode is on \(PI_OFFLINE\)\.\nLast check: /);
  assert.equal(c.rig.asked.length, asked);
});
