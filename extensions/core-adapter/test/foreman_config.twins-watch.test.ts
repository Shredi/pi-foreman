// Twins of tests/test_foreman_config_watch.py, tests/test_codemode_default.py and tests/test_role_file_paths.py against the TypeScript port.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { absolutizeRoleFiles, effectiveCodemode } from "../configload.ts";
import { pyJsonParse } from "../pyjson.ts";
import type { D, V } from "../configcore.ts";
import { J, plain, sandbox } from "./_configtwin.ts";

const SRC = { sidebar: { watch: { sources: { ci: { command: "node /x/y.mjs", seconds: 120, include: ["a*"], exclude: ["*b"], repos: ["acme/*"] } } } } };
const watchOf = (cfg: D): unknown => plain(((cfg.get("sidebar") as D).get("watch")) as V);

describe("test_foreman_config_watch.WatchConfigTests", () => {
  test("test_default_is_no_sources", () => {
    const sb = sandbox();
    assert.deepEqual(watchOf(sb.load().config), { sources: {} });
  });
  test("test_user_layer_is_kept_and_valid", () => {
    const sb = sandbox();
    sb.write(path.join(sb.agent, "foreman.json"), J(SRC));
    const res = sb.load();
    assert.deepEqual(watchOf(res.config), SRC.sidebar.watch);
    assert.deepEqual(res.errors, []);
  });
  test("test_session_layer_is_ignored", () => {
    const sb = sandbox();
    const res = sb.load({ sessionJson: J(SRC) });
    assert.deepEqual(watchOf(res.config), { sources: {} });
    assert.deepEqual(res.errors, []);
  });
  test("test_overlay_layer_is_kept", () => {
    const sb = sandbox();
    const ov = sb.write(path.join(sb.tmp, "overlay.json"), J(SRC));
    const res = sb.load({ l3Paths: [ov] });
    assert.deepEqual(watchOf(res.config), SRC.sidebar.watch);
  });
  test("test_project_layer_is_ignored", () => {
    const sb = sandbox();
    sb.write(path.join(sb.project, ".pi", "foreman.json"), J(SRC));
    const res = sb.load({ trustedProject: true });
    assert.deepEqual(watchOf(res.config), { sources: {} });
    assert.ok(res.warnings.join("\n").includes("sidebar.watch"));
  });
  test("test_schema_rejects_unknown_and_bad_keys", () => {
    const sb = sandbox();
    sb.write(path.join(sb.agent, "foreman.json"), J({ sidebar: { watch: { bogus: 1, sources: { ci: { command: "c", seconds: 5, timeoutSeconds: 500, extra: 1 }, "Bad Name": { command: "c" } } } } }));
    const res = sb.load();
    const text = [...res.errors, ...res.warnings].join("\n");
    for (const needle of ["bogus", "seconds", "timeoutSeconds", "extra"]) assert.ok(text.includes(needle), needle);
  });
});

describe("test_codemode_default.CodemodeDefaultTest", () => {
  test("test_defaults_turn_codemode_on_for_builder_and_session_foreman", () => {
    const top = pyJsonParse(fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8")) as D;
    const roles = top.get("roles") as D;
    for (const role of ["foreman", "session-foreman", "explorer", "builder", "reviewer"]) assert.equal((roles.get(role) as D).get("codemode"), true, role);
    assert.equal(effectiveCodemode(new Map([["roles", roles]]), "p1", "builder"), true);
  });
});

describe("test_role_file_paths.RoleFilePathsTest", () => {
  test("test_rooted_path_unchanged_and_relative_resolved", () => {
    const sb = sandbox();
    const base = path.resolve("cfgdir");
    sb.ctx.cwd = process.cwd();
    const data = pyJsonParse(J({ roles: { a: { file: "/opt/x.md" }, b: { file: "roles/x.md" } } })) as D;
    absolutizeRoleFiles(sb.ctx, data, base);
    const roles = data.get("roles") as D;
    assert.equal((roles.get("a") as D).get("file"), "/opt/x.md");
    assert.equal((roles.get("b") as D).get("file"), path.normalize(path.join(base, "roles/x.md")));
  });
});
