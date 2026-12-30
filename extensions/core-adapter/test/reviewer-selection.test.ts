import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveSubagentLaunchContract } from "pi-subagents/preflight";
import { outageCategory } from "../judgeoutage.ts";
import { REVIEWER_POLICY_BLOCK_LINE, launchWaitText, runEndOf } from "../launchwait.ts";
import { ReviewerLaunches } from "../reviewerlaunch.ts";
import { modelLineOf, pickReviewer, reviewerModels } from "../reviewerpick.ts";
import { entryState, ReviewerSkips } from "../reviewerskip.ts";
import type { RoleResolution } from "../roles.ts";

const live = (model: string[]): RoleResolution => ({ source: "cli", provider: "fake", roles: { reviewer: { model } } });
const plan = (r: ReviewerLaunches, list: string[], catalog: string[], checkout = "c", foreman: string | null = null) => r.plan(live(list), checkout, foreman, null, null, {}, true, () => catalog.map((ref) => {
  const i = ref.indexOf("/");
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}));
const policy = (r: ReviewerLaunches, model = "openai/gpt-4o", entry = model, checkout = "c", id = entry) => r.skips.note(id, entry, { cause: "safety", checkout, model });

test("model line ignores versions, dates, provider and thinking but keeps model names and sizes", () => {
  for (const [a, b] of [
    ["bridge/claude-opus-5.5:high", "claude/claude-opus-5-6"], ["qwen3.8-max", "qwen4-max"],
    ["deepseek-v3", "deepseek-v3.2"], ["openai/gpt-4o-2024-08-06", "other/gpt-4o-2024-11-20:low"],
    ["x/vendor/name-3", "y/name-4"],
  ]) assert.equal(modelLineOf(a), modelLineOf(b), `${a} and ${b}`);
  for (const [a, b] of [["gpt-6.1-sol", "gpt-6-astra"], ["llm-20b", "llm-120b"], ["gpt-4o", "gpt-5"], ["123", "124"]]) assert.notEqual(modelLineOf(a), modelLineOf(b), `${a} and ${b}`);
  assert.equal(modelLineOf("provider/123:high"), "123");
  assert.equal(pickReviewer(["p/claude-opus-5.6", "p/claude-haiku-5.5"], "q/claude-opus-5.5", null)?.model, "p/claude-haiku-5.5");
});

test("OAuth expiry texts classify as login; provider safety lines distinguish reviewer and builder", () => {
  assert.equal(outageCategory("OAuth session expired and could not be refreshed"), "login");
  assert.equal(outageCategory("Your sign-in is no longer valid. Run /login to sign in again."), "login");
  assert.equal(outageCategory("Run /login again"), "login");
  const text = "This content was flagged for possible cybersecurity risk. For authorized use, see support.";
  const held = (role: string) => {
    const end = runEndOf({ runId: "r", agent: role, error: text });
    assert.equal(end?.policyBlock, true);
    return launchWaitText({ outcome: "done", runId: "r", role, ms: 1, maxSeconds: 30, end: end ?? undefined });
  };
  assert.ok(held("reviewer").includes(REVIEWER_POLICY_BLOCK_LINE));
  assert.doesNotMatch(held("builder"), /stopped for a usage-policy block/);
});

test("exact eligible entries rank before each other loose spelling or a router alias while any failure is noted", () => {
  const r = new ReviewerLaunches();
  policy(r);
  const exact = "another/backup";
  const catalog = ["openai/gpt-4o", "openai/gpt-6-luna", "openrouter/auto", exact];
  for (const loose of ["openai/GPT-4O-2024-11-20", "openrouter/auto-beta", "openai/gpt-6-luna-20261001", "openai/gpt_6_luna", "gpt-6-luna"]) {
    const picked = plan(r, [loose, exact], catalog)?.picked;
    assert.equal(picked?.model, exact);
    assert.equal(picked.reason, "different");
    assert.match(picked.notes.join(" "), /loose name/);
  }
  r.skips.note("codex-limit", "openai-codex/gpt-6-sol", { cause: "limit", provider: "openai-codex" });
  assert.equal(plan(r, ["openai_codex/gpt-6-sol", exact], [...catalog, "openai-codex/gpt-6-sol"])?.picked.model, exact);
  assert.equal(plan(new ReviewerLaunches(), ["openai/GPT-4O-2024-11-20", exact], catalog)?.picked.model, "openai/GPT-4O-2024-11-20");
});

test("thinking suffix is exact unless that provider's catalogue may resolve it as part of an id", () => {
  const r = new ReviewerLaunches();
  policy(r, "p/foo");
  const noted = r.skips.forCheckout("c");
  assert.deepEqual(entryState("p/foo:high", new Set(["p/foo", "q/foo:high"]), noted), { exact: true, skipped: "safety" });
  for (const m of ["p/foo", "p/foo:high"]) assert.equal(entryState(m, new Set(["p/foo", "p/FOO:high"]), noted).exact, false);
});

test("pick tries exact, loose, retry first failed, then first same-line; text skips survive mixed, empty or throwing catalogs", () => {
  const r = new ReviewerLaunches();
  const first = "openai/gpt-6-luna";
  const second = "openai/gpt_6_luna";
  const third = "openai_codex/gpt-6-sol";
  const catalog = [first, "openai-codex/gpt-6-sol"];
  const list = [first, second, third];
  r.skips.note("1", first, { cause: "limit", provider: "openai" });
  const two = plan(r, list, catalog)?.picked;
  assert.equal(two?.model, second);
  assert.equal(two.reason, "loose_entry");
  assert.match(two.notes.join(" "), /exact provider\/id.*gpt-6-luna.*usage limit/);
  r.skips.note("2", second, { cause: "login", provider: "openai" });
  assert.equal(plan(r, list, catalog)?.picked.model, third);
  assert.equal(plan(r, list, [])?.picked.model, third);
  assert.equal(r.plan(live(list), "c", null, null, null, {}, true, () => { throw new Error("Unavailable"); })?.picked.model, third);
  r.skips.note("3", third, { cause: "login", provider: "openai-codex" });
  const retry = plan(r, list, catalog)?.picked;
  assert.equal(retry?.model, first);
  assert.equal(retry.reason, "retry_failed");
  assert.match(retry.notes.join(" "), /usage limit.*Change the reviewer list or name another model/);
  assert.equal(plan(r, [first], catalog, "c", "any/gpt-6-luna-20261202")?.picked.reason, "first_entry");
  assert.equal(plan(r, [first, second, third], catalog, "c", "any/gpt-6-luna")?.picked.model, third, "different even if skipped outranks a same-line entry");
});

test("only loose names keep list order except for a spelling that just refused", () => {
  const r = new ReviewerLaunches();
  const first = "OPENAI/gpt_4o";
  const second = "gpt-4o";
  const third = "other_model";
  const list = [first, second, third];
  const catalog = ["openai/gpt-4o", "other/model"];
  assert.equal(plan(r, list, catalog)?.picked.model, first);
  policy(r, "openai/gpt-4o", first);
  assert.equal(plan(r, list, catalog)?.picked.model, second);
  policy(r, "openai/gpt-4o", second);
  assert.equal(plan(r, list, catalog)?.picked.model, third);
});

test("failures are capped and expire individually; success and verdict clear only notes in their scope", () => {
  const s = new ReviewerSkips();
  const t = 600;
  const hour = 60 * 60 * 1000;
  s.note("a", "router/one:low", { cause: "limit", provider: "p" }, t);
  s.note("b", "router/two", { cause: "login", provider: "p" }, t + 5);
  assert.equal(s.note("b", "router/three", { cause: "login", provider: "p" }, t + 5), false);
  assert.deepEqual(s.forCheckout("c", t + hour).map((n) => n.entry), ["router/two"]);
  s.note("c", "router/one:high", { cause: "login", provider: "q" }, t + hour);
  s.note("d", "p/safety", { cause: "safety", model: "p/safety", checkout: "c" }, t + hour);
  s.note("e", "p/safety", { cause: "safety", model: "p/safety", checkout: "d" }, t + hour);
  s.note("f", "z/backup", { cause: "limit", provider: "z" }, t + hour);
  s.completed("p", "router/one:low");
  assert.deepEqual(s.forCheckout("c", t + hour).map((n) => n.runId), ["d", "f"]);
  s.verdict("c");
  assert.deepEqual(s.forCheckout("c", t + hour).map((n) => n.runId), ["f"]);
  assert.deepEqual(s.forCheckout("d", t + hour).map((n) => n.runId), ["e", "f"]);
  s.listChanged();
  assert.deepEqual(s.forCheckout("d", t + hour), []);
  for (let i = 0; i < 33; i++) s.note(`r${i}`, `p/id-${i}`, { cause: "login", provider: "p" }, 0);
  assert.deepEqual(s.forCheckout("c", 0).map((n) => n.runId), Array.from({ length: 32 }, (_, i) => `r${i + 1}`));
});

test("off-list proof is checkout-specific, expires in 30 minutes and retains at most 16 calls", () => {
  const r = new ReviewerLaunches();
  const request = (task: string, checkout = "one") => r.plan(live(["p/primary"]), checkout, "p/foreman", null, "p/extra", { task, reason: "use the alternate" }, true, () => []);
  const original = request("first");
  assert.equal(typeof r.check(original, 1, 0), "string");
  assert.equal(typeof r.check(request("first", "two"), 2, 1), "string");
  assert.equal(typeof r.check(original, 2, 30 * 60 * 1000 - 1), "object");
  assert.equal(typeof r.check(original, 2, 30 * 60 * 1000), "string");
  for (let i = 0; i < 16; i++) assert.equal(typeof r.check(request(`later ${i}`), 2, 30 * 60 * 1000), "string");
  assert.equal(typeof r.check(original, 3, 30 * 60 * 1000 + 1), "string");
});

test("shipped presets qualify every explicit reviewer model", () => {
  const dir = new URL("../../../config/presets/", import.meta.url);
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const config = JSON.parse(fs.readFileSync(new URL(file, dir), "utf8")) as { providers?: Record<string, { roles?: { reviewer?: { model?: unknown } } }>; roles?: { reviewer?: { model?: unknown } } };
    for (const role of [config.roles?.reviewer, ...Object.values(config.providers ?? {}).map((p) => p.roles?.reviewer)]) {
      if (role?.model === undefined) continue;
      const entries = reviewerModels(role.model);
      assert.ok(entries.length > 0);
      for (const model of entries) assert.match(model, /^[^/]+\/.+$/, file);
    }
  }
});

test("public subagent preflight resolves an exact model before a loose match, with and without thinking suffix", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pf-reviewer-preflight-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(cwd, "agent");
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    fs.rmSync(cwd, { force: true, recursive: true });
  });
  const agents = path.join(process.env.PI_CODING_AGENT_DIR, "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, "exact-reviewer-fixture.md"), "---\nname: exact-reviewer-fixture\ndescription: Check model selection.\n---\nCheck the fixture.\n");
  for (const suffix of ["", ":high"]) {
    const result = await resolveSubagentLaunchContract({ agent: "exact-reviewer-fixture", cwd, agentScope: "user", projectTrusted: false, task: "Review the fixture", skill: false, model: `p/model-id${suffix}`, preferredProvider: "p", availableModels: [{ provider: "p", id: "MODEL_ID", reasoning: true }, { provider: "p", id: "model-id", reasoning: true }] });
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.contract.model, `p/model-id${suffix}`);
    if (suffix) assert.equal(result.contract.thinking, "high");
  }
});
