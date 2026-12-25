// The source question of a fork pin (forksource.ts): addresses, calls, checks, encoding, reasons, texts and the stored form. No network.
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { askSource, commitsText, githubGet, githubRepo, readSource, releasesText, sourceBudget, type Budget, type Get, type GitHubAnswer } from "../forksource.ts";
import { checkPortFile } from "./_parity.ts";
import { github, PIN, type Fake } from "./_forkrig.ts";

const ADDRESS = "github:me/fork";
const ask = (fake: Fake = {}, address = ADDRESS, commit = PIN, budget: Budget = sourceBudget(() => 0)) => {
  const hub = github(fake);
  return askSource(address, commit, hub.get, budget).then((result) => ({ result, paths: hub.paths }));
};
const facts = async (fake: Fake) => {
  const { result } = await ask(fake);
  return result.error ? `source not checked (${result.error})` : `${commitsText(result)} | ${releasesText(result)}`;
};

test("GitHub pin and clone addresses; everything else is not a GitHub address and asks nothing", async () => {
  for (const a of ["github:o/r", "git+https://github.com/o/r.git", "git+https://github.com/o/r", "git+ssh://git@github.com/o/r.git", "https://github.com/o/r", "https://github.com/o/r.git", "ssh://git@github.com/o/r.git", "git@github.com:o/r.git", "git@github.com:o/r"]) assert.equal(githubRepo(a), "o/r", a);
  for (const a of ["github:<owner>/r", "git+ssh://git@example.test/fork", "https://example.test/o/r", "github:o/..", "github:o/.", "github:-o/r", "github:o/r/x", "https://github.com.evil.test/o/r", "https://me@github.com/o/r"]) {
    const { result, paths } = await ask({}, a);
    assert.deepEqual([githubRepo(a), result.error, result.fork, paths.length], [null, "not a GitHub address", null, 0], a);
  }
  for (const commit of ["", "v1.0.0", "abc123", "A".repeat(40), "a".repeat(41)]) {
    const { result, paths } = await ask({}, ADDRESS, commit);
    assert.deepEqual([result.error, result.commit, result.fork, paths.length], ["the pin names no commit", null, "me/fork", 0], commit);
  }
});

test("the calls, their exact paths, and the two facts with new commits and releases", async () => {
  const { result, paths } = await ask({ ahead: { main: 18, "v2.0.0": 4, "v1.0.0": 0 }, releases: [{ tag_name: "v3.0.0-rc.1", prerelease: true }, { tag_name: "draft", draft: true }, { tag_name: "v2.0.0", published_at: "2026-10-04T10:00:00Z" }, { tag_name: "v1.0.0" }, { tag_name: "v0.9.0" }] });
  assert.deepEqual(paths, [
    "/repos/me/fork",
    `/repos/me/fork/compare/${PIN}...them:source:main?per_page=1&page=2`,
    "/repos/them/source/releases?per_page=30",
    `/repos/me/fork/compare/${PIN}...them:source:v2.0.0?per_page=1&page=2`,
    `/repos/me/fork/compare/${PIN}...them:source:v1.0.0?per_page=1&page=2`,
  ]);
  assert.deepEqual([result.repo, result.branch, result.newCommits, result.releasesListed, result.stableListed], ["them/source", "main", 18, 5, 3]);
  assert.equal(result.url, `https://github.com/me/fork/compare/${PIN}...them:source:main`);
  assert.deepEqual(result.releases, [{ version: "v2.0.0", published: "2026-10-04", url: "https://github.com/them/source/releases/tag/v2.0.0" }]);
  assert.equal(`${commitsText(result)} | ${releasesText(result)}`, "18 new commits on main | 1 new release: v2.0.0 (2026-10-04)");
  assert.deepEqual(readSource(JSON.parse(JSON.stringify(result))), result);
});

test("nothing new, no releases, only prereleases, with and without new commits; releases failing after the commits", async () => {
  assert.equal(await facts({ ahead: { main: 0, "v1.0.0": 0 }, releases: [{ tag_name: "v1.0.0" }] }), "no new commits on main | no new GitHub release");
  assert.equal(await facts({ ahead: { main: 1 } }), "1 new commit on main | the source has no GitHub releases");
  assert.equal(await facts({ ahead: { main: 0 } }), "no new commits on main | the source has no GitHub releases");
  assert.equal(await facts({ ahead: { main: 2 }, releases: [{ tag_name: "v2", prerelease: true }] }), "2 new commits on main | no stable GitHub release among the newest 30");
  assert.equal(await facts({ ahead: { main: 0 }, releases: [{ tag_name: "v2", prerelease: true }] }), "no new commits on main | no stable GitHub release among the newest 30");
  assert.equal(await facts({ ahead: { main: 2 }, releases: [{ tag_name: "v2", published_at: "soon" }], fail: { "compare:v2": { status: 500 } } }), "2 new commits on main | releases not checked (HTTP 500)");
  assert.equal(await facts({ ahead: { main: 2, v2: 1, v1: 0 }, releases: [{ tag_name: "v2", published_at: "soon" }, { tag_name: "v1" }] }), "2 new commits on main | 1 new release: v2 (?)");
  const { result } = await ask({ ahead: { main: 2, v2: 1 }, releases: [{ tag_name: "v2" }, { tag_name: "v1" }], fail: { "compare:v1": { status: 404 } } });
  assert.deepEqual([result.releases, result.releasesError, result.newCommits], [[], "HTTP 404", 2]);
});

test("at least 5 only when more may exist", async () => {
  const tags = (n: number) => Array.from({ length: n }, (_, i) => ({ tag_name: `v${n - i}` }));
  const all = (n: number) => Object.fromEntries([["main", 1], ...tags(n).map((t) => [t.tag_name, 1])]) as Record<string, number>;
  const says = async (releases: Record<string, unknown>[], ahead: Record<string, number>) => releasesText((await ask({ ahead, releases })).result).split(":")[0];
  assert.equal(await says(tags(6), all(6)), "at least 5 new releases");
  const full = [...tags(5), ...Array.from({ length: 25 }, () => ({ tag_name: "rc", prerelease: true }))];
  assert.equal(await says(full, all(5)), "at least 5 new releases");
  assert.equal(await says(tags(5), all(5)), "5 new releases");
});

test("every failed lookup reads not checked, never no new", async () => {
  const cases: [Partial<GitHubAnswer> | "throw", string][] = [
    [{ status: 403, remaining: "0" }, "rate limited"], [{ status: 403, remaining: "3" }, "HTTP 403"], [{ status: 403 }, "HTTP 403"], [{ status: 429 }, "rate limited"],
    [{ status: 404 }, "HTTP 404"], [{ status: 500 }, "HTTP 500"], [{ body: "{bad" }, "unexpected answer"], [{ body: null }, "unexpected answer"], [{ body: "[]" }, "unexpected answer"],
    [{ body: '{"fork":"yes","ahead_by":true}' }, "unexpected answer"], [{ body: "NaN" }, "unexpected answer"], ["throw", "no answer"],
  ];
  for (const [answer, reason] of cases) {
    for (const call of ["repo", "compare:main", "releases"]) {
      const text = await facts({ ahead: { main: 0 }, releases: [], fail: { [call]: answer } });
      // the releases call takes a list, so "[]" is a good answer there
      if (call === "releases" && typeof answer !== "string" && answer.body === "[]") continue;
      if (call === "releases") assert.equal(text, `no new commits on main | releases not checked (${reason})`, `${call} ${reason}`);
      else assert.equal(text, `source not checked (${reason})`, `${call} ${reason}`);
    }
  }
  for (const ahead of [-1, 1.5, "18", true, null]) assert.equal(await facts({ fail: { "compare:main": { body: JSON.stringify({ ahead_by: ahead }) } } }), "source not checked (unexpected answer)", String(ahead));
  assert.equal(await facts({ fail: { repo: { body: '{"fork":false}' } } }), "source not checked (not a fork on GitHub)");
  const failed = await ask({ fail: { "compare:main": { status: 500 } } });
  assert.deepEqual([failed.result.repo, failed.result.newCommits, failed.paths.length], ["them/source", null, 2]);
  assert.deepEqual(readSource(failed.result), failed.result);
});

test("tags and branches with # / + @ = , are sent whole-encoded, shown plain, and a renamed fork keeps the three-part form", async () => {
  const name = "a#b/c+d@e=f,g-h";
  const { result, paths } = await ask({ parent: "them/renamed", branch: name, ahead: { [name]: 3, [`${name}.1`]: 1 }, releases: [{ tag_name: `${name}.1` }] });
  const enc = "a%23b%2Fc%2Bd%40e%3Df%2Cg-h";
  assert.equal(paths[1], `/repos/me/fork/compare/${PIN}...them:renamed:${enc}?per_page=1&page=2`);
  assert.equal(paths[3], `/repos/me/fork/compare/${PIN}...them:renamed:${enc}.1?per_page=1&page=2`);
  assert.equal(commitsText(result), `3 new commits on ${name}`);
  assert.equal(result.releases[0]!.url, `https://github.com/them/renamed/releases/tag/${enc}.1`);
});

test("hostile names from the answer are refused before they are used or printed", async () => {
  for (const parent of ["../x", "a/b/c", "a/..", "a/.", "a\u0007/b", "-a/b", 3]) {
    const { result, paths } = await ask({ parent: parent as string });
    assert.deepEqual([result.error, result.repo, paths.length], ["unexpected answer", null, 1], String(parent));
  }
  for (const bad of [".", "a/./b", "a//b", "a..b", "a/..", "x/", "a b", "a\nb", "-x", "a?b", "a".repeat(201), 3]) {
    const branch = await ask({ branch: bad as string });
    assert.deepEqual([branch.result.error, branch.result.branch, branch.paths.length], ["unexpected answer", null, 1], String(bad));
    const tag = await ask({ ahead: { main: 1 }, releases: [{ tag_name: "v1" }, { tag_name: bad }] });
    assert.deepEqual([tag.result.releasesError, tag.result.releases, tag.paths.length], ["unexpected answer", [], 3], String(bad));
  }
  for (const releases of [[null], [{ tag_name: "v1", draft: "no" }]]) {
    const { result } = await ask({ ahead: { main: 1 }, raw: releases });
    assert.equal(result.releasesError, "unexpected answer");
  }
});

test("all source calls share 20 s: each gets what is left, at most 10 s, and with none left no call is made", async () => {
  let now = 0;
  const budget = sourceBudget(() => now);
  const limits: number[] = [];
  const hub = github({ ahead: { main: 1 } });
  const slow: Get = async (p, ms) => (limits.push(ms), (now += 8000), hub.get(p, ms));
  const first = await askSource(ADDRESS, PIN, slow, budget);
  assert.deepEqual(limits, [10_000, 10_000, 4000]);
  assert.equal(first.releasesError, null);
  const second = await askSource(ADDRESS, PIN, slow, budget);
  assert.deepEqual([second.error, limits.length], ["no answer", 3]);
});

test("githubGet: the address, the header, the limit header, no body without a 200 and bad UTF-8", async () => {
  const seen: [string, Headers][] = [];
  const answer = (response: Response) => githubGet(async (url, init) => (assert.ok(typeof url === "string" && init?.signal), seen.push([url, new Headers(init.headers)]), response))("/repos/o/r", 1000);
  assert.deepEqual(await answer(new Response("{}")), { status: 200, remaining: null, body: "{}" });
  assert.deepEqual(await answer(new Response("x", { status: 403, headers: { "x-ratelimit-remaining": "0" } })), { status: 403, remaining: "0", body: null });
  assert.equal((await answer(new Response(new Uint8Array([0xff])))).body, null);
  assert.equal(seen[0]![0], "https://api.github.com/repos/o/r");
  assert.equal(seen[0]![1].get("accept"), "application/vnd.github+json");
});

test("a sandbox refusal is thrown on, and a stored result with a changed field is dropped", async () => {
  const refusal = new Error("file access outside the sandbox: x");
  await assert.rejects(askSource(ADDRESS, PIN, async () => { throw refusal; }, sourceBudget(() => 0)), refusal);
  const { result } = await ask({ ahead: { main: 1, v1: 1 }, releases: [{ tag_name: "v1" }] });
  for (const change of [{ fork: "../x" }, { commit: "zz" }, { repo: "a" }, { branch: "a..b" }, { newCommits: -1 }, { newCommits: null }, { url: "https://evil.test/" }, { error: "free text" }, { releasesError: "free text" }, { releases: [{ version: "v1", published: null, url: "https://evil.test/" }] }, { releasesListed: 31 }]) {
    assert.equal(readSource({ ...result, ...change }), null, JSON.stringify(change));
  }
  assert.equal(readSource(null), null);
});

test("forksource.ts has no file, process or fetch access of its own", () => {
  for (const file of ["forksource.ts", "pkgfeed.ts"]) assert.deepEqual(checkPortFile(path.join(import.meta.dirname, "..", file)), [], file);
});
