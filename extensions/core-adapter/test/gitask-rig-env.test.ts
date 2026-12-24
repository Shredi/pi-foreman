import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function snapshot(dir: string) {
  return new Map(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(dir, file), entry.isDirectory() ? null : fs.readFileSync(file)];
  }));
}

for (const file of ["gitask-rig.test.ts", "gitask-none-contract.test.ts", "g8-script-notes.test.ts", "occasion-field.test.ts"]) {
  test(`${file} leaves a hook's Git environment and caller repository unchanged`, (t) => {
    const caller = fs.mkdtempSync(path.join(os.tmpdir(), "pf-gitask-rig-caller-"));
    t.after(() => fs.rmSync(caller, { recursive: true, force: true, maxRetries: 3 }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
    delete env.NODE_TEST_CONTEXT;
    env.GIT_CONFIG_GLOBAL = path.join(caller, "empty-config");
    env.GIT_CONFIG_NOSYSTEM = "1";
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: caller, env, windowsHide: true, timeout: 5_000 });
    git("init", "-q", "--initial-branch=caller", "--template=");
    // Reinitializing this repository would put core.filemode back.
    git("config", "--unset", "core.filemode");
    fs.writeFileSync(path.join(caller, "ticket.txt"), "staged caller data\n");
    git("add", "ticket.txt");
    const before = snapshot(caller);

    const fixture = new URL(file, import.meta.url).href;
    const preload = new URL("./_hermetic-env.mjs", import.meta.url).href;
    const probe = `
      import assert from "node:assert/strict";
      const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase().startsWith("GIT_")));
      const inherited = gitEnv();
      await import(${JSON.stringify(fixture)});
      process.on("exit", () => assert.deepEqual(gitEnv(), inherited, "inherited Git environment was not restored"));
    `;
    // Bun does not run node:test hooks in an eval script.
    const node = process.versions.bun ? "node" : process.execPath;
    const child = spawnSync(node, ["--import", preload, "--input-type=module", "--eval", probe], {
      env: {
        ...env,
        GIT_DIR: path.join(caller, ".git"),
        GIT_WORK_TREE: caller,
        GIT_INDEX_FILE: path.join(caller, ".git", "index"),
        GIT_OBJECT_DIRECTORY: path.join(caller, ".git", "objects"),
        GIT_TRACE: path.join(caller, "trace"),
        gIt_Test_Extra: "restore this spelling and value",
      },
      encoding: "utf8", timeout: 30_000, windowsHide: true,
    });
    assert.ifError(child.error);
    const after = snapshot(caller);
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), "caller repository entries changed");
    for (const [file, bytes] of before) {
      assert.ok(bytes === null ? after.get(file) === null : after.get(file)?.equals(bytes), `caller repository entry changed: ${file}`);
    }
    assert.equal(child.status, 0, child.stdout + child.stderr);
  });
}
