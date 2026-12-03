// D277: an opened session reads the first boolean of providers.<p>.roles.session-foreman.codemode, providers.<p>.roles.foreman.codemode,
// roles.session-foreman.codemode, roles.foreman.codemode. The rig's model provider is "fake".
import { test } from "node:test";
import assert from "node:assert/strict";
import { r11Rig } from "./_r11rig.ts";

process.env.PI_OFFLINE = "1";

async function has(t: Parameters<typeof r11Rig>[0], config: Record<string, unknown>): Promise<boolean> {
  const prev = process.env.PI_FOREMAN_HANDOFF_DIR;
  process.env.PI_FOREMAN_HANDOFF_DIR = "/tmp/pf-handoff-codemode-prec";
  t.after(() => {
    if (prev === undefined) delete process.env.PI_FOREMAN_HANDOFF_DIR;
    else process.env.PI_FOREMAN_HANDOFF_DIR = prev;
  });
  let active: string[] = ["bash"];
  await r11Rig(t, {}, { config: { presence: { enabled: false }, ...config }, piExtra: { getActiveTools: () => active, setActiveTools: (a: string[]) => { active = a; } } });
  return active.includes("codemode");
}
const prov = (roles: Record<string, unknown>) => ({ providers: { fake: { roles } } });

test("step 1: providers.<p>.roles.session-foreman.codemode beats everything", async (t) => {
  assert.equal(await has(t, { ...prov({ "session-foreman": { codemode: false }, foreman: { codemode: true } }), roles: { "session-foreman": { codemode: true }, foreman: { codemode: true } } }), false);
});

test("step 2: providers.<p>.roles.foreman.codemode false turns it off in an opened session despite roles.session-foreman true", async (t) => {
  assert.equal(await has(t, { ...prov({ foreman: { codemode: false } }), roles: { "session-foreman": { codemode: true }, foreman: { codemode: true } } }), false);
});

test("step 3: roles.session-foreman.codemode beats roles.foreman.codemode", async (t) => {
  assert.equal(await has(t, { roles: { "session-foreman": { codemode: true }, foreman: { codemode: false } } }), true);
  assert.equal(await has(t, { roles: { "session-foreman": { codemode: false }, foreman: { codemode: true } } }), false);
});

test("step 4: roles.foreman.codemode is the last fallback", async (t) => {
  assert.equal(await has(t, { roles: { "session-foreman": {}, foreman: { codemode: true } } }), true);
});
