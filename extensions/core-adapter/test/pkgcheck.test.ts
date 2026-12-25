// The package update check (pkgcheck.ts): which entries are asked, with which command, what counts as newer, the daily gate and the written state.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { piPackages, runCheck, runsNpm } from "../pkgcheck.ts";
import { readUpdateState, updatesCwd, updatesStateFile, updatesStateLock } from "../pkgupdates.ts";
import { DAY, pkgRig, refs, sha, T0 } from "./_pkgrig.ts";

const URL = "https://git.example.invalid/team/tool";

/** Real calls of the check on macOS, Linux and Windows: the program started, its output and the row the check made of it. */
const PROBE = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "pkg-os-probe.json"), "utf8")) as {
  stdout: Record<"npm" | "git", string>;
  records: { platform: string; node: string; kind: "npm" | "git"; call: string; started: string; exit: number; row: { pin: string; installed: string; latest: string; tag: string } }[];
};

test("an npm entry without a version asks for latest, a range or dist tag for what Pi would install, an exact one for all versions", async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  rig.install("npm:ranged@^1.0", { name: "ranged", version: "1.0.0" });
  rig.install("npm:tagged@next", { name: "tagged", version: "1.0.0" });
  rig.install("npm:@s/exact@1.0.0", { name: "@s/exact", version: "1.0.0" });
  rig.feeds.set("plain@latest version", '"1.1.0"');
  rig.feeds.set("ranged@^1.0 version", '["1.2.0","1.10.0","1.9.0"]');
  rig.feeds.set("tagged@next version", '"2.0.0-rc.1"');
  rig.feeds.set("@s/exact versions", '["1.0.0","3.0.0-beta.1","2.1.0","2.0.0","garbage"]');
  const state = await rig.check(["plain", "ranged", "tagged", "@s/exact"]);
  assert.deepEqual(state.packages.map((p) => [p.name, p.pin, p.latest, p.feed]), [
    ["plain", "none", "1.1.0", "npm:plain"], ["ranged", "npm-other", "1.10.0", "npm:ranged"],
    ["tagged", "npm-other", "", "npm:tagged"], // a dist tag moved to a prerelease is nothing for a stable install
    ["@s/exact", "npm-exact", "2.1.0", "npm:@s/exact"],
  ]);
  assert.deepEqual(state.skipped, []);
  assert.equal(state.packages[0]!.checkedAt, T0);
});

test("a prerelease is offered to an installed prerelease, an equal or older version to nobody, a single version may come as a string", async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:pre@1.0.0-rc.1", { name: "pre", version: "1.0.0-rc.1" });
  rig.install("npm:same", { name: "same", version: "1.0.0" });
  rig.install("npm:older@~1.0", { name: "older", version: "1.0.5" });
  rig.feeds.set("pre versions", '"1.0.0-rc.2"');
  rig.feeds.set("same@latest version", '"1.0.0"');
  rig.feeds.set("older@~1.0 version", '"1.0.4"');
  assert.deepEqual((await rig.check(["pre", "same", "older"])).packages.map((p) => p.latest), ["1.0.0-rc.2", "", ""]);
});

test("a git entry on a version tag gets the newest version tag; garbage and over-long tags do not count", async (t) => {
  const rig = pkgRig(t);
  rig.install(`${URL}@v1.0.0`, { name: "tool", version: "1.0.0" }, { origin: URL });
  rig.feeds.set(`${URL} refs/tags/v1.0.0 refs/heads/v1.0.0`, refs({ "refs/tags/v1.0.0": sha("1"), "refs/heads/v1.0.0": sha("2") }));
  rig.feeds.set(URL, refs({ "refs/tags/v1.0.0": sha("1"), "refs/tags/v1.10.0": sha("3"), "refs/tags/v1.9.0": sha("4"), "refs/tags/v9": sha("5"), [`refs/tags/v9.0.0+${"x".repeat(64)}`]: sha("6"), "refs/tags/v2.0.0-rc.1": sha("7"), "refs/tags/x\u001b[31m": sha("8") }) + `${sha("9")}\trefs/tags/v8.0.0`);
  const [row] = (await rig.check(["tool"])).packages;
  assert.deepEqual([row!.pin, row!.latest, row!.tag, row!.branch, row!.feed], ["git-ref", "1.10.0", "v1.10.0", undefined, URL], "the tag wins over a branch of its name; the cut-off last line is dropped");
});

test("an unpinned git entry follows the clone's branch by its exact name, a named branch its own; tags do not count", async (t) => {
  const rig = pkgRig(t);
  const other = `${URL}2`;
  rig.install(URL, { name: "tool", version: "1.0.0" }, { origin: URL, head: sha("a") });
  rig.install(`${other}@dev`, { name: "tool2", version: "1.0.0" }, { origin: other, head: sha("a") });
  rig.feeds.set(`${URL} refs/heads/main`, refs({ "refs/heads/x/refs/heads/main": sha("e"), "refs/heads/main": sha("b") }));
  rig.feeds.set(`${other} refs/tags/dev refs/heads/dev`, refs({ "refs/heads/dev": sha("c") }));
  rig.feeds.set(`${other} refs/heads/dev`, refs({ "refs/heads/dev": sha("c") }));
  const rows = (await rig.check(["tool", "tool2"])).packages;
  assert.deepEqual(rows.map((r) => [r.pin, r.latest, r.tag, r.branch, r.headCommit, r.localHead]), [["none", "", "", "main", sha("b"), sha("a")], ["git-branch", "", "", "dev", sha("c"), sha("a")]]);
});

test("an unpinned clone that is on no branch follows the server's default branch", async (t) => {
  const rig = pkgRig(t);
  rig.install(URL, { name: "tool", version: "1.0.0" }, { origin: URL, branch: "" });
  rig.feeds.set(`${URL} refs/heads/trunk`, refs({ "refs/heads/trunk": sha("b") }));
  assert.equal((await rig.check(["tool"])).packages[0]!.branch, "trunk");
});

test("what cannot be checked is skipped with its reason and asks no server", async (t) => {
  const rig = pkgRig(t);
  const git = (name: string, source: string, origin: string, config = {}) => rig.install(source, { name, version: "1.0.0" }, { origin, config });
  rig.install("../local", { name: "local", version: "1.0.0" });
  rig.install("npm:twice", { name: "twice", version: "1.0.0" });
  rig.install("/x/twice", { name: "twice", version: "1.0.0" });
  rig.install("npm:broken", null);
  rig.entries.push({ source: "npm:absent" });
  rig.install("npm:unversioned", { name: "unversioned" });
  git("http", "http://git.example.invalid/a/http", "http://git.example.invalid/a/http");
  git("password", "https://git.example.invalid/a/password", "https://me:hunter2@git.example.invalid/a/password");
  git("password2", "https://me:hunter2@git.example.invalid/a/password2", "https://me:hunter2@git.example.invalid/a/password2");
  git("transport", "https://git.example.invalid/a/transport", "ext::sh -c id");
  git("file", "https://git.example.invalid/a/file", "file:///x");
  git("ssh", "https://git.example.invalid/a/ssh", "https://git.example.invalid/a/ssh", { "config --get core.sshCommand": "ssh -i key" });
  git("commit", `https://git.example.invalid/a/commit@${sha("a")}`, "https://git.example.invalid/a/commit");
  rig.install("npm:bundled-one", { name: "bundled-one", version: "1.0.0" });
  rig.install("npm:unlisted", { name: "unlisted", version: "1.0.0" });
  rig.feeds.set("unversioned@latest version", '"1.0.0"');
  const names = ["local", "twice", "broken", "absent", "unversioned", "http", "password", "password2", "transport", "file", "ssh", "commit", "bundled-one", "never-installed"];
  const state = await rig.check(names);
  assert.deepEqual(Object.fromEntries(state.skipped.map((s) => [s.name, s.reason])), {
    local: "local-path", twice: "duplicate", broken: "no-manifest", absent: "no-manifest", unversioned: "no-manifest", http: "unsupported-url", password: "unsupported-url",
    password2: "unsupported-url", transport: "unsupported-url", file: "unsupported-url", ssh: "custom-ssh", commit: "pinned-commit",
  });
  assert.deepEqual(state.packages, []);
  assert.deepEqual(rig.network().map((c) => c.args[1]), ["unversioned@latest"]);
  assert.doesNotMatch(rig.stateText(), /hunter2|ext::|file:/);
});

test("a tag that is no version and an unknown ref are pinned commits; GIT_SSH_COMMAND of the user skips every git feed", async (t) => {
  const rig = pkgRig(t);
  rig.install(`${URL}@stable`, { name: "tool", version: "1.0.0" }, { origin: URL });
  rig.install(`${URL}2@abc1234`, { name: "tool2", version: "1.0.0" }, { origin: `${URL}2` });
  rig.feeds.set(`${URL} refs/tags/stable refs/heads/stable`, refs({ "refs/tags/stable": sha("1") }));
  rig.feeds.set(`${URL}2 refs/tags/abc1234 refs/heads/abc1234`, "");
  assert.deepEqual((await rig.check(["tool", "tool2"])).skipped.map((s) => s.reason), ["pinned-commit", "pinned-commit"]);
  const before = rig.network().length;
  assert.deepEqual((await rig.check(["tool"], { env: { GIT_SSH_COMMAND: "plink" } })).skipped, [{ name: "tool", reason: "custom-ssh" }]);
  assert.equal(rig.network().length, before);
});

test("npm runs as Pi's npmCommand; pnpm and bun are skipped", async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  rig.feeds.set("plain@latest version", '"1.1.0"');
  rig.npmCommand = ["mise", "exec", "--", "npm"];
  assert.equal((await rig.check(["plain"])).packages[0]!.latest, "1.1.0");
  const call = rig.network()[0]!;
  assert.deepEqual([call.command, ...call.args], ["mise", "exec", "--", "npm", "view", "plain@latest", "version", "--json", "--prefix", path.join(rig.agentDir, "npm")]);
  rig.calls.length = 0;
  for (const command of [["pnpm"], ["/opt/bun"], ["mise", "exec", "--", "pnpm"], ["mise", "x", "pnpm"]]) {
    rig.npmCommand = command;
    const state = await rig.check(["plain"]);
    assert.deepEqual([state.packages, state.skipped], [[], [{ name: "plain", reason: "package-manager" }]], command.join(" "));
  }
  assert.deepEqual(rig.calls, []);
});

test("every call runs without a prompt, in the neutral folder, with a 20 s limit", async (t) => {
  const rig = pkgRig(t);
  rig.install(URL, { name: "tool", version: "1.0.0" }, { origin: URL });
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  await rig.check(["tool", "plain"], { env: { PATH: "/bin", GIT_ASKPASS: "/x/askpass" } });
  assert.ok(rig.calls.length >= 5);
  for (const { args, options } of rig.calls) {
    assert.equal(options.cwd, updatesCwd(rig.agentDir));
    assert.equal(options.timeoutMs, 20_000);
    assert.equal(options.input, undefined, "stdin is closed");
    const { GIT_TERMINAL_PROMPT, GIT_ASKPASS, GIT_ALLOW_PROTOCOL, npm_config_yes } = options.env!;
    assert.deepEqual([GIT_TERMINAL_PROMPT, GIT_ASKPASS, GIT_ALLOW_PROTOCOL, npm_config_yes], ["0", "", "https:ssh", "false"], args.join(" "));
  }
});

test("on Windows npm.cmd is looked up on PATH and starts through cmd.exe", { skip: process.platform === "win32" }, async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:plain@>=1 <3", { name: "plain", version: "1.0.0" });
  const bin = path.join(rig.base, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "npm.CMD"), "");
  // the lookup splits a Windows PATH at ";"
  await rig.check(["plain"], { platform: "win32", env: { Path: bin, PATHEXT: ".CMD", ComSpec: "cmd-of-test" } });
  const [call] = rig.calls;
  assert.equal(call!.command, "cmd-of-test");
  assert.equal(call!.options.windowsVerbatimArguments, true);
  assert.ok(call!.args[3]!.startsWith(`""${path.join(bin, "npm.CMD")}" view "plain@>=1 <3" version --json --prefix `), call!.args[3]);
});

for (const { platform, kind, call, started, exit, row } of PROBE.records) {
  test(`the recorded ${kind} output of ${platform} gives the recorded row`, async (t) => {
    const rig = pkgRig(t);
    const feed = call.split(" ")[kind === "npm" ? 2 : 5]!;
    const name = path.posix.basename(feed);
    if (kind === "npm") rig.install(`npm:${name}@${row.installed}`, { name, version: row.installed });
    else rig.install(`${feed}@v${row.installed}`, { name, version: row.installed }, { origin: feed });
    rig.feeds.set(`${feed} refs/tags/v${row.installed} refs/heads/v${row.installed}`, refs({ [`refs/tags/v${row.installed}`]: sha("1") }));
    const bin = path.join(rig.base, "bin"); // where the Windows search finds npm
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "npm.CMD"), "");
    const programs: string[] = [];
    const { packages } = await rig.check([name], {
      platform,
      env: platform === "win32" ? { Path: bin, PATHEXT: ".CMD" } : { PATH: "/bin" },
      spawner: async (command, args, options) => {
        // only the recorded call gets the recorded answer; on Windows the npm arguments are one cmd.exe line
        if (!args.join(" ").includes(call.slice(`${kind} `.length))) return rig.spawner(command, args, options);
        programs.push(command);
        return { code: exit, stdout: PROBE.stdout[kind], stderr: "", timedOut: false };
      },
    });
    assert.deepEqual(programs, [started]);
    assert.deepEqual(packages.map(({ pin, installed, latest, tag }) => ({ pin, installed, latest, tag })), [row]);
  });
}

test("a program planted in the folder the check was started from is not picked, by Pi's lookup or by the Windows search for npm", async (t) => {
  const rig = pkgRig(t);
  const pi = path.join(rig.base, "pi");
  const project = path.join(rig.base, "project");
  const bin = path.join(rig.base, "bin");
  for (const dir of [pi, project, bin]) fs.mkdirSync(dir);
  for (const dir of [project, bin]) fs.writeFileSync(path.join(dir, "npm.CMD"), "");
  const installedPath = rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  fs.writeFileSync(path.join(pi, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", exports: { ".": { import: "./entry.js" } } }));
  fs.writeFileSync(path.join(pi, "entry.js"), `export const SettingsManager = { create: () => ({ getNpmCommand: () => undefined }) };
export class DefaultPackageManager { listConfiguredPackages() { return [{ scope: "user", source: "npm:plain", installedPath: ${JSON.stringify(installedPath)}, }, { scope: "project", source: "npm:plain" }].map((p) => (globalThis.lookupCwd = process.cwd(), p)); } }
`);
  const before = process.cwd();
  process.chdir(project);
  await runCheck(rig.input(["plain"], { packages: piPackages, piRoot: pi, platform: "win32", env: { Path: bin, PATHEXT: ".CMD" } }), false).finally(() => process.chdir(before)); // Windows cannot remove a folder in use
  assert.equal((globalThis as { lookupCwd?: string }).lookupCwd, updatesCwd(rig.agentDir));
  assert.ok(rig.calls[0]!.args[3]!.startsWith(`""${path.join(bin, "npm.CMD")}" view`), rig.calls[0]!.args[3]);
});

test("a failed or hanging feed keeps the last row with its old time and stores no error text; the other packages are checked", async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  rig.install("npm:other", { name: "other", version: "1.0.0" });
  for (const name of ["plain", "other"]) rig.feeds.set(`${name}@latest version`, '"1.1.0"');
  const first = await rig.check(["plain", "other"]);
  rig.now += 2 * DAY;
  for (const answer of [{ timedOut: true } as const, { code: 1 }, "not json", "{}", '""']) {
    rig.feeds.set("plain@latest version", answer);
    const state = await rig.check(["plain", "other"]);
    assert.deepEqual(state.skipped, [{ name: "plain", reason: "failed" }]);
    assert.deepEqual(state.packages, [first.packages[0], { ...first.packages[1], checkedAt: rig.now }]);
    assert.doesNotMatch(rig.stateText(), /secret|error/i);
  }
  rig.entries.shift();
  assert.deepEqual((await rig.check(["plain", "other"])).packages.map((p) => p.name), ["other"], "a package that is gone loses its row");
});

test("the daily check runs once a day; the attempt is written before the first call, and a failure is not repeated that day", async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  let during = 0;
  const spawner: typeof rig.spawner = (...a) => {
    during = readUpdateState(rig.agentDir)!.attemptedAt;
    return rig.spawner(...a);
  };
  const daily = () => runCheck(rig.input(["plain"], { spawner }), true);
  assert.equal(await daily(), "checked");
  assert.equal(during, T0);
  rig.now += DAY - 1;
  assert.equal(await daily(), "fresh");
  assert.equal(rig.network().length, 1);
  rig.now += 1;
  assert.equal(await daily(), "checked");
  assert.equal(rig.network().length, 2);
  assert.equal(await runCheck(rig.input(["plain"]), false), "checked", "--now passes the gate");
  assert.equal(readUpdateState(rig.agentDir)!.piRoot, path.join(rig.base, "pi"));
});

test("a run that dies in Pi's lookup leaves the attempt; two starters run one check; a lock that stays held ends the run without a check", async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  await assert.rejects(runCheck(rig.input(["plain"], { packages: async () => { throw new Error("boom"); } }), true));
  assert.equal(await runCheck(rig.input(["plain"]), true), "fresh");
  rig.now += DAY;
  assert.deepEqual((await Promise.all([runCheck(rig.input(["plain"]), true), runCheck(rig.input(["plain"]), true)])).sort(), ["checked", "fresh"]);
  rig.now += DAY;
  const before = rig.network().length;
  fs.writeFileSync(updatesStateLock(rig.agentDir), "held");
  assert.equal(await runCheck(rig.input(["plain"]), true), "busy");
  assert.equal(rig.network().length, before);
});

test("a run that ends after a later one was started does not overwrite its result", async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  rig.feeds.set("plain@latest version", '"1.1.0"');
  let release = (): void => undefined;
  const slow = runCheck(rig.input(["plain"], { spawner: async (...a) => { await new Promise<void>((r) => (release = r)); return rig.spawner(...a); } }), true);
  await new Promise((r) => setImmediate(r));
  rig.feeds.set("plain@latest version", '"1.2.0"');
  await rig.check(["plain"]);
  const later = rig.stateText();
  rig.feeds.set("plain@latest version", '"1.1.0"');
  release();
  assert.equal(await slow, "superseded");
  assert.equal(rig.stateText(), later);
  assert.deepEqual(fs.readdirSync(path.dirname(updatesStateFile(rig.agentDir))).sort(), ["updates-cwd", "updates-state.json"], "no lock or temp file stays");
});

test("on Windows the name of the package manager counts in any case, elsewhere as written", () => {
  for (const command of [["NPM.CMD"], ["C:\\Tools\\Npm.Cmd"], ["mise", "exec", "--", "NPM"], ["npm"]]) assert.equal(runsNpm(command, "win32"), true, command.join(" "));
  for (const command of [["PNPM.CMD"], ["C:\\npm\\Bun.exe"], ["NPM", "PNPM"]]) assert.equal(runsNpm(command, "win32"), false, command.join(" "));
  assert.equal(runsNpm(["NPM"], "linux"), false);
  assert.equal(runsNpm(["/opt/npm"], "linux"), true);
});

test("a package is checked with npmCommand NPM.CMD on Windows", { skip: process.platform === "win32" }, async (t) => {
  const rig = pkgRig(t);
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  const bin = path.join(rig.base, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "NPM.CMD"), "");
  rig.npmCommand = ["NPM.CMD"];
  await rig.check(["plain"], { platform: "win32", env: { Path: bin, PATHEXT: ".CMD" } });
  assert.ok(rig.calls[0]?.args[3]?.startsWith(`""${path.join(bin, "NPM.CMD")}" view plain@latest version`), rig.calls[0]?.args[3]);
});

test("a clone on a commit of a GitHub fork: the source is asked for its HEAD, for a commit pin and for a tag that is no version", async (t) => {
  const rig = pkgRig(t);
  const origin = "https://github.com/me/fork.git";
  rig.github = { ahead: { main: 18, v2: 1 }, releases: [{ tag_name: "v2", published_at: "2026-10-04T10:00:00Z" }, { tag_name: "v1" }] };
  rig.install(`https://github.com/me/fork@${sha("a")}`, { name: "tool", version: "1.0.0" }, { origin, head: sha("a") });
  rig.install("https://github.com/me/fork@stable", { name: "tool2", version: "1.0.0" }, { origin: "git@github.com:me/fork.git", head: sha("b") });
  rig.feeds.set("git@github.com:me/fork.git refs/tags/stable refs/heads/stable", refs({ "refs/tags/stable": sha("b") }));
  const { skipped, packages } = await rig.check(["tool", "tool2"]);
  assert.deepEqual(packages, []);
  assert.deepEqual(skipped.map((s) => [s.name, s.reason, s.source?.commit, s.source?.repo, s.source?.newCommits, s.source?.releases.map((r) => r.version)]), [
    ["tool", "pinned-commit", sha("a"), "them/source", 18, ["v2"]], ["tool2", "pinned-commit", sha("b"), "them/source", 18, ["v2"]],
  ]);
  assert.equal(rig.asked.length, 10);
});

test("no source: other host, no fork, unreadable HEAD, custom ssh and a failed ls-remote; a failed first question is kept as not checked", async (t) => {
  const rig = pkgRig(t);
  const add = (name: string, origin: string, more: object = {}, ref = sha("a")) => rig.install(`https://github.com/me/${name}@${ref}`, { name, version: "1.0.0" }, { origin, ...more });
  add("other", `${URL}`);
  add("nohead", "https://github.com/me/fork", { config: { "rev-parse HEAD": "" } });
  add("ssh", "https://github.com/me/fork", { config: { "config --get core.sshCommand": "ssh -i key" } });
  add("dead", "https://github.com/me/fork", {}, "stable");
  assert.deepEqual((await rig.check(["other", "nohead", "ssh", "dead"])).skipped, [
    { name: "other", reason: "pinned-commit" }, { name: "nohead", reason: "pinned-commit" }, { name: "ssh", reason: "custom-ssh" }, { name: "dead", reason: "failed" },
  ]);
  assert.deepEqual(rig.asked, []);
  add("own", "https://github.com/me/fork");
  rig.github = { fail: { repo: { body: '{"fork":false}' } } };
  assert.deepEqual((await rig.check(["own"])).skipped, [{ name: "own", reason: "pinned-commit" }]);
  rig.github = undefined;
  const [entry] = (await rig.check(["own"])).skipped;
  assert.deepEqual([entry!.source?.error, entry!.source?.repo, entry!.source?.newCommits], ["no answer", null, null]);
});

test("the source questions of all packages share 20 s; the npm rows are stored", async (t) => {
  const rig = pkgRig(t);
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  rig.github = { ahead: { main: 1 } };
  for (const name of ["one", "two"]) rig.install(`https://github.com/me/fork@${sha("a")}`, { name, version: "1.0.0" }, { origin: "https://github.com/me/fork" });
  rig.install("npm:plain", { name: "plain", version: "1.0.0" });
  rig.feeds.set("plain@latest version", '"1.1.0"');
  const slow: typeof fetch = (url, init) => {
    clock += 8000;
    return rig.fetch(url, init);
  };
  const state = await rig.check(["one", "two", "plain"], { fetch: slow });
  assert.equal(rig.asked.length, 3);
  assert.deepEqual(state.skipped.map((s) => [s.source?.newCommits, s.source?.error]), [[1, null], [null, "no answer"]]);
  assert.equal(state.packages[0]!.latest, "1.1.0");
});
