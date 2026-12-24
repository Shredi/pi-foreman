// updates.packages in the TypeScript config loader: the default, the merge, and the refusal in the project and session layers (twin of tests/test_config_updates.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { J, plain, sandbox } from "./_configtwin.ts";

const packages = (r: ReturnType<ReturnType<typeof sandbox>["load"]>) => (plain(r.config) as { updates: { packages: string[] } }).updates.packages;

test("a user config without the key gets the default; a user list replaces it", () => {
  const sb = sandbox();
  const user = path.join(sb.agent, "foreman.json");
  sb.write(user, J({ maxThinking: "high" }));
  assert.deepEqual(packages(sb.load()), ["pi-foreman"]);
  sb.write(user, J({ updates: { packages: ["@scope/x"] } }));
  assert.deepEqual(packages(sb.load()), ["@scope/x"]);
});

test("a project and a session value are ignored with a warning", () => {
  const sb = sandbox();
  sb.write(path.join(sb.agent, "foreman.json"), J({ updates: { packages: [] } }));
  const evil = J({ updates: { packages: ["evil"] } });
  const bySession = sb.load({ sessionJson: evil });
  sb.write(path.join(sb.project, ".pi", "foreman.json"), evil);
  for (const r of [bySession, sb.load({ trustedProject: true })]) {
    assert.deepEqual(packages(r), []);
    assert.ok(r.warnings.some((w) => w.includes("updates.packages") && w.includes("network calls")), r.warnings.join("\n"));
    assert.deepEqual(r.errors, []);
  }
});
