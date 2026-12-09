// scripts/foreman_test_run.mjs: the start-up cost before the child runs. Every git call is counted through a PATH shim; a start takes the checkout once
// and shares it, so the count stays small however the keys grow.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "foreman_test_run.mjs");
const WIN = process.platform === "win32";

const dirs = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-test-startup-")));
  dirs.push(d);
  return d;
};
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
const gitIn = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });

/** The git calls (argument lines) a start makes before its child runs; the child prints a marker, and calls after the marker (the end-of-run keys) are not counted. */
function startCalls(extra = {}) {
  const root = tmp();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  assert.equal(gitIn(repo, "init", "-q").status, 0);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "ignored/\n");
  fs.mkdirSync(path.join(repo, "ignored"));
  fs.writeFileSync(path.join(repo, "ignored", "x"), "x\n");
  fs.writeFileSync(path.join(repo, "untracked.txt"), "u\n");
  assert.equal(gitIn(repo, "add", "a.txt", ".gitignore").status, 0);
  assert.equal(gitIn(repo, "commit", "-q", "-m", "init").status, 0);
  const realGit = spawnSync(WIN ? "where" : "which", ["git"], { encoding: "utf8" }).stdout.split(/\r?\n/)[0];
  const bin = path.join(root, "bin");
  const log = path.join(root, "git.log");
  const marker = path.join(root, "marker");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  // the child marks the log: calls before the mark are the start-up
  const child = `require("fs").appendFileSync(${JSON.stringify(log)}, "MARK\\n")`;
  const r = spawnSync(process.execPath, [SCRIPT, "--light", "--exec", "--", process.execPath, "-e", child], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FOREMAN_TEST_LOCK: "0", FOREMAN_TEST_REUSE: "0", FOREMAN_TEST_LOCK_DIR: root, PI_CODING_AGENT_DIR: root, ...extra },
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
  assert.ok(lines.includes("MARK"), "the child did not run");
  return lines.slice(0, lines.indexOf("MARK"));
}

test("a start spawns at most 5 git calls before the child (one checkout lookup shared by the keys)", { skip: WIN && "the git shim is a shell script" }, () => {
  const calls = startCalls();
  const count = (needle) => calls.filter((c) => c.includes(needle)).length;
  assert.ok(calls.length <= 5, `git calls before the child: ${calls.length}\n${calls.join("\n")}`);
  // the checkout lookup (top, common dir, prefix, HEAD) happens once, the tag and mode listing once
  assert.equal(count("--show-toplevel"), 1, calls.join("\n"));
  assert.equal(count("ls-files -v -s -z"), 1, calls.join("\n"));
  assert.equal(count("--others --ignored"), 1, calls.join("\n"));
});
