// Twins of tests/test_foreman_config_sizing.py and tests/test_foreman_config_equal_risk.py against the TypeScript port (load_config).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { J, plain, sandbox } from "./_configtwin.ts";

const SIZING = { enabled: false, strongRisks: [], topRisks: [], topRung: "x/y" };
const joined = (a: string[]): string => a.join("\n");

describe("test_foreman_config_sizing.SizingLayerTest", () => {
  test("test_project_and_session_layers_cannot_set_sizing", () => {
    const sb = sandbox();
    sb.write(path.join(sb.agent, "foreman.json"), "{}");
    sb.write(path.join(sb.project, ".pi", "foreman.json"), J({ ladder: { sizing: SIZING } }));
    const res = sb.load({ trustedProject: true, sessionJson: J({ ladder: { sizing: { enabled: false } } }) });
    const sizing = ((plain(res.config) as any).ladder ?? {}).sizing;
    assert.ok(sizing === undefined || sizing === null || sizing.enabled !== false);
    assert.notEqual((sizing ?? {}).topRung, "x/y");
    const text = joined(res.warnings);
    assert.ok(text.includes("project ladder.sizing ignored"));
    assert.ok(text.includes("session ladder.sizing ignored"));
  });
});

function er() {
  const sb = sandbox("cfgeq-");
  fs.mkdirSync(path.join(sb.project, ".git"), { recursive: true });
  const load = (o: { l2?: unknown; proj?: unknown; session?: unknown } = {}) => {
    if (o.l2 !== undefined) sb.write(path.join(sb.agent, "foreman.json"), J(o.l2));
    if (o.proj !== undefined) sb.write(path.join(sb.project, ".pi", "foreman.json"), J(o.proj));
    const res = sb.load({ agentDir: sb.agent, trustedProject: true, l3Paths: [], sessionJson: o.session !== undefined ? J(o.session) : null });
    return { res, cfg: plain(res.config) as any, sb };
  };
  return load;
}

describe("test_foreman_config_equal_risk.EqualOnStrongRiskTest", () => {
  test("test_user_true_is_kept", () => {
    const { res, cfg } = er()({ l2: { ladder: { equalOnStrongRisk: true } } });
    assert.deepEqual(res.errors, []);
    assert.equal(cfg.ladder.equalOnStrongRisk, true);
  });
  test("test_project_true_is_dropped_with_a_warning", () => {
    const { res, cfg } = er()({ l2: {}, proj: { ladder: { equalOnStrongRisk: true } } });
    assert.ok(!("equalOnStrongRisk" in cfg.ladder));
    assert.ok(joined(res.warnings).includes("project ladder.equalOnStrongRisk ignored"));
  });
  test("test_session_true_is_dropped_with_a_warning", () => {
    const { res, cfg } = er()({ l2: {}, proj: {}, session: { ladder: { equalOnStrongRisk: true } } });
    assert.ok(!("equalOnStrongRisk" in cfg.ladder));
    assert.ok(joined(res.warnings).includes("session ladder.equalOnStrongRisk ignored"));
  });
  test("test_project_false_wins_over_user_true", () => {
    const { cfg } = er()({ l2: { ladder: { equalOnStrongRisk: true } }, proj: { ladder: { equalOnStrongRisk: false } } });
    assert.equal(cfg.ladder.equalOnStrongRisk, false);
  });
  test("test_absent_is_not_set", () => {
    const { cfg } = er()({ l2: {}, proj: {} });
    assert.ok(!("equalOnStrongRisk" in cfg.ladder));
  });
  test("test_the_schema_rejects_a_non_boolean", () => {
    const { res } = er()({ l2: { ladder: { equalOnStrongRisk: "yes" } } });
    assert.ok([...res.errors, ...res.warnings].some((m) => m.includes("equalOnStrongRisk")));
  });
  test("test_claude_bridge_presets_set_true_and_apply_preset_lands_it_in_the_user_layer", () => {
    // load_config half only (the apply-preset call is step 10): the preset file as the user layer carries the key and loads clean
    for (const name of ["claude-bridge", "claude-bridge-sonnet-reviewer"]) {
      const load = er();
      const preset = fs.readFileSync(path.join(PACKAGE_ROOT, "config", "presets", name + ".json"), "utf8");
      assert.equal(JSON.parse(preset).ladder.equalOnStrongRisk, true, name);
      const first = load({ l2: {} });
      fs.writeFileSync(path.join(first.sb.agent, "foreman.json"), preset);
      const { res, cfg } = load();
      assert.deepEqual(res.errors, [], name);
      assert.equal(cfg.ladder.equalOnStrongRisk, true, name);
    }
  });
});
