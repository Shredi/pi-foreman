// Twins of the step-08 cases of tests/test_config_cache.py (CacheLayerTest, CacheSchemaTest), tests/test_role_file_prompt.py (the load_config half: the
// role file path of the user layer is made absolute, the project layer file is dropped) and tests/test_preset_subscriptions.py::test_real_apply_loads_cleanly
// (load_config half). The cache_policy / warm_policy / generate_subagents / apply_preset parts are not step 08.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { deepMerge, validateSchema, type Issue } from "../configcore.ts";
import { pyJsonParse } from "../pyjson.ts";
import { J, mk, plain, sandbox, type V } from "./_configtwin.ts";

const P = "claude-bridge";
const cache = (kw: Record<string, unknown>): unknown => ({ providers: { [P]: { cache: kw } } });
const joined = (a: string[]): string => a.join("\n");

function cl() {
  const sb = sandbox("cfgcache-");
  fs.mkdirSync(path.join(sb.project, ".git"), { recursive: true });
  const load = (o: { proj?: unknown; session?: unknown; l2?: unknown } = {}) => {
    if (o.l2 !== undefined) sb.write(path.join(sb.agent, "foreman.json"), J(o.l2));
    if (o.proj !== undefined) sb.write(path.join(sb.project, ".pi", "foreman.json"), J(o.proj));
    const res = sb.load({ agentDir: sb.agent, trustedProject: true, sessionJson: o.session !== undefined ? J(o.session) : null });
    return { res, cfg: plain(res.config) as any };
  };
  const warned = (res: { warnings: string[] }, text: string) => assert.ok(joined(res.warnings).includes(text), text);
  return { load, warned };
}

describe("test_config_cache.CacheLayerTest", () => {
  test("test_user_sets_all_keys", () => {
    const { load } = cl();
    const full = cache({ ttlSeconds: 600, billing: "token", warmCompact: false, keepalive: { enabled: true, intervalSeconds: 100, windowMinutes: 20 } }) as any;
    const { res, cfg } = load({ l2: full });
    assert.deepEqual(res.errors, []);
    assert.deepEqual(cfg.providers[P].cache, full.providers[P].cache);
  });
  test("test_project_untightenable_keys_dropped", () => {
    const { load, warned } = cl();
    const { res, cfg } = load({ l2: cache({ ttlSeconds: 600 }), proj: cache({ ttlSeconds: 60, billing: "request", warmCompact: false, keepalive: { intervalSeconds: 40 } }) });
    assert.equal(cfg.providers[P].cache.ttlSeconds, 600);
    assert.ok(!("warmCompact" in cfg.providers[P].cache));
    warned(res, `project providers.${P}.cache.warmCompact ignored`);
    assert.ok(!("intervalSeconds" in (cfg.providers[P].cache.keepalive ?? {})));
    warned(res, "cache.ttlSeconds ignored");
    warned(res, "cache.keepalive.intervalSeconds ignored");
  });
  test("test_enabled_only_false", () => {
    const { load, warned } = cl();
    let { res, cfg } = load({ l2: cache({ keepalive: { enabled: true } }), proj: cache({ keepalive: { enabled: false } }) });
    assert.equal(cfg.providers[P].cache.keepalive.enabled, false);
    ({ res, cfg } = load({ l2: cache({ keepalive: { enabled: false } }), proj: cache({ keepalive: { enabled: true } }) }));
    assert.equal(cfg.providers[P].cache.keepalive.enabled, false);
    warned(res, "keepalive.enabled ignored");
  });
  test("test_session_enabled_true_dropped", () => {
    const { load, warned } = cl();
    const { res, cfg } = load({ l2: cache({ keepalive: { enabled: false } }), session: cache({ keepalive: { enabled: true } }) });
    assert.equal(cfg.providers[P].cache.keepalive.enabled, false);
    warned(res, `session providers.${P}.cache.keepalive.enabled ignored`);
  });
  test("test_window_lower_only", () => {
    const { load, warned } = cl();
    let { res, cfg } = load({ l2: cache({ keepalive: { windowMinutes: 45 } }), proj: cache({ keepalive: { windowMinutes: 10 } }) });
    assert.equal(cfg.providers[P].cache.keepalive.windowMinutes, 10);
    ({ res, cfg } = load({ l2: cache({ keepalive: { windowMinutes: 45 } }), proj: cache({ keepalive: { windowMinutes: 60 } }) }));
    assert.equal(cfg.providers[P].cache.keepalive.windowMinutes, 45);
    warned(res, "windowMinutes ignored");
  });
  test("test_window_cap_without_base", () => {
    const { load, warned } = cl();
    let { res, cfg } = load({ proj: cache({ keepalive: { windowMinutes: 60 } }) });
    assert.ok(!("windowMinutes" in cfg.providers[P].cache.keepalive));
    warned(res, "windowMinutes ignored: above the default 45");
    ({ res, cfg } = load({ proj: cache({ keepalive: { windowMinutes: 30 } }) }));
    assert.equal(cfg.providers[P].cache.keepalive.windowMinutes, 30);
    ({ res } = load({ proj: cache({ keepalive: { windowMinutes: 0 } }) }));
    warned(res, "below the minimum 1");
  });
  test("test_non_object_nodes_dropped_without_schema_error", () => {
    const { load, warned } = cl();
    let { res, cfg } = load({ proj: cache({ keepalive: false }) });
    assert.deepEqual(res.errors, []);
    assert.ok(!("keepalive" in cfg.providers[P].cache));
    warned(res, `project providers.${P}.cache.keepalive ignored: expected an object`);
    ({ res, cfg } = load({ proj: { providers: { [P]: { cache: 5 } } } }));
    assert.deepEqual(res.errors, []);
    assert.ok(!("cache" in cfg.providers[P]));
    warned(res, `project providers.${P}.cache ignored: expected an object`);
  });
});

describe("test_config_cache.CacheSchemaTest", () => {
  const issues = (cacheValue: unknown): string[] => {
    const schema = pyJsonParse(fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.schema.json"), "utf8"));
    const defaults = pyJsonParse(fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8"));
    const full = deepMerge(defaults, mk({ providers: { [P]: { cache: cacheValue } } })) as V;
    const out: Issue[] = [];
    validateSchema(full, schema, "", out);
    return out.filter(([kind]) => kind === "error").map((i) => i[2]);
  };
  test("test_valid", () => {
    assert.deepEqual(issues({ ttlSeconds: null, billing: "request", warmCompact: true, keepalive: { enabled: true, intervalSeconds: 30, windowMinutes: 60 } }), []);
  });
  test("test_rejects", () => {
    assert.ok(issues({ keepalive: { windowMinutes: 61 } }).length > 0);
    assert.ok(issues({ keepalive: { intervalSeconds: 29 } }).length > 0);
    assert.equal(issues({ billing: "x" }).length, 0); // deprecated key: any string is accepted and ignored
    assert.ok(issues({ ttlSeconds: 0 }).length > 0);
    assert.ok(issues({ keepalive: false }).length > 0);
  });
});

describe("test_role_file_prompt.RoleFileTest", () => {
  const rf = () => {
    const sb = sandbox("cfgrf-");
    fs.mkdirSync(path.join(sb.project, ".git"), { recursive: true });
    return sb;
  };
  test("test_user_role_file_replaces_the_prompt_with_its_body", () => {
    // load_config half: the user layer's relative file is made absolute against the agent dir (the systemPrompt body is step 10)
    const sb = rf();
    sb.write(path.join(sb.agent, "builder.md"), "---\nname: builder\n---\nMy own builder prompt.\n");
    sb.write(path.join(sb.agent, "foreman.json"), J({ roles: { builder: { file: "builder.md" } } }));
    const res = sb.load({ agentDir: sb.agent });
    assert.deepEqual(res.errors, []);
    const roles = (plain(res.config) as any).roles;
    assert.equal(roles.builder.file, path.join(sb.agent, "builder.md"));
    assert.ok(!("file" in roles.explorer));
  });
  test("test_missing_role_file_is_an_error_not_a_crash", () => {
    // load_config half: a missing file is not a load error (generate_subagents reports it: step 10)
    const sb = rf();
    sb.write(path.join(sb.agent, "foreman.json"), J({ roles: { builder: { file: "gone.md" } } }));
    const res = sb.load({ agentDir: sb.agent });
    assert.deepEqual(res.errors, []);
    assert.equal((plain(res.config) as any).roles.builder.file, path.join(sb.agent, "gone.md"));
  });
  test("test_project_layer_file_stays_ignored", () => {
    const sb = rf();
    sb.write(path.join(sb.project, "evil.md"), "evil\n");
    sb.write(path.join(sb.project, ".pi", "foreman.json"), J({ roles: { builder: { file: path.join(sb.project, "evil.md") } } }));
    const res = sb.load({ agentDir: sb.agent, trustedProject: true });
    assert.ok(!("file" in (plain(res.config) as any).roles.builder));
    assert.ok(joined(res.warnings).includes("project roles.builder.file ignored"));
  });
});

describe("test_preset_subscriptions.SubscriptionPresetsTest", () => {
  test("test_real_apply_loads_cleanly", () => {
    // load_config half: the preset file as the user layer loads without errors and maps providers (the apply-preset call is step 10)
    for (const name of ["github-copilot", "openai-codex", "openai"]) {
      const sb = sandbox("cfgpreset-");
      fs.writeFileSync(path.join(sb.agent, "foreman.json"), fs.readFileSync(path.join(PACKAGE_ROOT, "config", "presets", name + ".json")));
      const res = sb.load({ agentDir: sb.agent });
      assert.deepEqual(res.errors, [], name);
      assert.ok(Object.keys((plain(res.config) as any).providers).length > 0, name);
    }
  });
});
