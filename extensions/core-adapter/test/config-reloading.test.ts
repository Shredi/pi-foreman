import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { configFingerprint, loadMergedConfig } from "../config.ts";
import { ReloadingConfig } from "../openprs.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";

test("ReloadingConfig pairs the initial merged config with its pre-read fingerprint", async (t) => {
  const dir = mkTestTmp("config-reloading-");
  t.after(() => rmTestTmp(dir));
  const file = path.join(dir, "foreman.json");
  fs.writeFileSync(file, '{"setting":"before"}');
  let loads = 0;
  const load = () => loadMergedConfig({ python: "python3", pkgRoot: dir, agentDir: dir, projectDir: dir, trusted: false,
    spawner: async () => {
      const config = fs.readFileSync(file, "utf8");
      if (++loads === 1) fs.writeFileSync(file, '{"setting":"changed"}');
      return { code: 0, stdout: `{"config":${config}}`, stderr: "", timedOut: false };
    } });
  const cache = new ReloadingConfig(dir, await load(), load);
  assert.equal(cache.current().config.setting, "before");
  await cache.refresh();
  assert.equal(cache.current().config.setting, "changed");
  await cache.refresh();
  assert.equal(loads, 2);
});

test("the overlay fingerprint watches the files Python discover_l3 reads", async (t) => {
  const dir = mkTestTmp("overlay-paths-");
  t.after(() => rmTestTmp(dir));
  const win = process.platform === "win32";
  const nm = path.join(dir, "npm", "node_modules");
  const manifests = new Map<string, string>();
  const add = (name: string, config: unknown, target?: string, pkg = path.join(nm, name)) => {
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, pi: { foreman: { config } } }));
    if (typeof config === "string") manifests.set(name, path.join(nm, name, "package.json"));
    if (target === undefined) return;
    const file = path.resolve(pkg, target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ fixture: name }));
  };
  add("plain", "overlay.json", "overlay.json");
  add("dot", "./overlay.json", "overlay.json");
  add("nested", "a/overlay.json", "a/overlay.json");
  add("parent", "../parent.json", "../parent.json");
  add("inner-parent", "a/../overlay.json", "overlay.json");
  fs.mkdirSync(path.join(nm, "inner-parent", "a"));
  const absolute = path.join(dir, "absolute.json");
  add("absolute", absolute, absolute);
  add("trailing", "overlay.json//", "overlay.json");
  add("trailing-dot", "overlay.json/.", "overlay.json");
  add("doubled", "a//overlay.json", "a/overlay.json");
  add("space and café", "sous dossier/café 1.json", "sous dossier/café 1.json");
  add("tilde", "~/overlay.json", "~/overlay.json");
  add("backslash", "a\\overlay.json", "a\\overlay.json");
  if (win) {
    const drive = path.parse(dir).root.slice(0, 2);
    const rooted = path.join(dir, "rooted.json");
    add("drive-relative", `${drive}overlay.json`, "overlay.json");
    add("drive-rooted", rooted.slice(drive.length), rooted);
  }
  add("@normal/scoped", "overlay.json", "overlay.json");
  const linked = path.join(dir, "links", "package");
  add("linked", "../linked.json", win ? path.join(nm, "linked.json") : "../linked.json", linked);
  fs.symlinkSync(linked, path.join(nm, "linked"), win ? "junction" : "dir");
  const scope = path.join(dir, "linked-scope");
  add("@linked/scoped", "overlay.json", "overlay.json", path.join(scope, "scoped"));
  fs.symlinkSync(scope, path.join(nm, "@linked"), win ? "junction" : "dir");
  add("missing", "appears.json");
  add("no-key", undefined);
  add("non-string", ["overlay.json"]);

  const scripts = path.resolve(import.meta.dirname, "../../../scripts");
  const python = process.env.PI_FOREMAN_PYTHON?.trim() || (win ? "python" : "python3");
  const result = spawnSync(python, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
from foreman_config import discover_l3, read_json

rows = []
for name, file in discover_l3(sys.argv[2]):
    try:
        contents = read_json(file)
    except FileNotFoundError:
        contents = None
    rows.append((name, str(file), contents))
print(json.dumps(rows))
`, scripts, dir], { encoding: "utf8", timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout) as [name: string, file: string, contents: { fixture: string } | null][];
  assert.deepEqual(rows.map(([name]) => name).sort(), [...manifests.keys()].sort());
  assert.equal(configFingerprint(dir).split("\n").filter((line) => line.startsWith("cfg ")).length, rows.length);
  for (const [name, pythonFile, contents] of rows) await t.test(name, () => {
    const before = configFingerprint(dir);
    const lines = before.split("\n");
    const manifest = lines.findIndex((line) => line.startsWith(`pj ${manifests.get(name)} `));
    assert.notEqual(manifest, -1);
    const entry = lines[manifest + 1];
    assert.ok(entry?.startsWith("cfg "));
    const watched = entry.slice(4, entry.lastIndexOf(" "));
    if (name === "missing") {
      assert.equal(contents, null);
      assert.throws(() => fs.readFileSync(watched), { code: "ENOENT" });
    } else {
      assert.deepEqual(contents, { fixture: name });
      assert.deepEqual(JSON.parse(fs.readFileSync(watched, "utf8")), contents);
    }
    const changed = { fixture: name, saved: true };
    fs.writeFileSync(pythonFile, JSON.stringify(changed));
    assert.notEqual(configFingerprint(dir), before);
    assert.deepEqual(JSON.parse(fs.readFileSync(watched, "utf8")), changed);
  });
});
