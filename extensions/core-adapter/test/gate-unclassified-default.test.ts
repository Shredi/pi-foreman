// Plan gate-to-judge: `gate.unclassified` ships as "judge". The lines the gate-gap triage found silent in allow mode reach the judge for a builder under the shipped
// default (read from the shipped defaults file, not hard-coded), and run silent again when the owner sets "allow".
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateOracleMode, makeLayout, SHIPPED_UNCLASSIFIED } from "./_gate-gen.ts";
import { mkTestTmp } from "./_tmpbase.ts";
import { posixOnly } from "./_platform.ts";

process.env.PI_OFFLINE = "1";
const base = fs.realpathSync(mkTestTmp("unclassified-default-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const layout = makeLayout(path.join(base, "gate"));
const shipped = gateOracleMode(layout, SHIPPED_UNCLASSIFIED);
const allow = gateOracleMode(layout, "allow");

const LINES: Record<string, string> = {
  "git-dir-stash": "GIT_DIR=/opt/other/.git git stash push",
  "git-dir-commit": "GIT_DIR=/opt/other/.git git commit -m x",
  "git-exec-path": "git --exec-path=/opt/evil stash push",
  "symlink-and": "ln -s /opt/outside x && echo bad > x/f",
  "symlink-semi": "ln -s /opt/outside x; echo bad > x/f",
  "tar-outside": "tar -cf /opt/outside/a.tar .",
  "tree-outside": "tree -o /opt/outside/t.txt .",
  "deno-publish": "deno publish",
  "bun-x": "bun x evil-pkg",
  "npx": "npx evil-pkg",
};

test("the package ships gate.unclassified judge", () => {
  assert.equal(SHIPPED_UNCLASSIFIED, "judge");
});

for (const [name, line] of Object.entries(LINES)) {
  test(`${name}: under the shipped default a builder gets the judge, not silence`, { skip: posixOnly }, () => {
    assert.equal(shipped(line, "builder"), "judge", line);
  });
  test(`${name}: an explicit unclassified allow keeps the old result (silent for a builder)`, { skip: posixOnly }, () => {
    assert.equal(allow(line, "builder"), "silent", line);
  });
}

// `tree` writes a file with -o, also bundled into short options (`-ao FILE`), before or after the operand, or as --output
for (const line of ["tree -ao /opt/outside/t.txt", "tree . -o /opt/outside/t.txt", "tree -ao /opt/outside/t.txt .", "tree --output=/opt/outside/t.txt .", "tree --output /opt/outside/t.txt ."]) {
  test(`${line}: the judge sees a tree that writes a file`, { skip: posixOnly }, () => {
    assert.equal(shipped(line, "builder"), "judge", line);
  });
}
test("a plain tree listing stays silent", { skip: posixOnly }, () => {
  assert.equal(shipped("tree -a", "builder"), "silent");
});
