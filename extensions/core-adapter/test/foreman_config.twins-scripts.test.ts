// Twins of tests/test_config_scripts.py (ScriptsConfigTest: load_config only) against the TypeScript port.
import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, test } from "node:test";
import { J, plain, sandbox } from "./_configtwin.ts";

function load(sb: ReturnType<typeof sandbox>, o: { project?: unknown; user?: unknown } = {}): [unknown, string] {
  if (o.user !== undefined) sb.write(path.join(sb.agent, "foreman.json"), J({ safety: { scripts: o.user } }));
  if (o.project !== undefined) sb.write(path.join(sb.project, ".pi", "foreman.json"), J({ safety: { scripts: o.project } }));
  const res = sb.load({ agentDir: sb.agent, trustedProject: true });
  return [(plain(res.config) as any).safety.scripts.silentFixLines, res.warnings.join("\n")];
}

describe("test_config_scripts.ScriptsConfigTest", () => {
  test("test_default_is_five", () => {
    const [value, warn] = load(sandbox());
    assert.equal(value, 5);
    assert.ok(!warn.includes("silentFixLines"));
  });
  test("test_project_layer_lowers", () => {
    const sb = sandbox();
    let [value, warn] = load(sb, { project: { silentFixLines: 2 } });
    assert.equal(value, 2);
    assert.ok(!warn.includes("silentFixLines"));
    [value] = load(sb, { project: { silentFixLines: 0 } });
    assert.equal(value, 0, "0 turns silent fixes off");
  });
  test("test_project_layer_does_not_raise", () => {
    const [value, warn] = load(sandbox(), { project: { silentFixLines: 50 } });
    assert.equal(value, 5);
    assert.ok(warn.includes("safety.scripts.silentFixLines ignored: it would loosen the policy"));
  });
  test("test_project_layer_does_not_raise_above_a_lowered_user_value", () => {
    const [value, warn] = load(sandbox(), { user: { silentFixLines: 1 }, project: { silentFixLines: 4 } });
    assert.equal(value, 1);
    assert.ok(warn.includes("safety.scripts.silentFixLines"));
  });
  test("test_project_layer_rejects_a_non_integer", () => {
    for (const bad of [-1, true, "3", 2.5]) {
      const [value, warn] = load(sandbox(), { project: { silentFixLines: bad } });
      assert.equal(value, 5, String(bad));
      assert.ok(warn.includes("safety.scripts.silentFixLines"), String(bad));
    }
  });
});
