// A quoted piece inside the name of an unresolved write word does not hide a ruling name: the name is read with every quote character dropped.
// Lines are data strings, never run.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childHandoffDirs } from "../owned.ts";
import { SELF_RULING_REASON, selfRulingRefusal } from "../ruling.ts";
import { posixOnly } from "./_platform.ts";

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-r44-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const hand = path.join(root, ".workflow", "handoffs");
const H = path.join(hand, "up");
fs.mkdirSync(H, { recursive: true });
fs.writeFileSync(path.join(H, "child"), "me\n");
const childDirs = childHandoffDirs(hand, "me");
const refusal = (command: string): string | undefined => selfRulingRefusal("bash", { command }, root, childDirs);

const REFUSED = [
  'H=~/x/handoffs/up; echo x > "$H/rul"ing.md',
  'H=~/x/handoffs/up; cp plan.md "$H/rul"ing.md',
  'H=~/x/handoffs/up; cp plan.md "$H/ruling.m"d',
  'H=~/x/handoffs/up; cp plan.md "$H"/ruling".md"',
  'H=~/x/handoffs/up; cp plan.md "$H/rul""ing.md"',
  'H=~/x/handoffs/up; cp plan.md "$H/rul"*',
  'H=~/x/handoffs/up; cp plan.md "$H"/rul\\ing.md',
  'H=~/x/handoffs/up; echo x > "$H"/rul\\ing.md',
];

test("a quote inside the name of an unresolved target does not hide a ruling name", { skip: posixOnly }, () => {
  for (const line of REFUSED) {
    const got = refusal(line);
    assert.ok(got?.startsWith(`${SELF_RULING_REASON}: `) && got.includes("cannot be resolved"), `${line} => ${got}`);
  }
});

test("a copy to a quoted variable target of a name that cannot be a ruling stays allowed", { skip: posixOnly }, () => {
  assert.equal(refusal('H=~/x/handoffs/up; cp plan.md "$H/plan.md"'), undefined);
});

// a backslash can be a folder separator (Git Bash on win32 keeps it inside double quotes): the folded name is checked too
const SEP = ['H=~/x/handoffs/up; cp plan.md "$H/sub\\ruling.md"', 'H=~/x/handoffs/up; cp plan.md "$H/up\\ruling.md"', 'H=~/x/handoffs/up; cp plan.md "$H/\\ruling.md"'];
const ALLOWED = ['H=~/x/handoffs/up; cp plan.md "$H/plan.md"', 'H=~/x/handoffs/up; cp plan.md pl\\an.md'];

for (const platform of ["win32", "linux"]) {
  test(`a backslash as folder separator before a ruling name stays refused (${platform})`, () => {
    for (const line of SEP) {
      const got = selfRulingRefusal("bash", { command: line }, root, childDirs, platform);
      assert.ok(got?.startsWith(`${SELF_RULING_REASON}: `), `${line} => ${got}`);
    }
    for (const line of ALLOWED) assert.equal(selfRulingRefusal("bash", { command: line }, root, childDirs, platform), undefined, line);
  });
}

// a backslash-newline is a line continuation the shell removes: it must not split a ruling name
const NL = [
  'P=~/q; cp plan.md "$P/handoffs/up/rul\\\ning.md"',
  'P=~/q; cp plan.md $P/handoffs/up/rul\\\ning.md',
  'P=~/q; echo x > "$P/handoffs/up/rul\\\ning.md"',
  'P=~/q; echo x > $P/handoffs/up/rul\\\ning.md',
  'P=~/q; echo x | tee "$P/handoffs/up/rul\\\ning.md"',
  'P=~/q; echo x | tee $P/handoffs/up/rul\\\ning.md',
  'P=~/q; mv plan.md "$P/handoffs/up/rul\\\ning.md"',
  'P=~/q; mv plan.md $P/handoffs/up/rul\\\ning.md',
  'P=~/q; cp plan.md "$P/handoffs/up/brief-\\\nx.md"',
  'P=~/q; cp plan.md $P/handoffs/up/brief-\\\nx.md',
];
for (const platform of ["win32", "linux"]) {
  test(`a backslash-newline inside a ruling or brief name stays refused (${platform})`, () => {
    for (const line of NL) {
      const got = selfRulingRefusal("bash", { command: line }, root, childDirs, platform);
      assert.ok(got?.startsWith(`${SELF_RULING_REASON}: `), `${JSON.stringify(line)} => ${got}`);
    }
  });
}
