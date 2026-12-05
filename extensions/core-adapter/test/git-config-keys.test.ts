// `git config` single-key read: default-git-read only for a key on the exact list (and `branch.<name>.merge`); every other key goes to the judge.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { gateOracleMode, makeLayout, type Role } from "./_gate-gen.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { shPath } from "./_shpath.ts";

const base = fs.realpathSync(mkTestTmp("gck-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const l = makeLayout(base);
const SW = shPath(l.worktree);
const child = gateOracleMode(l, "judge");
const ROLES: Role[] = ["builder", "reviewer"];

function check(cmds: string[], want: "silent" | "judge"): void {
  for (const role of ROLES) for (const c of cmds) assert.equal(child(`cd ${SW} && ${c}`, role), want, `${role}: ${c}`);
}

const LIST = [
  "user.name", "user.email",
  "core.bare", "core.autocrlf", "core.eol", "core.filemode", "core.ignorecase", "core.symlinks", "core.repositoryformatversion", "core.logallrefupdates", "core.precomposeunicode",
  "init.defaultbranch", "pull.rebase", "pull.ff", "push.default", "push.autosetupremote", "merge.ff", "merge.conflictstyle", "rebase.autostash", "rebase.autosquash", "rebase.updaterefs",
];

test("part 1: keys that can hold a secret or name a program are not silent", () => {
  check([
    "git config --get user.password", "git config core.askPass", "git config --get core.sshCommand", "git config --get core.pager", "git config --get core.editor",
    "git config --get core.fsmonitor", "git config --get core.hooksPath", "git config --get diff.external", "git config --get diff.x.textconv", "git config --get credential.helper",
    "git config --get user.signingKey", "git config --get branch.main.description", "git config --get color.ui", "git config --get branch.main.remote", "git config --local --get branch.main.remote",
  ], "judge");
});

test("part 2: every key on the list is silent in the accepted forms", () => {
  for (const k of LIST) check([`git config --get ${k}`, `git config get ${k}`, `git config ${k}`, `git config --local --get ${k}`, `git config --bool ${k}`], "silent");
});

test("part 2: branch.<name>.merge is silent, a slash in the name and branch.<name>.remote are not", () => {
  check(["git config --get branch.main.merge", "git config branch.feature-x.merge", "git config --get branch.v1.2.merge"], "silent");
  check(["git config --get branch.feature/x.merge", "git config --get branch.main.remote"], "judge");
});

test("part 2: forms outside today's accepted ones stay with the judge", () => {
  check(["git config --type=bool user.name", "git config --default x user.name", "git config -z user.name", "git config --get user.name x"], "judge");
});

test("part 3: section and name compare case-insensitively", () => {
  check(["git config core.SSHCommand", "git config CORE.askpass", "git config User.Password"], "judge");
  check(["git config USER.NAME", "git config Core.Bare", "git config Branch.Main.Merge"], "silent");
});

test("edge: empty parts and a two-part branch key are not silent", () => {
  check(["git config --get branch..merge", "git config --get branch.remote", "git config --get .name", "git config --get user."], "judge");
});
