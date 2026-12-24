// The package update check end to end: the real script as its own process, the real Pi's package list and the real npm, against the local registry and
// git feed of fixtures/pkg-feed.mjs. The texts and rules have their own tests (extensions/core-adapter/test/pkgcli.test.ts, pkgcheck.test.ts).
import "./_hermetic-env.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createGitFeed, createPkgSandbox, PI_ROOT, run, startRegistry } from "./fixtures/pkg-feed.mjs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "foreman_pkg_updates.mjs");
let registry;
before(async () => (registry = await startRegistry()));
after(() => registry.close());

function sandbox(t, names) {
  const sb = createPkgSandbox({ registry: registry.url });
  t.after(() => sb.remove());
  fs.writeFileSync(path.join(sb.agentDir, "foreman.json"), JSON.stringify({ updates: { packages: names } }));
  const check = (args, env = {}) => run(process.execPath, ["--no-warnings", "--experimental-strip-types", SCRIPT, ...args], { cwd: sb.cwd, env: { ...sb.env, ...env } });
  const stateFile = path.join(sb.agentDir, "pi-foreman", "state", "updates-state.json");
  return { ...sb, check, stateFile, state: () => JSON.parse(fs.readFileSync(stateFile, "utf8")) };
}
const ok = (r) => {
  assert.equal(r.status, 0, r.out);
  return r;
};
const DAILY = ["--daily", "--pi-root", PI_ROOT];

test("the daily check finds a newer npm version once a day, in silence; the stored result needs no feed and no Pi folder", async (t) => {
  const sb = sandbox(t, ["feed-daily"]);
  registry.publish("feed-daily", "1.0.0");
  ok(await sb.pi(["install", "npm:feed-daily"]));
  registry.publish("feed-daily", "1.1.0");
  // a project package in the starting folder is not the user's
  fs.mkdirSync(path.join(sb.cwd, ".pi"));
  fs.writeFileSync(path.join(sb.cwd, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:feed-daily@1.0.0"] }));

  assert.equal(ok(await sb.check(DAILY, { PI_OFFLINE: "1" })).out, "");
  assert.ok(!fs.existsSync(sb.stateFile), "offline: no attempt");
  assert.equal(ok(await sb.check(DAILY)).out, "");
  const { packages, skipped, piRoot, attemptedAt } = sb.state();
  assert.deepEqual(skipped, []);
  assert.equal(piRoot, PI_ROOT);
  assert.deepEqual(packages.map(({ checkedAt, ...row }) => row), [{
    name: "feed-daily", source: "npm:feed-daily", installedPath: path.join(sb.npmRoot, "node_modules", "feed-daily"),
    installed: "1.0.0", latest: "1.1.0", tag: "", pin: "none", feed: "npm:feed-daily",
  }]);

  const served = registry.requests.length;
  assert.equal(ok(await sb.check(DAILY)).out, "");
  assert.equal(sb.state().attemptedAt, attemptedAt, "one attempt a day");
  assert.match(ok(await sb.check(["--packages"])).stdout, /^feed-daily 1\.1\.0 \(installed 1\.0\.0\)\nLast check: /);
  assert.equal(registry.requests.length, served);

  ok(await sb.pi(["install", "npm:feed-daily@1.1.0"]));
  assert.match(ok(await sb.check(["--packages"])).stdout, /^feed-daily: the last result no longer fits/, "the entry changed: no offer without a new check");
  assert.match(ok(await sb.check(["--packages", "--now"])).stdout, /^feed-daily: nothing newer\n/);
});

test("a missing user package is not installed; a git feed over any other protocol than https and ssh is not asked", async (t) => {
  const sb = sandbox(t, ["feed-missing", "feed-git"]);
  registry.publish("feed-missing", "1.0.0");
  const feed = createGitFeed(sb, "team/feed-git");
  feed.commit("1.0.0");
  ok(await sb.pi(["install", feed.url]));
  sb.setPackages([...sb.packages(), "npm:feed-missing"]);
  const report = JSON.parse(ok(await sb.check(["--packages", "--now", "--json", "--pi-root", PI_ROOT])).stdout);
  // the sandbox maps the feed's https address to file://, which GIT_ALLOW_PROTOCOL refuses
  assert.deepEqual(report.packages.map((p) => [p.name, p.reason]), [["feed-missing", "no-manifest"], ["feed-git", "failed"]]);
  assert.ok(!fs.existsSync(path.join(sb.npmRoot, "node_modules", "feed-missing")));
});
