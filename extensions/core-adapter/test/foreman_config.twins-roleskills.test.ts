// Twins of the step-08 cases of tests/test_role_skills.py (schema of roles.<id>.skills, load_config layers, deep_merge). The generate_subagents cases
// and the bench-source case are not step 08 (see .workflow/scratch/config-twins.md).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";
import { PACKAGE_ROOT } from "../foreman-config-cli.ts";
import { deepMerge, validateSchema, type Issue } from "../configcore.ts";
import { pyJsonParse } from "../pyjson.ts";
import { at, fx, J, mk, plain, type D, type V } from "./_configtwin.ts";

const ROLE_SCHEMA = at(pyJsonParse(fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.schema.json"), "utf8")), "properties", "roles", "additionalProperties");
const schemaIssues = (skills: unknown): Issue[] => {
  const issues: Issue[] = [];
  validateSchema(mk({ skills }), ROLE_SCHEMA, "roles.builder", issues);
  return issues;
};

describe("test_role_skills.RoleSkillsSchema", () => {
  test("test_accepts_a_list_of_plain_names", () => {
    assert.deepEqual(schemaIssues([]), []);
    assert.deepEqual(schemaIssues(["my-skill", "a.b", "x_y", "Name 2"]), []);
  });
  test("test_rejects_a_non_string_item_and_a_non_list", () => {
    assert.ok(schemaIssues(["ok", 3]).length > 0);
    assert.ok(schemaIssues("ok").length > 0);
  });
  test("test_rejects_paths_and_special_names", () => {
    for (const bad of ["../x", "/abs", "a/b", "a\\b", ".", "..", "a*", "a?", "a[b", "a{b", "c:x", ""]) {
      const issues = schemaIssues([bad]);
      assert.ok(issues.length > 0, bad);
      assert.equal(issues[0]![0], "error", bad);
    }
  });
});

describe("test_role_skills.RoleSkillsConfig", () => {
  const load = (f: ReturnType<typeof fx>, o: { proj?: unknown; session?: unknown; l2?: unknown } = {}) => {
    if (o.l2 !== undefined) f.l2(o.l2);
    if (o.proj !== undefined) f.proj(o.proj);
    return f.load({ agentDir: f.agent, trustedProject: true, sessionJson: o.session !== undefined ? J(o.session) : null });
  };
  test("test_every_default_role_has_an_empty_skills_list_except_the_reviewer", () => {
    const roles = at(pyJsonParse(fs.readFileSync(path.join(PACKAGE_ROOT, "config", "foreman.defaults.json"), "utf8")), "roles") as D;
    assert.ok(roles.size > 0);
    for (const [role, entry] of roles) assert.deepEqual(plain((entry as D).get("skills")), role === "reviewer" ? ["security-review", "finding-logic-bugs"] : [], role);
  });
  test("test_project_and_session_layers_cannot_set_skills", () => {
    const f = fx();
    const res = load(f, { proj: { roles: { builder: { skills: ["evil"] } } }, session: { roles: { explorer: { skills: ["evil2"] } } } });
    const roles = (plain(res.config) as any).roles;
    assert.deepEqual(roles.builder.skills, []);
    assert.deepEqual(roles.explorer.skills, []);
    assert.ok(res.warnings.some((w) => w.includes("roles.builder.skills")));
  });
  test("test_user_layer_keeps_skills", () => {
    const f = fx();
    const res = load(f, { l2: { roles: { builder: { skills: ["alpha", "beta"] } } } });
    assert.deepEqual(res.errors, []);
    assert.deepEqual((plain(res.config) as any).roles.builder.skills, ["alpha", "beta"]);
  });
  test("test_list_is_replaced_on_merge", () => {
    const merged = deepMerge(mk({ roles: { builder: { skills: ["a", "b"] } } }), mk({ roles: { builder: { skills: ["c"] } } }));
    assert.deepEqual(plain(at(merged as V, "roles", "builder", "skills")), ["c"]);
  });
});
