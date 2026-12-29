import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { resolveRole } from "../configload.ts";
import { configLines } from "../doctorlines.ts";
import { fx, J, plain } from "./_configtwin.ts";

const legacy = {
  ladder: { childPolicy: "below", rolePolicy: { builder: "below" }, equalOnStrongRisk: true,
    sizing: { enabled: false, strongRisks: [], topRisks: [], topRung: "p/a" }, research: { factCriticalRung: "p/a" }, strongOnRevision: false },
  roles: { builder: { strongOnRevision: false } }, providers: { p: { strongOnRevision: false, roles: { builder: { strong: { model: "p/a" } } } } },
};

test("D10/D12: each removed path warns once in every config layer", () => {
  const f = fx();
  f.l2(legacy);
  f.proj(legacy);
  const overlay = f.write(path.join(f.tmp, "overlay.json"), J(legacy));
  const { config, errors, warnings } = f.load({ trustedProject: true, l3Paths: [overlay], sessionJson: J(legacy) });
  assert.deepEqual(errors, []);
  const rank = "; a model that is not on the list needs a `reason` and must rank below the foreman";
  const paths = ["childPolicy", "rolePolicy", "equalOnStrongRisk"].map((k) => [`ladder.${k}`, rank]);
  paths.push(["ladder.strongOnRevision", ""], ["providers.p.roles.builder.strong", '; write "model": ["<everyday>:<level>", "<strongest>:<level>"]']);
  for (const k of Object.keys(legacy.ladder.sizing)) paths.push([`ladder.sizing.${k}`, "; put the model for risky work last"]);
  paths.push(["ladder.research.factCriticalRung", "; tag [research]"], ["providers.p.strongOnRevision", ""], ["roles.builder.strongOnRevision", ""]);
  const doctor = configLines({ source: "cli", config: {}, roles: {}, safetyFallback: false, errors, warnings }).join("\n");
  for (const layer of ["L3:overlay.json", "L2", "project", "session"]) for (const [k, suffix] of paths) {
    const want = `${layer} ${k} removed${suffix}`;
    assert.deepEqual(warnings.filter((w) => w.startsWith(`${layer} ${k} `)), [want]);
    assert.equal(doctor.split(want).length, 2, want);
  }
  const cfg = plain(config) as typeof legacy;
  for (const k of Object.keys(legacy.ladder)) assert.ok(!Object.hasOwn(cfg.ladder, k), k);
  assert.ok(!Object.hasOwn(cfg.roles.builder, "strongOnRevision"));
  assert.ok(!Object.hasOwn(cfg.providers.p, "strongOnRevision"));
});

test("D10: doctor still prints each removal warning when another key is invalid", () => {
  const f = fx();
  f.l2({ ladder: { childPolicy: "below" }, maxThinking: "invalid" });
  const { errors, warnings } = f.load();
  assert.ok(errors.length > 0);
  const lines = configLines({ source: "cli", config: {}, roles: {}, safetyFallback: false, errors, warnings });
  const warning = "L2 ladder.childPolicy removed; a model that is not on the list needs a `reason` and must rank below the foreman";
  assert.equal(lines.join("\n").split(warning).length, 2);
});

test("D14: outdated role provenance is the owner provider, including a conflicting project fallback", () => {
  const f = fx();
  f.l2({ providers: { p: { fallback: { provider: "q" } }, q: { roles: { builder: { model: "q/a:high", strong: { model: "q/old" } } } }, r: { roles: { builder: { model: ["r/a"] } } } } });
  f.proj({ providers: { p: { fallback: { provider: "r" } } } });
  const { config } = f.load({ trustedProject: true });
  for (const provider of ["q", "p"]) {
    const b = resolveRole(config, "builder", provider);
    assert.equal(b.get("modelListOutdated"), true);
    assert.equal(b.get("modelListOutdatedProvider"), "q");
    assert.equal(b.has("strong"), false);
  }
  assert.equal(resolveRole(config, "builder", "r").has("modelListOutdatedProvider"), false);
});
