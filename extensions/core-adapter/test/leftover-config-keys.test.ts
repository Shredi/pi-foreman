// A config that still sets the config keys removed as dead loads: no error, no safety fallback, one warning per key or group.
// The Python twin reads the same fixture (tests/test_leftover_config_keys.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fx, J, type Fx } from "./_configtwin.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("../../../tests/fixtures/leftover-config-keys.json", import.meta.url), "utf8")) as {
  config: unknown; userWarnings: string[]; layerWarnings: string[]; emptySafetyGroup: unknown;
};
const named = (who: string): string[] => FIXTURE.layerWarnings.map((w) => w.replaceAll("{who}", who));

function check(res: ReturnType<Fx["load"]>, warnings: string[]): void {
  assert.deepEqual(res.errors, []);
  assert.equal(res.safetyFallback, false);
  assert.deepEqual(res.warnings, warnings);
}

test("leftover config keys: user layer", () => {
  const f = fx();
  f.l2(FIXTURE.config);
  check(f.load({ agentDir: f.agent }), FIXTURE.userWarnings);
});

test("leftover config keys: trusted project layer only", () => {
  const f = fx();
  f.proj(FIXTURE.config);
  check(f.load({ agentDir: f.agent, trustedProject: true }), named("project"));
});

test("leftover config keys: session layer only", () => {
  const f = fx();
  check(f.load({ agentDir: f.agent, sessionJson: J(FIXTURE.config) }), named("session"));
});

test("leftover config keys: an empty object under safety gives no warning in the project or session layer", () => {
  const f = fx();
  check(f.load({ agentDir: f.agent, sessionJson: J(FIXTURE.emptySafetyGroup) }), []);
  f.proj(FIXTURE.emptySafetyGroup);
  check(f.load({ agentDir: f.agent, trustedProject: true }), []);
});
