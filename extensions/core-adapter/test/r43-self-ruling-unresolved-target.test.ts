// D71+: a copy to a variable target whose basename cannot be a ruling is no refusal; an unresolved target that may be a ruling is refused with a reason that says
// it cannot be resolved (it keeps the SELF_RULING_REASON prefix the dialog and the repeat stop match); a resolved ruling write keeps SELF_RULING_REASON byte-identical.
// Lines are data strings, never run.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childHandoffDirs } from "../owned.ts";
import { SELF_RULING_REASON, selfRulingRefusal } from "../ruling.ts";
import { posixOnly } from "./_platform.ts";

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pf-r43-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const hand = path.join(root, ".workflow", "handoffs");
const H = path.join(hand, "up");
fs.mkdirSync(H, { recursive: true });
fs.writeFileSync(path.join(H, "child"), "me\n");
const childDirs = childHandoffDirs(hand, "me");
assert.deepEqual(childDirs, [H]);
const refusal = (command: string): string | undefined => selfRulingRefusal("bash", { command }, root, childDirs);
const unresolved = (v: string | undefined, word: string): void => {
  assert.ok(v?.startsWith(SELF_RULING_REASON), String(v));
  assert.match(String(v), /cannot be resolved/);
  assert.ok(v?.includes(word), `${v} names ${word}`);
};

test("a copy to a variable target with a name that cannot be a ruling is allowed", { skip: posixOnly }, () => {
  assert.equal(refusal(`H=~/x/handoffs/up; cp plan.md "$H/plan.md"`), undefined);
  assert.equal(refusal(`H=$HOME/x/handoffs/up; cp plan.md "$H/plan.md"`), undefined);
});

test("a copy of a ruling name, or a mode or target-directory form, to a variable target stays refused and says it cannot be resolved", { skip: posixOnly }, () => {
  unresolved(refusal(`H=~/x/handoffs/up; cp ruling.md "$H/abc"`), "$H/abc");
  unresolved(refusal(`H=~/x/handoffs/up; cp -t "$H/up" ruling.md`), "$H/up");
  unresolved(refusal(`H=~/x/handoffs/up; cp --target-directory="$H/up" ruling.md`), "$H/up");
  unresolved(refusal(`H=~/x/handoffs/up; mv -t "$H/up" ruling.md`), "$H/up");
});

test("an unresolved target whose own name may be a ruling, or is unresolved, is refused with the unresolved text", { skip: posixOnly }, () => {
  unresolved(refusal(`H=~/x/handoffs/up; cp plan.md "$H/ruling.md"`), "$H/ruling.md");
  unresolved(refusal(`cp plan.md "$X/ruling.md"`), "$X/ruling.md");
  unresolved(refusal(`H=~/x/handoffs/up; cp plan.md "$H/$N"`), "$H/$N");
});

test("a resolved ruling write keeps the plain reason", { skip: posixOnly }, () => {
  assert.equal(refusal(`H=${H}; cp plan.md "$H/ruling.md"`), SELF_RULING_REASON);
  assert.equal(refusal(`cp plan.md ${H}/ruling.md`), SELF_RULING_REASON);
});

test("a copy to a variable target with the name '...' is not refused (today's verdict)", { skip: posixOnly }, () => {
  assert.equal(refusal(`H=${H}; cp plan.md "$H/..."`), undefined);
});
