import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveRole } from "../configload.ts";
import { mappedLaunchModel } from "../launchmodel.ts";
import { mappedModels } from "../modelcheck.ts";
import { listOf, strongEntries } from "../modellist.ts";
import { autoReviewTarget } from "../review.ts";
import { roleModelBlock } from "../roles.ts";
import { fx, J, plain } from "./_configtwin.ts";

type Json = Record<string, unknown>;
const refs = ["p/a:low", "p/b", "p/c:max"];
const mapping = (role: string, model: unknown) => ({ providers: { p: { roles: { [role]: { model, thinking: "high" } } } } });
const replacement = 'write "model": ["<everyday>:<level>", "<strongest>:<level>"]';

for (const role of ["builder", "explorer", "custom"]) {
  test(`${role} entries keep order, suffix precedence and levels before and after caps`, () => {
    const f = fx();
    f.l2({ ...mapping(role, refs), roles: { custom: {} }, maxThinking: "medium", childMaxThinking: "minimal" });
    const result = f.load();
    assert.deepEqual(result.errors, []);
    const resolved = plain(resolveRole(result.config, role, "p")) as Json;
    assert.equal(resolved.model, "p/a");
    assert.deepEqual(resolved.entries, [
      { model: "p/a", level: "low", thinking: "minimal" },
      { model: "p/b", level: "high", thinking: "minimal" },
      { model: "p/c", level: "max", thinking: "minimal" },
    ]);
    const ranks = new Map([["p", [{ match: "*", tier: 0 }]]]);
    assert.deepEqual(strongEntries(listOf(resolved), ranks).map((e) => e.model), ["p/c"]);
    assert.equal(mappedLaunchModel(role, { [role]: { entries: (resolved.entries as unknown[]).slice(-1) } }, "medium", undefined), "p/c:minimal");
  });
}

test("blank or empty models and lists on main-session roles are invalid", () => {
  for (const [role, model] of [["foreman", ["p/a"]], ["session-foreman", ["p/a"]], ["builder", []], ["builder", ["p/a", " "]], ["custom", ""], ["explorer", " "]] as const) {
    const f = fx();
    f.l2(mapping(role, model));
    const result = f.load();
    assert.ok(result.errors.some((s) => s.startsWith(`providers.p.roles.${role}.model:`)), `${role}: ${JSON.stringify(model)}`);
    assert.throws(() => resolveRole(result.config, role, "p"));
  }
});

test("model refs require an id and reject interior whitespace and controls in both config forms", () => {
  const f = fx();
  const invalid = [":high", "fake/", "fake/:high", "/x", "fake/two words", "fa ke/id", "fake/a :high", "fake/a\u00a0b", "fake/a\u2028b", "fake/a\u0085b", "fake/a\u0001b", "fake/a\u202eb", "\ufefffake/x", "fake/x\n"];
  for (const role of ["builder", "reviewer"]) for (const ref of invalid) for (const value of [ref, ["fake/valid", ref]]) {
    const spec = mapping(role, value);
    f.l2(spec);
    const { config, errors } = f.load();
    const key = `providers.p.roles.${role}.model`;
    const issue = errors.find((message) => message.startsWith(`${key}:`));
    assert.ok(issue, `${role}: ${JSON.stringify(value)}`);
    assert.doesNotMatch(issue, /[\p{Cc}\p{Cf}\u2028\u2029]/u);
    assert.throws(() => resolveRole(config, role, "p"), { message: `${key} is invalid` });
  }
  f.l2({ providers: { p: { fallback: { provider: "q" } }, q: { roles: { builder: { model: "fake/:high" } } } } });
  const fallback = f.load();
  assert.ok(fallback.errors.some((s) => s.startsWith("providers.q.roles.builder.model:")));
  assert.throws(() => resolveRole(fallback.config, "builder", "p"), { message: "providers.q.roles.builder.model is invalid" });
  for (const role of ["builder", "reviewer"]) for (const value of [" \u00a0fake/x:high\u2003 ", [" \u00a0fake/x:high\u2003 "]]) {
    f.l2(mapping(role, value));
    const { config, errors } = f.load();
    assert.deepEqual(errors, []);
    const expected = role === "builder" ? "fake/x" : Array.isArray(value) ? ["fake/x:high"] : "fake/x:high";
    assert.deepEqual(plain(resolveRole(config, role, "p").get("model")), expected);
  }
});

test("only owner layers set custom role model, thinking and source fallback", () => {
  const f = fx();
  f.l2({ roles: { custom: {} }, providers: { p: { fallback: { provider: "q" } }, q: { roles: { custom: { model: ["q/a", "q/b:xhigh"], thinking: "max" } } } } });
  const layer = { maxThinking: "high", childMaxThinking: "low", providers: { p: { fallback: { provider: "bad" }, roles: { custom: { model: "bad/model" } } }, q: { roles: { custom: { thinking: "off" } } } } };
  f.proj(layer);
  const result = f.load({ trustedProject: true, sessionJson: J(layer) });
  for (const from of ["project", "session"]) for (const key of ["p.fallback", "p.roles.custom.model", "q.roles.custom.thinking"]) {
    assert.ok(result.warnings.some((w) => w.startsWith(`${from} providers.${key} ignored:`)), `${from} ${key}`);
  }
  assert.deepEqual(plain(resolveRole(result.config, "custom", "p").get("entries")!), [
    { model: "q/a", level: "max", thinking: "low" }, { model: "q/b", level: "xhigh", thinking: "low" },
  ]);
});

test("removed strong warns with replacement and only a trusted string source is outdated", () => {
  const f = fx();
  f.l2({ providers: { p: { fallback: { provider: "q" } }, q: { roles: { builder: { model: "q/a", strong: { model: "q/old" } }, explorer: { model: ["q/a"], strong: {} } } } } });
  f.proj({ providers: { q: { roles: { builder: { strong: {} } } } } });
  const result = f.load({ trustedProject: true, sessionJson: J({ providers: { q: { roles: { builder: { strong: {} } } } } }) });
  assert.deepEqual(result.warnings.filter((w) => w.includes(".roles.builder.strong")),
    ["L2", "project", "session"].map((s) => `${s} providers.q.roles.builder.strong removed; ${replacement}`));
  const builder = resolveRole(result.config, "builder", "p");
  assert.equal(builder.get("model"), "q/a");
  assert.equal(builder.get("modelListOutdated"), true);
  assert.equal(builder.has("strong"), false);
  assert.equal(resolveRole(result.config, "explorer", "p").has("modelListOutdated"), false);
});

test("automatic permission review picks the cheapest list entry, not the removed strong key", () => {
  const registry = {
    find: (_provider: string, id: string) => ({ cost: { input: id === "old" ? 0 : id === "b" ? 1 : 2 } }),
    complete: async () => ({ content: [] }),
  };
  const raw = { providers: { p: { roles: { builder: { model: refs, strong: { model: "p/old" } } } } } };
  assert.equal(autoReviewTarget(raw, "p", registry)?.modelId, "b");
});

test("raw model checks enumerate mapped entries and refuse unusable lists", () => {
  assert.deepEqual(mappedModels(mapping("builder", refs), "p").map((m) => m.id), ["a", "b", "c"]);
  const block = (entries: string[]) => roleModelBlock({ agent: "builder" }, { source: "cli", provider: "p", roles: { builder: { model: entries[0], entries: entries.map((model) => ({ model })) } } });
  assert.equal(block(refs), undefined);
  assert.match(block(["p/a", " "]) ?? "", /has no model/);
});
