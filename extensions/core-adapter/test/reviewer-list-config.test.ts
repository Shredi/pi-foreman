import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveRole } from "../configload.ts";
import { fx, J, plain } from "./_configtwin.ts";

const roles = (role: string, model: unknown) => ({ providers: { p: { roles: { [role]: { model } } } } });

for (const model of ["p/a", ["p/a", "p/b"]]) {
  test(`reviewer config resolves ${JSON.stringify(model)}`, () => {
    const f = fx();
    f.l2(roles("reviewer", model));
    const result = f.load();
    assert.deepEqual(result.errors, []);
    assert.deepEqual(plain(resolveRole(result.config, "reviewer", "p").get("model")!), model);
  });
}

for (const [role, model] of [["reviewer", []], ["reviewer", ["a", ""]], ["reviewer", ["a", 1]], ["foreman", ["a"]], ["session-foreman", ["a"]]] as const) {
  test(`invalid ${role} model ${JSON.stringify(model)} is rejected in both owner layers`, () => {
    const f = fx();
    for (const session of [false, true]) {
      f.l2(session ? roles("reviewer", "p/initial") : roles(role, model));
      const result = f.load(session ? { sessionJson: J(roles(role, model)) } : {});
      assert.match(result.errors.join("\n"), new RegExp(`providers\\.p\\.roles\\.${role}\\.model`));
    }
  });
}

test("reviewer ignores project model and fallback but accepts session overrides", () => {
  const f = fx();
  f.l2({ providers: { p: { fallback: { provider: "q" } }, q: { roles: { reviewer: { model: ["q/a", "q/b"] }, builder: { model: "q/build" } } }, r: { roles: { reviewer: { model: "r/c" }, builder: { model: "r/b" } } } } });
  f.proj({ providers: { p: { fallback: { provider: "r" }, roles: { reviewer: { model: "p/project" } } } } });
  const result = f.load({ trustedProject: true });
  assert.match(result.warnings.join("\n"), /project providers\.p\.roles\.reviewer\.model ignored/);
  assert.deepEqual(plain(resolveRole(result.config, "reviewer", "p").get("model")!), ["q/a", "q/b"]);
  assert.equal(resolveRole(result.config, "builder", "p").get("model"), "q/build");
  assert.deepEqual(plain(resolveRole(f.load({ trustedProject: true, sessionJson: J(roles("reviewer", ["p/session"])) }).config, "reviewer", "p").get("model")!), ["p/session"]);
});

test("removed reviewer settings warn once by key", () => {
  const f = fx();
  f.l2({ providers: { p: { roles: { reviewer: { strong: { model: "p/a" } } } } }, ladder: { reviewerClimb: { securityRung: "p/a" } }, ceremony: { reviewModel: "p/a", highStakes: { model: "p/a" }, reviewByOccasion: { item: { model: "p/a", thinking: "high" } } } });
  const result = f.load();
  for (const key of ["providers.p.roles.reviewer.strong", "ladder.reviewerClimb", "ladder.reviewerClimb.securityRung", "ceremony.reviewModel", "ceremony.highStakes.model", "ceremony.reviewByOccasion.item.model"]) {
    assert.equal(result.warnings.filter((w) => w.split(/[: ]+/).includes(key)).length, 1, key);
  }
  assert.deepEqual(result.errors, []);
});
