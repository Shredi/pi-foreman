import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "../../..");
const adapter = "extensions/core-adapter";

test("standalone CLI entries load with Pi packages unresolvable", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pf-cli-without-pi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "resolve.mjs"), `
    export function resolve(specifier, context, next) {
      if (specifier.startsWith("@earendil-works/")) {
        throw Object.assign(new Error("Pi package hidden: " + specifier), { code: "ERR_MODULE_NOT_FOUND" });
      }
      return next(specifier, context);
    }
  `);
  const hook = path.join(dir, "hook.mjs");
  writeFileSync(hook, `import { register } from "node:module"; register("./resolve.mjs", import.meta.url);\n`);
  const agentDir = path.join(dir, "agent");
  mkdirSync(agentDir);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: agentDir };
  const opts = { cwd: dir, encoding: "utf8" as const, timeout: 15_000, env };
  const run = (args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "--import", pathToFileURL(hook).href, ...args], opts);
  // Every adapter CLI, plus the guarded Node entries in bin/foreman and bin/ledger.
  // ledger-run can silently ignore failure to load its lock module; import both of its dynamic dependencies too.
  const imports = [
    ...readdirSync(path.join(root, adapter)).filter((name) => name.endsWith("-cli.ts") && name !== "dialogs-cli.ts").map((name) => `${adapter}/${name}`),
    "setup.mjs", "scripts/foreman_test_run.mjs", "scripts/foreman_knowledge.mjs", "bin/ledger-run.mjs",
    `${adapter}/ledgerlockfs.ts`, `${adapter}/board.ts`,
  ];
  for (const entry of imports) {
    await t.test(entry, () => {
      const r = run(["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(path.join(root, entry)).href)})`]);
      assert.ifError(r.error);
      assert.equal(r.status, 0, r.stderr);
    });
  }
  await t.test("bin/ledger", { skip: process.platform === "win32" ? "POSIX shim" : false }, () => {
    const shimEnv = { ...env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${env.PATH ?? ""}`,
      NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(hook).href}`.trim() };
    const r = spawnSync("/bin/sh", [path.join(root, "bin/ledger"), "--help"], { ...opts, env: shimEnv });
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /usage: ledger/i);
    assert.equal(r.stderr, "");
  });
  for (const [entry, usage] of [
    [`${adapter}/dialogs-cli.ts`, /usage: foreman dialogs/],
    ["scripts/foreman_features.mjs", /usage: foreman features/i],
    ["bin/board-run.mjs", /usage: board-run\.mjs/],
    ["scripts/foreman_review_warn.mjs", /WARN .*no classifier model/i],
  ] as const) {
    await t.test(entry, () => {
      // No argv takes the non-mutating usage path, except for review_warn: its real path must load the classifiers.
      const r = run([path.join(root, entry)]);
      assert.ifError(r.error);
      const output = r.stdout + r.stderr;
      assert.match(output, usage);
      assert.doesNotMatch(output, /ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|SyntaxError:/);
      assert.equal(r.status, entry === "scripts/foreman_review_warn.mjs" ? 0 : 2, output);
    });
  }
});
