import assert from "node:assert/strict";
import { test } from "node:test";
import { gateOutcome, r11Rig } from "./_r11rig.ts";
import { quoteWord, TEST_RUN_DESCRIPTION } from "../testruntool.ts";
import { bashPath } from "./_bashpath.ts";
import { mkTestTmp, rmTestTmp } from "./_tmpbase.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { gateLogFile } from "../gatelog.ts";

const command = "foreman test-run --stop-own";

// The rig calls the bash gate, not a local shell. It parses Bash syntax on every host.
test("the gate fast-allows plain stop-own and the null redirect", async (t) => {
  const rig = await r11Rig(t, {}, { child: true });
  for (const line of [command, `${command} > /dev/null`, ...(process.platform === "win32" ? [`${command} > NUL`] : [])]) {
    const before = rig.trace().length;
    await rig.call("bash", { command: line });
    assert.equal(gateOutcome(rig.trace().slice(before)), "allowed:default-skip", line);
  }
});

test("the gate does not fast-allow other stops, wrappers, redirects or rebindings", async (t) => {
  const rig = await r11Rig(t, {}, { child: true });
  for (const line of [
    `${command} extra`,
    "foreman test-run --stop run-id",
    "foreman test-run --stop-owner launch:other",
    "foreman test-run --stop-cwd",
    "foreman test-run -- node --version",
    `FOREMAN_TEST_OWNER=launch:other ${command}`,
    `export FOREMAN_TEST_OWNER=launch:other; ${command}`,
    `env FOREMAN_TEST_OWNER=launch:other ${command}`,
    `foreman() { echo renamed; }; ${command}`,
    `alias foreman='echo renamed'; ${command}`,
    `hash -p ./other foreman; ${command}`,
    `PATH=./other; ${command}`,
  ]) {
    const before = rig.trace().length;
    await rig.call("bash", { command: line });
    assert.doesNotMatch(gateOutcome(rig.trace().slice(before)), /^allowed:default-/, line);
  }
});

test("stop-own and doctor use the same gate redirect rules", async (t) => {
  const root = mkTestTmp("pf-stop-own-redirect-");
  const scratch = path.join(root, "pi-foreman-scratch", "mine");
  const otherScratch = path.join(root, "pi-foreman-scratch", "theirs");
  for (const dir of [scratch, otherScratch]) fs.mkdirSync(dir, { recursive: true });
  const old = process.env[BINDINGS_ENV];
  process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent", role: "builder", launchId: "stop", scratch } });
  t.after(() => {
    if (old === undefined) delete process.env[BINDINGS_ENV];
    else process.env[BINDINGS_ENV] = old;
    rmTestTmp(root);
  });
  const rig = await r11Rig(t, {}, { child: true });
  const rows = [
    [path.join(scratch, "out.txt"), true],
    ["out.txt", false],
    [path.join(root, "out.txt"), false],
    [gateLogFile(rig.agentDir), false],
    [path.join(otherScratch, "out.txt"), false],
  ] as const;
  for (const [target, expected] of rows) for (const cmd of ["foreman doctor", command]) {
    const line = `${cmd} > ${quoteWord(bashPath(target))}`;
    const before = rig.trace().length;
    await rig.call("bash", { command: line });
    assert.equal(gateOutcome(rig.trace().slice(before)).startsWith("allowed:default-"), expected, line);
  }
});

test("test_run tool text points to stop-own for all of this session's runs", () => {
  assert.match(TEST_RUN_DESCRIPTION, /foreman test-run --stop-own/);
});
