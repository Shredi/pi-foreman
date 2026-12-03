// D277: codemode is on by default for the builder, and an opened session reads roles.session-foreman.codemode
// (falling back to the foreman key). The tool is added to the active tools at session start.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { r11Rig } from "./_r11rig.ts";

process.env.PI_OFFLINE = "1";
const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Session start with the given user config; `opened` sets the handoff env of a `foreman session open` child. Returns the active tools after start. */
async function activeAfterStart(t: Parameters<typeof r11Rig>[0], config: Record<string, unknown>, opened: boolean): Promise<string[]> {
  const prev = process.env.PI_FOREMAN_HANDOFF_DIR;
  if (opened) process.env.PI_FOREMAN_HANDOFF_DIR = "/tmp/pf-handoff-codemode-default";
  else delete process.env.PI_FOREMAN_HANDOFF_DIR;
  t.after(() => {
    if (prev === undefined) delete process.env.PI_FOREMAN_HANDOFF_DIR;
    else process.env.PI_FOREMAN_HANDOFF_DIR = prev;
  });
  let active: string[] = ["bash"];
  await r11Rig(t, {}, { config: { presence: { enabled: false }, ...config }, piExtra: { getActiveTools: () => active, setActiveTools: (a: string[]) => { active = a; } } });
  return active;
}

test("defaults: the builder and the session-foreman roles have codemode on", () => {
  const defaults = JSON.parse(fs.readFileSync(path.join(PKG, "config", "foreman.defaults.json"), "utf8"));
  assert.equal(defaults.roles.builder.codemode, true);
  assert.equal(defaults.roles["session-foreman"].codemode, true);
});

test("an opened session with roles.session-foreman.codemode false gets no codemode tool", async (t) => {
  const active = await activeAfterStart(t, { roles: { "session-foreman": { codemode: false } } }, true);
  assert.ok(!active.includes("codemode"));
});

test("an opened session with roles.session-foreman.codemode true gets the codemode tool, even with the foreman key off", async (t) => {
  const active = await activeAfterStart(t, { roles: { "session-foreman": { codemode: true }, foreman: { codemode: false } } }, true);
  assert.ok(active.includes("codemode"));
});

test("a main foreman session ignores the session-foreman key and follows the foreman key", async (t) => {
  assert.ok(!(await activeAfterStart(t, { roles: { "session-foreman": { codemode: true }, foreman: { codemode: false } } }, false)).includes("codemode"));
});
