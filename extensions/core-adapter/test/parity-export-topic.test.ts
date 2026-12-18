// The export's private set: the topic of a branch `<prefix>/<topic>` seen in a git child (also inside the harness's own spellings `LEDGER-<topic>.md`),
// and host, organisation and login from `gh` and `git config --get remote.<x>.url` children.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyRecord, type ParityRecord } from "../paritykit.ts";
import { rewriteRecord } from "../parityexport.ts";

const ctx = { key: Buffer.alloc(32, 7), hostname: "box" };

function rec(top: string): ParityRecord {
  const r = emptyRecord();
  r.os = "darwin";
  r.roots = { home: "/Users/alicia", agentDir: "/Users/alicia/.pi/agent", cwd: top, repoTop: top, tmp: "/tmp" };
  r.cwd = top;
  return r;
}
const child = (r: ParityRecord, argv: string[], stdout: string): void => {
  r.children = [{ argv, cwd: r.cwd, stdin: "", stdout, stderr: "", exit: 0 }] as unknown as ParityRecord["children"];
};
const exported = (r: ParityRecord): string => {
  const rw = rewriteRecord(r, ctx);
  assert.equal(rw.ok, true, rw.ok ? "" : (rw as { reason: string }).reason);
  return rw.ok ? JSON.stringify(rw.record) : "";
};

for (const top of ["/Users/alicia/git/hushproj", "/Users/alicia/git/hushproj.worktrees/acme-merger"]) {
  test(`branch topic in LEDGER-<topic>.md is replaced (${top.includes("worktrees") ? "worktree" : "main checkout"})`, () => {
    const r = rec(top);
    r.argv = ["--file", `${top}/.workflow/LEDGER-acme-merger.md`, "plan-acme-merger.md", "result-acme-merger"];
    r.reads = [{ path: `${top}/.workflow/LEDGER-acme-merger.md`, blob: "# Ledger: acme-merger\n" }];
    child(r, ["git", "rev-parse", "--abbrev-ref", "HEAD"], "round/acme-merger\n");
    const text = exported(r);
    assert.ok(!text.includes("acme-merger"), text);
    assert.ok(/LEDGER-/.test(text) && /plan-/.test(text), text);
  });
}

test("branch topic in LEDGER-<topic>.done.md and LEDGER-<topic>.log paths is masked", () => {
  const top = "/Users/alicia/git/hushproj";
  const r = rec(top);
  r.argv = [`${top}/.workflow/LEDGER-acme-merger.done.md`, `${top}/.workflow/LEDGER-acme-merger.log`];
  r.reads = [
    { path: `${top}/.workflow/LEDGER-acme-merger.done.md`, blob: "- [x] 1. done\n" },
    { path: `${top}/.workflow/LEDGER-acme-merger.log`, blob: "2026-12-18 [1] ok\n" },
  ];
  child(r, ["git", "rev-parse", "--abbrev-ref", "HEAD"], "round/acme-merger\n");
  const text = exported(r);
  assert.ok(!text.includes("acme-merger"), text);
  assert.match(text, /LEDGER-branch-[0-9a-f]+\.done\.md/);
  assert.match(text, /LEDGER-branch-[0-9a-f]+\.log/);
});

test("the topic gets the same pseudonym in every spelling; each segment beyond the generic list is private", () => {
  const r = rec("/Users/alicia/git/hushproj");
  r.argv = ["LEDGER-zebra.md", "plan-zebra.md", "zebra"];
  child(r, ["git", "branch", "--show-current"], "feature/zebra/stripes\n");
  const a = JSON.parse(exported(r)) as ParityRecord;
  const pseudo = a.argv[2]!;
  assert.equal(a.argv[0], `LEDGER-${pseudo}.md`);
  assert.equal(a.argv[1], `plan-${pseudo}.md`);
  assert.ok(!JSON.stringify(a).includes("stripes"));
});

test("generic prefixes and a name without a slash keep their old handling", () => {
  const r = rec("/Users/alicia/git/hushproj");
  r.argv = ["round", "feature"];
  child(r, ["git", "branch", "--show-current"], "round/acme-merger\n");
  assert.deepEqual((JSON.parse(exported(r)) as ParityRecord).argv, ["round", "feature"]);
});

const forge: [string, string[], string][] = [
  ["gh pr view text", ["gh", "pr", "view", "7"], "title:\tx\nauthor:\tbob-the-builder\nurl:\thttps://git.hushcorp.example/hushorg/hushrepo/pull/7\n"],
  ["gh pr view json", ["gh", "pr", "view", "7", "--json", "author,url"], '{"author":{"login":"bob-the-builder"},"url":"https://git.hushcorp.example/hushorg/hushrepo/pull/7"}'],
  ["git config remote url", ["git", "config", "--get", "remote.origin.url"], "git@git.hushcorp.example:hushorg/hushrepo.git\n"],
  ["git remote get-url", ["git", "remote", "get-url", "origin"], "https://git.hushcorp.example/hushorg/hushrepo.git\n"],
];
for (const [label, argv, out] of forge) {
  test(`forge names from ${label} reach the private set`, () => {
    const r = rec("/Users/alicia/git/proj");
    child(r, argv, out);
    r.stdout = "host git.hushcorp.example org hushorg repo hushrepo login bob-the-builder\n";
    if (argv[0] !== "gh") r.stdout = "host git.hushcorp.example org hushorg repo hushrepo\n";
    const rw = rewriteRecord(r, ctx);
    const text = rw.ok ? JSON.stringify(rw.record) : "";
    assert.ok(!/hushcorp|hushorg|hushrepo/.test(text), text);
    if (argv[0] === "gh") assert.ok(!text.includes("bob-the-builder"), text);
  });
}
