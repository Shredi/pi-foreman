// .agents/foreman-test-groups.json (this repository's test group map): it parses with the repo's own reader, every group command runs something that exists,
// and every non-glob input and selectAll path exists in the tree. See docs/tools.md "Test group map (measuring only)".
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const G = await import(pathToFileURL(path.join(ROOT, "scripts", "foreman_test_groups.mjs")).href);
const PKG_SCRIPTS = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts ?? {};

const isGlob = (p) => /[*?]/.test(p);

/** Problems of a map read from `top`: a bad map, a command that names nothing that exists, or a non-glob path missing from the tree. */
function mapProblems(top, read) {
  const r = read(top);
  if (r.error) return [`map does not parse: ${r.error}`];
  const problems = [];
  for (const g of r.map.groups) {
    const parts = g.command.trim().split(/\s+/);
    if (parts[0] === "npm" && parts.length === 2 && parts[1] === "test") continue;
    if (parts[0] === "npm" && parts[1] === "run" && parts.length === 3) {
      if (!(parts[2] in PKG_SCRIPTS)) problems.push(`group ${g.name}: npm script ${parts[2]} is not in package.json`);
      continue;
    }
    if (parts[0] === "node" && parts.length >= 2 && !parts[1].startsWith("-")) {
      if (!fs.existsSync(path.join(top, parts[1]))) problems.push(`group ${g.name}: ${parts[1]} does not exist`);
      continue;
    }
    problems.push(`group ${g.name}: command "${g.command}" is not npm test, npm run <script> or node <file>`);
  }
  for (const p of [...r.map.groups.flatMap((g) => g.inputs), ...r.map.selectAll]) {
    if (!isGlob(p) && !fs.existsSync(path.join(top, p))) problems.push(`path ${p} does not exist`);
  }
  return problems;
}

test("the repository's test group map reads and every command and non-glob path exists", () => {
  assert.deepEqual(mapProblems(ROOT, (top) => G.readMapFile(top)), []);
});

test("the checker reports a made-up path and a made-up command (fails on a bad map)", () => {
  const base = () => ({
    version: 1,
    groups: [
      { name: "python", command: "npm test", inputs: ["tests/test_*.py", "scripts"] },
      { name: "parity-cover", command: "npm run test:parity-cover", inputs: ["scripts"] },
      { name: "replay", command: "node scripts/replay_run.mjs", inputs: ["tests/replay"] },
    ],
    selectAll: ["package.json"],
  });
  const read = (mut) => () => {
    const m = base();
    mut(m);
    return G.parseMap(JSON.stringify(m));
  };
  assert.deepEqual(mapProblems(ROOT, read(() => {})), []);
  assert.deepEqual(mapProblems(ROOT, read((m) => m.groups[0].inputs.push("no/such/path.mjs"))), ["path no/such/path.mjs does not exist"]);
  assert.deepEqual(mapProblems(ROOT, read((m) => (m.groups[1].command = "npm run no-such-script"))), ["group parity-cover: npm script no-such-script is not in package.json"]);
  assert.deepEqual(mapProblems(ROOT, read((m) => (m.groups[2].command = "node scripts/no_such.mjs"))), ["group replay: scripts/no_such.mjs does not exist"]);
});

test("the checker reports a map that does not parse", () => {
  assert.deepEqual(mapProblems(ROOT, () => ({ error: "invalid JSON" })), ["map does not parse: invalid JSON"]);
});

test("python and parity-cover cover the whole-tree scans of extensions/ and tests/", () => {
  const map = G.readMapFile(ROOT).map;
  for (const p of ["extensions/core-adapter/profiles.mjs", "tests/replay/driver.py"]) {
    const w = G.selectGroups(map, [p]).wouldSelect;
    assert.ok(w.includes("python"), `${p} selects python`);
    assert.ok(w.includes("parity-cover"), `${p} selects parity-cover`);
  }
});

test("replay claims tests/fixtures (its pr tests put it on sys.path for fake_pr_host.py)", () => {
  const map = G.readMapFile(ROOT).map;
  const w = G.selectGroups(map, ["tests/fixtures/fake_pr_host.py"]).wouldSelect;
  assert.ok(w.includes("replay"), "tests/fixtures/fake_pr_host.py selects replay");
});

test("installer claims skills and .pi (setup.mjs runs foreman_config.py over ROOT/skills and reads ROOT/.pi/settings.json)", () => {
  const map = G.readMapFile(ROOT).map;
  for (const p of ["skills/creating-verify-skills/SKILL.md", ".pi/settings.json"]) {
    const r = G.selectGroups(map, [p]);
    assert.ok(r.wouldSelect.includes("installer"), `${p} selects installer`);
  }
});
