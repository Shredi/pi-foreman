// D269: signature and removed facts cover only declarations that existed at the merge base with the base branch (here `develop`).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { diffWithFacts, git, setFactMergeBase } from "../diffscan.ts";
import { mergeBaseOf } from "../highstakes.ts";
import { gitIn } from "./_submodules.ts";

function repo(t: { after(fn: () => void): void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-mb-")));
  t.after(() => {
    setFactMergeBase(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  gitIn(dir, "init", "-q", "-b", "develop");
  fs.writeFileSync(path.join(dir, "base.py"), "def keep(x):\n    return x\n\ndef gone(x):\n    return x\n");
  fs.writeFileSync(path.join(dir, "old_name.py"), "def moved(x):\n    return x\n" + "# padding line to keep the rename similar\n".repeat(12));
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-q", "-m", "init");
  gitIn(dir, "checkout", "-q", "-b", "feature");
  fs.writeFileSync(path.join(dir, "helper.py"), "def helper(a):\n    return a\n\ndef helper2(a):\n    return a\n");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-q", "-m", "add helper");
  setFactMergeBase((cwd) => mergeBaseOf((a) => git(cwd, a), "develop"));
  return dir;
}

test("a helper first added on the branch gives no signature or removed fact; one that existed at the merge base does", async (t) => {
  const dir = repo(t);
  fs.writeFileSync(path.join(dir, "helper.py"), "def helper(a, b):\n    return a\n\ndef helper_renamed(a):\n    return a\n");
  fs.writeFileSync(path.join(dir, "base.py"), "def keep(x, y):\n    return x\n\ndef other(x):\n    return x\n");
  const r = await diffWithFacts(dir, null);
  const text = r.facts.map((f) => f.text).join("\n");
  assert.ok(!text.includes("helper"), text);
  assert.ok(r.facts.some((f) => f.kind === "signature" && f.text.includes("def keep")), text);
  assert.ok(r.facts.some((f) => f.kind === "removed" && f.text.includes("def gone")), text);
});

test("a file renamed on the branch reads its declarations at the old path", async (t) => {
  const dir = repo(t);
  gitIn(dir, "mv", "old_name.py", "new_name.py");
  fs.writeFileSync(path.join(dir, "new_name.py"), "def moved(x, y):\n    return x\n" + "# padding line to keep the rename similar\n".repeat(12));
  const r = await diffWithFacts(dir, null);
  assert.ok(r.facts.some((f) => f.kind === "signature" && f.text.includes("new_name.py") && f.text.includes("moved")), JSON.stringify(r.facts));
});

test("no merge base: the facts are unfiltered as before", async (t) => {
  const dir = repo(t);
  setFactMergeBase(async () => null);
  fs.writeFileSync(path.join(dir, "helper.py"), "def helper(a, b):\n    return a\n\ndef helper2(a):\n    return a\n");
  const r = await diffWithFacts(dir, null);
  assert.ok(r.facts.some((f) => f.kind === "signature" && f.text.includes("def helper")), JSON.stringify(r.facts));
});
