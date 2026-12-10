// Twins of the step-08 cases of tests/test_foreman_config_searchable.py (load_config layers for searchable and skills.*, resolve_role allowlist).
// The cases on generate_subagents / split_role_skills / skill_visibility / skill_is_hidden are step 10.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveRole } from "../configload.ts";
import { CHILD_ROLES } from "../configcore.ts";
import { fx, J, plain, type V } from "./_configtwin.ts";

const PROV = { p1: { roles: Object.fromEntries(["foreman", ...CHILD_ROLES].map((r) => [r, { model: "p1/m-" + r, thinking: "low" }])) } };
const P = (v: V): any => plain(v);

/** `self.load(user, project, session)` of SearchableTest. */
function load(user?: Record<string, unknown>, project?: unknown, session?: unknown) {
  const f = fx();
  f.l2({ providers: PROV, ...(user ?? {}) });
  if (project !== undefined) f.proj(project);
  const res = f.load({ trustedProject: true, sessionJson: session ? J(session) : null });
  return { f, res, cfg: res.config };
}

describe("test_foreman_config_searchable.SearchableTest", () => {
  test("test_builder_default_moves_the_move_and_copy_tools_to_searchable", () => {
    const { cfg } = load();
    const roles = P(cfg).roles;
    assert.deepEqual(roles.builder.searchable, ["foreman_move", "foreman_copy", "test_run"]);
    assert.ok(!roles.builder.tools.includes("foreman_move"));
    assert.deepEqual(roles.reviewer.searchable, ["test_run"]);
  });
  test("test_allowlist_is_tools_plus_searchable", () => {
    // resolve_role part (the generate_subagents assertions are step 10)
    const { cfg } = load();
    assert.ok((resolveRole(cfg, "builder", "p1").get("tools") as V[]).includes("foreman_move"));
  });
  test("test_searchable_goes_through_the_denied_tool_filter", () => {
    const { cfg } = load({ roles: { explorer: { searchable: ["example_tool", "intercom", "pr_create"] } } });
    const tools = resolveRole(cfg, "explorer", "p1").get("tools") as V[];
    assert.ok(tools.includes("example_tool"));
    assert.ok(!tools.includes("intercom"));
    assert.ok(!tools.includes("pr_create"));
  });
  test("test_project_can_narrow_searchable_not_widen", () => {
    const { res } = load(undefined, { roles: { builder: { searchable: ["foreman_copy", "example_tool"] } } });
    assert.deepEqual(P(res.config).roles.builder.searchable, ["foreman_copy"]);
    assert.ok(res.warnings.some((w) => w.includes("roles.builder.searchable") && w.includes("example_tool")));
  });
  test("test_session_can_narrow_searchable_not_widen", () => {
    const { res } = load(undefined, undefined, { roles: { builder: { searchable: ["foreman_move", "example_tool"] } } });
    assert.deepEqual(P(res.config).roles.builder.searchable, ["foreman_move"]);
  });
  test("test_project_cannot_add_searchable_to_a_role_without_it", () => {
    let { res } = load(undefined, { roles: { explorer: { searchable: ["example_tool"] } } });
    assert.ok(!("searchable" in P(res.config).roles.explorer));
    ({ res } = load(undefined, { roles: { reviewer: { searchable: ["example_tool"] } } }));
    assert.deepEqual(P(res.config).roles.reviewer.searchable, []);
  });
  test("test_project_cannot_move_a_tool_into_searchable_from_tools", () => {
    const { res } = load(undefined, { roles: { builder: { searchable: ["bash"] } } });
    assert.deepEqual(P(res.config).roles.builder.searchable, []);
  });
  test("test_a_tool_dropped_from_tools_cannot_return_through_searchable", () => {
    // load_config part (the generate_subagents allowlist assertion is step 10); the resolve_role allowlist is the 08 twin of it
    const user = { roles: { builder: { tools: ["read", "bash", "example_tool"], searchable: ["example_tool", "foreman_copy"] } } };
    const { res } = load(user, { roles: { builder: { tools: ["read", "bash"] } } });
    assert.deepEqual(P(res.config).roles.builder.tools, ["read", "bash"]);
    assert.deepEqual(P(res.config).roles.builder.searchable, ["foreman_copy"]);
    assert.ok(!(resolveRole(res.config, "builder", "p1").get("tools") as V[]).includes("example_tool"));
  });
  test("test_skills_defaults", () => {
    const { cfg } = load();
    assert.deepEqual(P(cfg).skills.visible, []);
    assert.deepEqual(P(cfg).skills.hidden, ["pi-subagents", "pi-intercom", "council-mode", "skill-authoring"]);
  });
  test("test_project_may_add_to_skills_hidden_but_not_remove", () => {
    let { res } = load(undefined, { skills: { hidden: ["example-domain-skill"] } });
    let hidden = P(res.config).skills.hidden as string[];
    assert.equal(hidden[hidden.length - 1], "example-domain-skill");
    assert.ok(hidden.includes("skill-authoring"));
    ({ res } = load(undefined, { skills: { hidden: [] } }));
    hidden = P(res.config).skills.hidden;
    assert.ok(hidden.includes("skill-authoring"));
  });
  test("test_project_and_session_may_not_set_skills_visible", () => {
    let { res } = load(undefined, { skills: { visible: ["example-domain-skill"] } });
    assert.deepEqual(P(res.config).skills.visible, []);
    assert.ok(res.warnings.some((w) => w.includes("skills.visible")));
    ({ res } = load(undefined, undefined, { skills: { visible: ["example-domain-skill"] } }));
    assert.deepEqual(P(res.config).skills.visible, []);
  });
  test("test_user_sets_both_skill_lists", () => {
    const { cfg } = load({ skills: { visible: ["a-*"], hidden: [] } });
    assert.deepEqual(P(cfg).skills, { visible: ["a-*"], hidden: [] });
  });
});
