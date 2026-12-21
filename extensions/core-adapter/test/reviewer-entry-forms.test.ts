import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { classifierTarget } from "../classifier.ts";
import type { Json } from "../config.ts";
import { resolveAll, resolveRole } from "../configload.ts";
import { firstRunNotice } from "../firstrun.ts";
import { launchModel } from "../launchmodel.ts";
import { familyWarnings, mappedModels, modelGaps } from "../modelcheck.ts";
import { allowedExplicitModels, topRoleEntry } from "../ranks.ts";
import { autoReviewTarget } from "../review.ts";
import { pickReviewer, reviewerModels } from "../reviewerpick.ts";
import { fx, plain } from "./_configtwin.ts";
import { launch, setup } from "./_hsrig.ts";

const forms = JSON.parse(readFileSync(new URL("../../../tests/fixtures/reviewer-entry-forms.json", import.meta.url), "utf8")) as {
  name: string; ref: string; base: string; level?: string;
}[];

for (const { name, ref, base, level } of forms) {
  const rung = level ? `${base}:${level}` : base;
  for (const [shape, model, expected] of [
    ["scalar", ref, rung], ["one", [ref], [rung]], ["two", ["p/control", ref], ["p/control", rung]],
  ] as const) {
    test(`reviewer entry ${name}/${shape}`, async (t) => {
      const roles = { reviewer: { model: typeof model === "string" ? model : [...model] } };
      const ranks = [{ match: "foreman", tier: 0 }, { match: base.replace(/id$/, "i?"), tier: 1 }];
      const cfg = { providers: { p: { roles, ranks } } };
      const f = fx();
      f.l2(cfg);
      const result = f.load();
      assert.deepEqual(result.errors, []);
      const r = plain(resolveRole(result.config, "reviewer", "p")) as Json;
      const resolved = { reviewer: r, explorer: { model: "p/explorer" } };
      const registry = {
        find: (p: string, id: string) => `${p}/${id}` === base ? { cost: { input: 1 } } : undefined,
        complete: () => Promise.resolve({}),
      };
      await t.test("config role resolves canonical references without changing input or shape", () => {
        assert.deepEqual(r.model, expected);
        assert.deepEqual((plain(resolveAll(result.config, "p")) as typeof resolved).reviewer.model, expected);
        assert.deepEqual((plain(result.config) as typeof cfg).providers.p.roles.reviewer.model, model);
      });
      await t.test("startup presence and doctor inventory", () => {
        assert.equal(firstRunNotice({ mode: "tui", isChild: false, config: cfg, presets: [] }), null);
        assert.deepEqual(mappedModels(cfg, "p").map(({ provider, id }) => `${provider}/${id}`), shape === "two" ? ["p/control", base] : [base]);
        assert.deepEqual(modelGaps(cfg, "p", registry), shape === "two" ? ["model p/control (providers.p.roles.reviewer) is not in the model registry"] : []);
      });
      await t.test("picker and scalar launch use the same qualified model", () => {
        const pick = pickReviewer(reviewerModels(r.model), "p/control", null);
        assert.equal(pick?.model, rung);
        assert.equal(launchModel("reviewer", { reviewer: { ...r, model: pick?.model } }, undefined, undefined)?.model, rung);
      });
      await t.test("top rank and allowed-model hints see the qualified reference", () => {
        const top = topRoleEntry(cfg, resolved);
        assert.equal(launchModel("explorer", resolved, "top", undefined, { top })?.model, rung);
        assert.ok(allowedExplicitModels(cfg, "p/foreman", "builder", reviewerModels(r.model)).includes(base));
      });
      await t.test("automatic judge finds the bare model id on the right provider", () => {
        assert.equal(autoReviewTarget(cfg, "p", registry)?.modelId, "id");
        const judge = classifierTarget(cfg, "p", registry);
        assert.equal(judge && `${judge.provider}/${judge.modelId}`, base);
      });
    });
  }
}

test("reviewer launch and trace qualify a bare fallback entry on the map provider", async (t) => {
  const { w, a } = await setup(t, {
    cfg: { providers: {
      fake: { fallback: { provider: "q" }, review: { model: "fake/review" } },
      q: { roles: { reviewer: { model: ["foreman", " id:high "] } } },
    } },
  });
  const review = await launch(a, "reviewer", "check findings");
  assert.equal(review.blocked, null);
  assert.equal(review.input.model, "q/id:high");
  const pick = (await w.traceEvents()).find((e) => e.event === "reviewer_pick");
  assert.equal(pick?.model, "q/id");
  assert.equal(pick.skipped, "foreman");
});

test("reviewer family is identified from the model id, not its provider name", () => {
  const registry = { find: () => ({}), getAvailable: () => [{ provider: "anthropic", id: "gemini" }] };
  for (const model of ["gpt-id", "anthropic/gpt-id", " anthropic/gpt-id:high "]) {
    const roles = { reviewer: { model }, builder: { model: "gpt-builder" } };
    assert.match(familyWarnings(roles, "anthropic", registry)[0] ?? "", /share the model family gpt/);
  }
});
