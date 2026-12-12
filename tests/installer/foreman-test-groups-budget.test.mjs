// scripts/foreman_test_groups.mjs: the selection budget of selectGroups and the map reader's symlink and JSON-error rules.
import "./_sandbox-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const G = await import(pathToFileURL(path.join(ROOT, "scripts", "foreman_test_groups.mjs")).href);

const dirs = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pf-tg-budget-")));
  dirs.push(d);
  return d;
};
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function bigMap(n, patterns) {
  const groups = [];
  for (let i = 0; i < n; i++) groups.push({ name: `g${i}`, command: `npm test -w p${i}`, inputs: [`packages/p${i}/src/**/*.ts`, `packages/p${i}/test/**`, `packages/p${i}/*.json`, `packages/p${i}/lib/**/*.js`, `shared/s${i}/**`, `tools/t${i}/*.mjs`, `docs/p${i}/**/*.md`, `packages/p${i}/assets`].slice(0, patterns) });
  const m = G.parseMap(JSON.stringify({ version: 1, groups, selectAll: ["package.json", "package-lock.json", ".github/**"] }));
  assert.ok(m.map, m.error);
  return m.map;
}

test("selectGroups: 150 groups x 8 patterns x 5000 paths ends within the budget and is either exact or a budget error", () => {
  const map = bigMap(150, 8);
  const paths = [];
  for (let i = 0; i < 5000; i++) paths.push(`packages/p${i % 150}/src/feature${i}/deep/dir/file${i}.ts`);
  const budget = 1000;
  const t = Date.now();
  const sel = G.selectGroups(map, paths, t + budget);
  const ms = Date.now() - t;
  assert.ok(ms < budget + 200, `took ${ms} ms`);
  if (sel.selectError) {
    assert.equal(sel.selectError, "budget");
    assert.equal(sel.wouldSelect, null);
  } else assert.equal(sel.wouldSelect.length, 150);
});

test("selectGroups: a deadline in the past gives wouldSelect null and selectError budget", () => {
  const map = bigMap(3, 8);
  const sel = G.selectGroups(map, ["packages/p0/src/a.ts"], Date.now() - 1);
  assert.deepEqual(sel, { wouldSelect: null, selectAllBy: [], selectError: "budget" });
});

test("selectGroups: a normal map with a deadline in reach gives the exact result; without a deadline too", () => {
  const map = bigMap(5, 8);
  const paths = ["packages/p1/src/a.ts", "docs/p3/x/y.md"];
  for (const d of [undefined, Date.now() + 60_000]) assert.deepEqual(G.selectGroups(map, paths, d), { wouldSelect: ["g1", "g3"], selectAllBy: [] });
  const all = G.selectGroups(map, ["packages/p1/src/a.ts", "README.md"], Date.now() + 60_000);
  assert.equal(all.wouldSelect.length, 5);
  assert.equal(all.selectAllReason, "unclaimed");
});

test("readMapFile: a map that is a symlink is malformed and none of the target's text shows", { skip: process.platform === "win32" }, () => {
  const d = tmp();
  const secret = path.join(d, "token");
  fs.writeFileSync(secret, "ghp_SECRETSECRETSECRET1234567890\n");
  const top = path.join(d, "repo");
  fs.mkdirSync(path.join(top, ".agents"), { recursive: true });
  fs.symlinkSync(secret, path.join(top, ".agents", "foreman-test-groups.json"));
  const r = G.readMapFile(top);
  assert.deepEqual(r, { error: "map is a symlink" });
  assert.ok(!/SECRET/.test(JSON.stringify(r)));
});

test("parseMap: a JSON error carries a fixed text, no parser message", () => {
  assert.deepEqual(G.parseMap("{nope ghp_SECRET"), { error: "invalid JSON" });
});
