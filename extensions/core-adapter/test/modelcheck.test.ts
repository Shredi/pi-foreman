// Model map check (modelcheck.ts): the foreman idle rung is listed with the other rungs, labelled `.idle`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAll } from "../configload.ts";
import { familyWarnings, mappedModels, modelGaps } from "../modelcheck.ts";
import { fx, plain } from "./_configtwin.ts";

const config = {
  providers: {
    p: { roles: { foreman: { model: "p/big", idle: { model: "q/cheap", thinking: "low" } }, builder: { model: "p/b", idle: { model: "p/ignored" } } } },
  },
};

test("mappedModels lists the foreman idle rung, resolved in its own provider; other roles' idle is ignored", () => {
  const idle = mappedModels(config, "p").filter((m) => m.strength === "idle");
  assert.deepEqual(idle, [{ role: "foreman", strength: "idle", mapProvider: "p", provider: "q", id: "cheap" }]);
});

test("an idle rung missing from the registry, or on a provider without auth, is a gap labelled .idle", () => {
  const registry = { find: (p: string, id: string) => (p === "q" ? undefined : { provider: p, id }), getProviderAuthStatus: (p: string) => ({ configured: p !== "q" }) };
  const gaps = modelGaps(config, "p", registry);
  assert.ok(gaps.includes("model q/cheap (providers.p.roles.foreman.idle) is not in the model registry"), gaps.join("\n"));
  assert.ok(gaps.includes("no auth for provider q, which the map for p uses"));
});

test("same-family warning is unchanged for a single-entry reviewer list", () => {
  const f = fx();
  const registry = { find: () => ({}), getAvailable: () => [{ provider: "p", id: "claude-a" }, { provider: "p", id: "gpt-5" }] };
  const warnings = (model: string | string[]) => {
    f.l2({ providers: { p: { roles: { builder: { model: "p/claude-a" }, reviewer: { model } } } } });
    const result = f.load();
    assert.deepEqual(result.errors, []);
    const roles = plain(resolveAll(result.config, "p")) as Record<string, Record<string, unknown>>;
    return familyWarnings(roles, "p", registry);
  };
  const scalar = warnings("p/claude-c");
  assert.equal(scalar.length, 1);
  assert.deepEqual(warnings(["p/claude-c"]), scalar);
});

test("same-family warning also sees a later reviewer model", () => {
  const roles = { builder: { model: "p/claude-a" }, reviewer: { model: ["p/gpt-5", "p/claude-c"] } };
  const registry = { find: () => ({}), getAvailable: () => [{ provider: "p", id: "gpt-5" }] };
  const warnings = familyWarnings(roles, "p", registry);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /the reviewer \(p\/claude-c\)/);
});
