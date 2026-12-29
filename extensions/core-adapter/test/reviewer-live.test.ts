import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { build, launch, setup, type Rig } from "./_hsrig.ts";
import { SUPERVISOR_REQUEST_TYPE } from "../supervisor.ts";
import { patientSpawner } from "./_light-spawner.ts";
import { OpenPrsRefresher } from "../openprs.ts";

const roles = (p: string, model: unknown) => ({
  review: { model: `${p}/review` },
  roles: { foreman: { model: `${p}/foreman` }, reviewer: { model }, builder: { model: `${p}/builder` } },
});
const config = (a: unknown = ["fake/original"], b: unknown = ["other/backup"]) => ({ providers: { fake: roles("fake", a), other: roles("other", b) } });
const reviewing = new AsyncLocalStorage<true>();
async function fixture(t: Parameters<typeof setup>[0], initial = config(), afterRead?: (file: string, provider: string) => void | Promise<void>) {
  const spawn = patientSpawner();
  let loads = 0;
  const { a, root } = await setup(t, {
    cfg: { radar: { openPrs: { enabled: false } }, ...initial },
    ceremony: { highStakes: {}, reviewPerRevision: false },
    world: { spawner: async (...args: Parameters<typeof spawn>) => {
      const argv = args[1];
      const merged = argv.some((s) => s.endsWith("foreman_config.py")) && argv.includes("merged");
      if (merged && reviewing.getStore()) loads++;
      const result = await spawn(...args);
      if (merged) await afterRead?.(path.join(argv[argv.indexOf("--agent-dir") + 1], "foreman.json"), argv[argv.indexOf("--provider") + 1]);
      return result;
    } },
  });
  const file = path.join(root, "agent", "foreman.json");
  const base = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  let revision = 0;
  const write = (value: { providers: unknown }) => fs.writeFileSync(file, JSON.stringify({ ...base, ...value }) + " ".repeat(++revision));
  const broken = () => fs.writeFileSync(file, "{" + " ".repeat(++revision));
  const fatal = () => write({ providers: { ...initial.providers, fake: { ...initial.providers.fake, roles: { ...initial.providers.fake.roles, reviewer: ["fake/not-a-role-object"] } } } });
  return { a, file, loads: () => loads, write, broken, fatal };
}
const review = (a: Rig) => reviewing.run(true, () => launch(a, "reviewer", "Review the changes"));
const model = async (a: Rig, expected: string) => {
  const r = await review(a);
  assert.equal(r.blocked, null);
  assert.equal(r.input.model, expected);
  return r;
};
const receipt = async (a: Rig, extra: Record<string, unknown> = {}) => {
  const r = await reviewing.run(true, () => a.call("subagent", { agent: "reviewer", task: "Review the changes", ...extra }));
  assert.equal(r.block, undefined);
  return r.note;
};

test("launch reloads just reviewer even across a PR tick; unchanged fingerprint makes no reviewer reload; resume checks removal", async (t) => {
  let prTick: (() => ReturnType<OpenPrsRefresher["tick"]>) | undefined;
  t.mock.method(OpenPrsRefresher.prototype, "start", function (this: OpenPrsRefresher) { prTick = () => this.tick(); });
  // Hold the reviewer result until the PR refresher has also read the edited file.
  let tickOnRead = false;
  let otherLoads = 0;
  const { a, write, loads } = await fixture(t, config(), async () => {
    if (!reviewing.getStore()) { otherLoads++; return; }
    if (!tickOnRead) return;
    tickOnRead = false;
    assert.ok(prTick);
    const before = otherLoads;
    assert.equal(await reviewing.exit(prTick), "off");
    assert.equal(otherLoads, before + 1);
  });
  const first = await model(a, "fake/original");
  const baseLoads = loads();
  await model(a, "fake/original");
  assert.equal(loads(), baseLoads);
  const next = config(["fake/replacement:low"]);
  next.providers.fake.roles.builder.model = "fake/new-builder";
  write(next);
  tickOnRead = true;
  await model(a, "fake/replacement:low");
  assert.equal(tickOnRead, false);
  assert.equal(loads(), baseLoads + 1);
  assert.equal((await launch(a, "builder", "Build the changes")).input.model, "fake/builder");
  assert.match((await launch(a, "reviewer", "Continue", { action: "resume", id: `run-${first.id}` })).blocked ?? "", /not in the current reviewer list/);
});

for (const when of ["startup", "first provider switch", "return provider switch"]) {
  test(`the next review sees an edit saved during ${when}`, async (t) => {
    let editProvider: "fake" | "other" | undefined = when === "startup" ? "fake" : undefined;
    const { a, file, loads } = await fixture(t, config(["fake/before"], ["other/before"]), (file, provider) => {
      if (provider !== editProvider) return;
      editProvider = undefined;
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as ReturnType<typeof config>;
      saved.providers[provider].roles.reviewer.model = [`${provider}/changed`];
      fs.writeFileSync(file, JSON.stringify(saved));
    });
    if (when !== "startup") {
      await model(a, "fake/before");
      a.ctx.model.provider = "other";
      if (when === "return provider switch") {
        await model(a, "other/before");
        a.ctx.model.provider = "fake";
      }
      editProvider = when === "return provider switch" ? "fake" : "other";
      await model(a, `${editProvider}/before`);
    }
    const provider = a.ctx.model.provider;
    assert.equal(editProvider, undefined);
    assert.ok(fs.readFileSync(file, "utf8").includes(`${provider}/changed`));
    await model(a, `${provider}/changed`);
    const afterEdit = loads();
    await model(a, `${provider}/changed`);
    assert.equal(loads(), afterEdit);
  });
}

for (const form of ["absolute", "linked with ../", "relative"]) {
  test(`the next review uses a saved overlay list (${form})`, async (t) => {
    const win = process.platform === "win32";
    const linked = form === "linked with ../";
    let file: string;
    const save = (model: string) => fs.writeFileSync(file, JSON.stringify({ providers: { fake: { roles: { reviewer: { model: [model] } } } } }));
    const { a } = await setup(t, {
      cfg: { radar: { openPrs: { enabled: false } }, providers: { fake: { roles: { foreman: { model: "fake/foreman" }, builder: { model: "fake/builder" } } } } },
      ceremony: { highStakes: {}, reviewPerRevision: false },
      before(project) {
        const installed = path.resolve(project, "../agent/npm/node_modules/team");
        const pkg = linked ? path.resolve(project, "../local/team") : installed;
        fs.mkdirSync(pkg, { recursive: true });
        if (linked) {
          fs.mkdirSync(path.dirname(installed), { recursive: true });
          fs.symlinkSync(pkg, installed, win ? "junction" : "dir");
        }
        // Windows handles .. before following the directory link; POSIX handles it after.
        file = path.join(linked ? path.dirname(win ? installed : pkg) : pkg, "overlay.json");
        const config = linked ? "../overlay.json" : form === "absolute" ? file : "overlay.json";
        fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "team", pi: { foreman: { config } } }));
        save("fake/before");
      },
    });
    await model(a, "fake/before");
    save("fake/after-save");
    await model(a, "fake/after-save");
  });
}

test("broken file retains the accepted reviewer and adds one receipt note, including when a rejected load is retried", async (t) => {
  const { a, broken, loads } = await fixture(t);
  broken();
  const before = loads();
  assert.match(await receipt(a), /reviewer.*(last good|last accepted)/i);
  assert.doesNotMatch(await receipt(a), /reviewer.*(last good|last accepted)/i);
  await model(a, "fake/original");
  assert.ok(loads() >= before + 2);
});

test("repairing a startup config error allows the list; returning to that error retains the repaired list", async (t) => {
  const { a, write } = await fixture(t, config([]));
  assert.match((await review(a)).blocked ?? "", /no model/);
  write(config(["fake/fixed"]));
  await model(a, "fake/fixed");
  write(config([]));
  await model(a, "fake/fixed");
});

test("first provider switch with a rejected config uses readable layers and returning preserves the first provider's last good list", async (t) => {
  const { a, write } = await fixture(t);
  write(config([], ["other/still-readable"]));
  a.ctx.model.provider = "other";
  assert.match(await receipt(a), /reviewer.*readable/i);
  await model(a, "other/still-readable");
  a.ctx.model.provider = "fake";
  await model(a, "fake/original");
  a.ctx.model.provider = "other";
  write(config(["fake/repaired"], ["other/repaired"]));
  await model(a, "other/repaired");
  a.ctx.model.provider = "fake";
  await model(a, "fake/repaired");
});

test("unparsable CLI output keeps the live list in place, but a provider switch fails closed even with a cached list", async (t) => {
  const { a, fatal, write } = await fixture(t);
  fatal();
  await model(a, "fake/original");
  write(config());
  a.ctx.model.provider = "other";
  await model(a, "other/backup");
  fatal();
  a.ctx.model.provider = "fake";
  assert.match((await review(a)).blocked ?? "", /the config could not be loaded/);
  write(config(["fake/repaired"]));
  await model(a, "fake/repaired");
});

test("provider changes without file changes select each provider's live list, including after an earlier reload", async (t) => {
  const { a, write } = await fixture(t);
  a.ctx.model.provider = "other";
  await model(a, "other/backup");
  a.ctx.model.provider = "fake";
  write(config(["fake/fresh"], ["other/fresh"]));
  await model(a, "fake/fresh");
  a.ctx.model.provider = "other";
  await model(a, "other/fresh");
  a.ctx.model.provider = "fake";
  await model(a, "fake/fresh");
});

test("reviewer reload does not change the explorer list or session tool scopes", async (t) => {
  const cfg = (reviewer: string, tools: string[]) => ({ ...config(reviewer), steward: { enabled: true }, roles: { builder: { tools } },
    providers: { ...config(reviewer).providers, fake: { ...roles("fake", reviewer),
      ranks: [{ match: "original", tier: 0 }, { match: "new", tier: 0 }, { match: "*", tier: 1 }],
      roles: { ...roles("fake", reviewer).roles, explorer: { model: ["fake/explorer", "fake/original"] } },
    } }, ladder: { childPolicy: "any" } });
  const { a, write } = await fixture(t, cfg("fake/original", ["read"]));
  await a.command("foreman", "steward on");
  write(cfg("fake/new", ["read", "bash"]));
  await model(a, "fake/new");
  const top = await launch(a, "explorer", "Read the change", { model: "fake/original", reason: "steward pass" });
  assert.equal(top.blocked, null);
  assert.equal(top.input.model, "fake/original");
  const builder = await launch(a, "builder", "Build the changes");
  assert.equal(builder.blocked, null);
  await a.fire("message_end", { message: { role: "custom", customType: SUPERVISOR_REQUEST_TYPE,
    details: { requestId: "request", runId: `run-${builder.id}`, agent: "builder" } } });
  assert.match((await a.checkCall("bash", { command: "pwd" }))?.reason ?? "", /not in the builder role's tools/);
});

test("high-stakes uses the live list after the normal PASS", async (t) => {
  const { a, write } = await fixture(t);
  await build(a);
  write(config(["fake/new-high-stakes"]));
  const r = await launch(a, "reviewer", "[high-stakes] Review the changes");
  assert.equal(r.blocked, null);
  assert.equal(r.input.model, "fake/new-high-stakes");
});

test("a valid edit removing the reviewer takes effect and asks for no restart", async (t) => {
  const { a, write } = await fixture(t);
  // The field is absent, not a malformed empty list.
  const next = config();
  next.providers.fake.roles.reviewer.model = undefined;
  write(next);
  const { blocked } = await review(a);
  assert.match(blocked ?? "", /no model/);
  assert.doesNotMatch(blocked ?? "", /restart/);
});
