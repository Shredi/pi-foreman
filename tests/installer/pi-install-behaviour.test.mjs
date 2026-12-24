// What the pinned Pi and the real npm do when a package is installed at an exact version, moved to a commit and checked afterwards. The update
// hand-over builds on this behaviour, so a Pi update that changes it must fail here. Local registry and git feed only (fixtures/pkg-feed.mjs).
import "./_hermetic-env.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createGitFeed, createPkgSandbox, PI_ROOT, run, startRegistry } from "./fixtures/pkg-feed.mjs";

const LISTER = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "pi-packages.mjs");

let registry;
before(async () => {
  registry = await startRegistry();
  for (const name of ["feed-tools", "feed-other"]) for (const v of ["1.0.0", "1.1.0", "1.2.0"]) registry.publish(name, v);
  registry.publish("feed-tools", "2.0.0-rc.1", { tag: "next" });
});
after(() => registry.close());

function sandbox(t) {
  const sb = createPkgSandbox({ registry: registry.url });
  t.after(() => sb.remove());
  return sb;
}
const ok = (r) => {
  assert.equal(r.status, 0, r.out);
  return r;
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const npmDir = (sb, name) => path.join(sb.npmRoot, "node_modules", name);
const npmVersion = (sb, name) => readJson(path.join(npmDir(sb, name), "package.json")).version;
const lockEntry = (sb, name) => readJson(path.join(sb.npmRoot, "package-lock.json")).packages[`node_modules/${name}`];
const cloneDir = (sb, repo) => path.join(sb.agentDir, "git", "git.example.invalid", ...repo.split("/"));
const git = (sb, dir, ...args) => ok(spawnSync("git", ["-C", dir, ...args], { env: sb.env, encoding: "utf8", windowsHide: true })).stdout.trim();
/** The packages plain Node sees through Pi's own classes (`action`: list, or resolve for the lookup of a Pi start). */
const viaNode = async (sb, action) => JSON.parse(ok(await run(process.execPath, [LISTER, PI_ROOT, sb.cwd, action], { cwd: sb.cwd, env: sb.env })).stdout);

test("plain Node lists a filled agent dir through Pi's package manager: source and installed path of an npm and a git entry", async (t) => {
  const sb = sandbox(t);
  const feed = createGitFeed(sb, "team/feed-git");
  feed.commit("1.0.0");
  feed.tag("v1.0.0");
  ok(await sb.pi(["install", "npm:feed-tools@1.0.0"]));
  ok(await sb.pi(["install", `${feed.url}@v1.0.0`]));
  assert.deepEqual(await viaNode(sb, "list"), [
    { source: "npm:feed-tools@1.0.0", scope: "user", filtered: false, installedPath: npmDir(sb, "feed-tools") },
    { source: `${feed.url}@v1.0.0`, scope: "user", filtered: false, installedPath: cloneDir(sb, "team/feed-git") },
  ]);
  assert.equal(npmVersion(sb, "feed-tools"), "1.0.0");
  assert.equal(git(sb, cloneDir(sb, "team/feed-git"), "config", "--get", "remote.origin.url"), feed.url, "the clone keeps the address of the entry");
});

test("pi install npm:<name>@<version> over an entry of any kind installs that version, up or down, and replaces only the source in place", async (t) => {
  const sb = sandbox(t);
  ok(await sb.pi(["install", "npm:feed-tools@1.0.0"]));
  ok(await sb.pi(["install", "npm:feed-other@1.0.0"]));
  const filters = { extensions: ["extensions/a.ts"], skills: [] };
  let target = "1.1.0";
  for (const spec of ["@1.0.0", "", "@^1.0.0", "@next"]) {
    sb.setPackages([{ source: `npm:feed-tools${spec}`, ...filters }, "npm:feed-other@1.0.0"]);
    ok(await sb.pi(["install", `npm:feed-tools@${target}`]));
    assert.equal(npmVersion(sb, "feed-tools"), target, `over npm:feed-tools${spec}`);
    assert.deepEqual(sb.packages(), [{ source: `npm:feed-tools@${target}`, ...filters }, "npm:feed-other@1.0.0"]);
    assert.equal(npmVersion(sb, "feed-other"), "1.0.0", "the other package stays");
    target = target === "1.1.0" ? "1.0.0" : "1.1.0";
  }
});

test("pi update leaves a pinned npm entry alone, named or not, and moves an unpinned one", async (t) => {
  const sb = sandbox(t);
  ok(await sb.pi(["install", "npm:feed-tools@1.0.0"]));
  ok(await sb.pi(["install", "npm:feed-other@1.0.0"]));
  sb.setPackages(["npm:feed-tools@1.0.0", "npm:feed-other"]);
  registry.requests.length = 0;
  ok(await sb.pi(["update", "npm:feed-tools@1.0.0"]));
  assert.deepEqual(registry.requests, [], "a pinned entry is not even looked up");
  ok(await sb.pi(["update", "--extensions"]));
  assert.equal(npmVersion(sb, "feed-tools"), "1.0.0");
  assert.equal(npmVersion(sb, "feed-other"), "1.2.0");
  assert.deepEqual(sb.packages(), ["npm:feed-tools@1.0.0", "npm:feed-other"]);
});

for (const [kind, first, last] of [["tag", "@v1.0.0", "@v1.1.0"], ["unpinned", "", ""], ["branch", "@main", "@main"]]) {
  test(`a git entry (${kind}) set to @<commit> moves to that commit with pi update, and a rewritten ref moves nothing before the next pi update`, async (t) => {
    const sb = sandbox(t);
    const feed = createGitFeed(sb, "team/feed-git");
    const old = feed.commit("1.0.0");
    feed.tag("v1.0.0");
    ok(await sb.pi(["install", `${feed.url}${first}`]));
    const clone = cloneDir(sb, "team/feed-git");
    const head = () => git(sb, clone, "rev-parse", "HEAD");
    assert.equal(head(), old);
    // the target is no head of a branch or tag, and the branch moves on: only the commit names it
    const target = feed.commit("1.0.5");
    const newest = feed.commit("1.1.0");
    feed.tag("v1.1.0");
    const filters = { skills: ["skills/a"] };
    const entry = (ref) => [{ source: `${feed.url}${ref}`, ...filters }];

    sb.setPackages(entry(`@${target}`));
    ok(await sb.pi(["update", `${feed.url}@${target}`]));
    assert.equal(head(), target);
    assert.equal(readJson(path.join(clone, "package.json")).version, "1.0.5");
    assert.deepEqual(sb.packages(), entry(`@${target}`), "pi update leaves the entry as it was written");

    sb.setPackages(entry(last));
    await viaNode(sb, "resolve");
    ok(await sb.pi(["list"]));
    assert.equal(head(), target, "the lookup of a Pi start does not move the clone");
    ok(await sb.pi(["update", `${feed.url}${last}`]));
    assert.equal(head(), newest, "the next pi update follows the written ref");

    sb.setPackages(entry(`@${old}`));
    ok(await sb.pi(["update", `${feed.url}@${old}`]));
    assert.equal(head(), old, "and back to the old commit");
  });
}

test("a git server that speaks only the old protocol refuses a commit that is no branch or tag head: pi update fails and the clone stays", async (t) => {
  const sb = sandbox(t);
  const feed = createGitFeed(sb, "team/feed-git");
  const old = feed.commit("1.0.0");
  ok(await sb.pi(["install", feed.url]));
  const target = feed.commit("1.0.5");
  const newest = feed.commit("1.1.0");
  fs.appendFileSync(sb.env.GIT_CONFIG_GLOBAL, "[protocol]\n\tversion = 0\n");
  const update = (commit) => {
    sb.setPackages([`${feed.url}@${commit}`]);
    return sb.pi(["update", `${feed.url}@${commit}`]);
  };
  const head = () => git(sb, cloneDir(sb, "team/feed-git"), "rev-parse", "HEAD");
  const refused = await update(target);
  assert.notEqual(refused.status, 0, refused.out);
  assert.match(refused.out, /git fetch origin [0-9a-f]+ failed/);
  assert.equal(head(), old);
  ok(await update(newest));
  assert.equal(head(), newest, "a branch head is served");
  ok(await update(old));
  assert.equal(head(), old, "so is a commit the clone already holds");
});

test("Pi's npm lock file records version and integrity of the package, equal to npm pack --json", async (t) => {
  const sb = sandbox(t);
  for (const version of ["1.0.0", "1.1.0"]) {
    ok(await sb.pi(["install", `npm:feed-tools@${version}`]));
    const packed = JSON.parse(ok(await sb.npm(["pack", `feed-tools@${version}`, "--json", "--prefix", sb.npmRoot, "--pack-destination", sb.base])).stdout);
    const { version: locked, integrity } = lockEntry(sb, "feed-tools");
    assert.match(integrity, /^sha512-/);
    assert.deepEqual({ locked, integrity }, { locked: version, integrity: packed[0].integrity });
  }
  assert.equal(ok(await sb.npm(["config", "get", "package-lock", "--prefix", sb.npmRoot])).stdout.trim(), "true");
});

test("with package-lock=false a new install writes no lock file and an update leaves the old entry in an existing one", async (t) => {
  const fresh = sandbox(t);
  fs.writeFileSync(fresh.npmrc, "package-lock=false\n");
  ok(await fresh.pi(["install", "npm:feed-tools@1.0.0"]));
  assert.equal(npmVersion(fresh, "feed-tools"), "1.0.0");
  assert.equal(fs.existsSync(path.join(fresh.npmRoot, "package-lock.json")), false);
  assert.equal(ok(await fresh.npm(["config", "get", "package-lock", "--prefix", fresh.npmRoot])).stdout.trim(), "false");

  const later = sandbox(t);
  ok(await later.pi(["install", "npm:feed-tools@1.0.0"]));
  fs.writeFileSync(later.npmrc, "package-lock=false\n");
  ok(await later.pi(["install", "npm:feed-tools@1.1.0"]));
  assert.equal(npmVersion(later, "feed-tools"), "1.1.0");
  assert.equal(lockEntry(later, "feed-tools").version, "1.0.0", "the stale entry no longer matches the installed version");
});

test("npm_config_ignore_scripts=true keeps the install hooks of a package and its dependency from running, npm and git", async (t) => {
  const hook = (name) => ({ scripts: { postinstall: "node hook.js" }, files: { "hook.js": `require("node:fs").writeFileSync(require("node:path").join(process.env.HOOK_DIR, ${JSON.stringify(name)}), "");\n` } });
  const dep = hook("dep");
  registry.publish("hooked-dep", "1.0.0", { manifest: { scripts: dep.scripts }, files: dep.files });
  const main = hook("npm");
  registry.publish("hooked", "1.0.0", { manifest: { scripts: main.scripts, dependencies: { "hooked-dep": "1.0.0" } }, files: main.files });
  const cases = [["with the variable", { npm_config_ignore_scripts: "true" }, []], ["without it", {}, ["dep", "git", "npm"]]];
  for (const [label, extra, expected] of cases) {
    const sb = sandbox(t);
    const ran = path.join(sb.base, "ran");
    fs.mkdirSync(ran);
    const feed = createGitFeed(sb, "team/hooked-git");
    feed.commit("1.0.0", { scripts: { postinstall: `node -e "require('node:fs').writeFileSync(require('node:path').join(process.env.HOOK_DIR,'git'),'')"` } });
    const env = { HOOK_DIR: ran, ...extra };
    ok(await sb.pi(["install", "npm:hooked@1.0.0"], env));
    ok(await sb.pi(["install", feed.url], env));
    assert.ok(fs.existsSync(npmDir(sb, "hooked-dep")), "the dependency is installed");
    assert.deepEqual(fs.readdirSync(ran).sort(), expected, label);
  }
});
