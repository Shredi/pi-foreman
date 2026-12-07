// Ledger session-own-changes 2, 4, 6: the finish diff check counts only paths that differ from the session baseline. Real temp repos, no index rig.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { takeBaseline, type DirtyBase } from "../dirtybase.ts";
import { checkTrivial } from "../trivial.ts";
import { gitIn } from "./_submodules.ts";


function repo(t: { after(fn: () => void): void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-trivbase-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  gitIn(dir, "init", "-q", "-b", "main");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "calc.py"), "def add(a, b):\n    return a + b\n");
  fs.writeFileSync(path.join(dir, "src", "test_calc.py"), "from calc import add\n");
  gitIn(dir, "add", ".");
  gitIn(dir, "commit", "-q", "-m", "init");
  return dir;
}
const put = (dir: string, rel: string, text = "x\n"): void => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
async function based(dir: string): Promise<DirtyBase> {
  const b = await takeBaseline(dir);
  assert.ok(b);
  return { [b.key]: { repo: b.repo, head: b.head, paths: b.paths } };
}
const check = (dir: string, base?: DirtyBase | null) => checkTrivial([], dir, "", base);

test("30 preexisting dirty files, untouched: trivial; without the baseline they count", async (t) => {
  const dir = repo(t);
  for (let i = 0; i < 30; i++) put(dir, `junk/f${i}.sql`);
  const base = await based(dir);
  assert.equal(await check(dir, base), null);
  const old = await check(dir, undefined);
  assert.equal(old?.reason, "schema");
  assert.doesNotMatch(String(old?.detail), /no session baseline/);
});

test("a legacy session (null) or a checkout without an entry: the old verdict plus the note", async (t) => {
  const dir = repo(t);
  for (let i = 0; i < 30; i++) put(dir, `junk/f${i}.sql`);
  for (const base of [null, {}] as (DirtyBase | null)[]) {
    const v = await check(dir, base);
    assert.equal(v?.reason, "schema");
    assert.match(String(v?.detail), new RegExp(`schema file changed: junk/f\\d+\\.sql \\(no session baseline for ${path.basename(dir)}: changes made before the session were counted\\)`));
  }
  const b = await takeBaseline(dir);
  const noMap: DirtyBase = { [b!.key]: { repo: b!.repo, head: b!.head, paths: null } };
  assert.match(String((await check(dir, noMap))?.detail), /no session baseline for/);
});

test("an untouched preexisting schema change is no verdict; edited further it is counted", async (t) => {
  const dir = repo(t);
  put(dir, "src/schema.sql", "a int\n");
  const base = await based(dir);
  assert.equal(await check(dir, base), null);
  assert.equal((await check(dir, undefined))?.reason, "schema");
  put(dir, "src/schema.sql", "a bigint\n");
  assert.equal((await check(dir, base))?.reason, "schema");
});

test("250 preexisting untracked files do not push two new untracked files out of the window", async (t) => {
  const dir = repo(t);
  for (let i = 0; i < 250; i++) put(dir, `pre/f${String(i).padStart(3, "0")}.txt`);
  const base = await based(dir);
  put(dir, "zz/new1.txt");
  put(dir, "zz/new2.sql");
  const v = await check(dir, base);
  assert.equal(v?.reason, "schema");
  assert.match(String(v?.detail), /^schema file changed: zz\/new2\.sql/);
});

test("preexisting untracked schema files: untouched none, one edited further is counted, a new one is counted", async (t) => {
  const dir = repo(t);
  put(dir, "src/n1.sql");
  put(dir, "src/n2.sql");
  const base = await based(dir);
  assert.equal(await check(dir, base), null);
  put(dir, "src/n1.sql", "changed\n");
  assert.equal((await check(dir, base))?.reason, "schema");
  put(dir, "src/n1.sql");
  assert.equal(await check(dir, base), null, "back to the recorded content");
  put(dir, "src/n3.sql");
  assert.equal((await check(dir, base))?.reason, "schema", "a new file");
});

test("re-edit inside a preexisting dirty untracked nested repo is counted; chmod +x on a preexisting dirty file is counted (POSIX)", async (t) => {
  const dir = repo(t);
  const inner = path.join(dir, "schema");
  fs.mkdirSync(inner);
  gitIn(inner, "init", "-q", "-b", "main");
  put(inner, "f");
  gitIn(inner, "add", "f");
  gitIn(inner, "commit", "-q", "-m", "i");
  put(inner, "g");
  put(dir, "src/n1.sql");
  const base = await based(dir);
  put(inner, "g", "edited again\n"); // the nested repo's status text is unchanged
  assert.equal((await checkTrivial([], dir, "", base))?.reason, "schema", "a directory entry is always counted (fail closed)");
  if (process.platform !== "win32") {
    const d2 = repo(t);
    put(d2, "src/n1.sql");
    const b2 = await based(d2);
    assert.equal(await checkTrivial([], d2, "", b2), null);
    fs.chmodSync(path.join(d2, "src/n1.sql"), 0o755);
    assert.equal((await checkTrivial([], d2, "", b2))?.reason, "schema");
  }
});
