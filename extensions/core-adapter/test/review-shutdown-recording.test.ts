// A reload while a review FAIL is still being recorded keeps main's mechanism: the completed FAIL (its gate, its record) is never downgraded by the shutdown wait, in every checkout at that head and tree;
// a failed recording cannot skip the shutdown cleanup. The comparison's Git lookup never delays the record.
import "./_hermetic-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setup, launch, build, end, pr, tick, worktree, git } from "./_hsrig.ts";
import { StripSampler } from "../strip.ts";

const triage = (a: Awaited<ReturnType<typeof setup>>["a"], tier: string) => a.tool("foreman_triage")!.execute("t", { tier, reason: "test", risk: [] }, undefined, undefined, a.ctx) as Promise<{ content: { text: string }[]; details: { tier?: string } }>;

for (const sibling of [false, true]) {
  test(`a completed FAIL is not downgraded by a shutdown wait that times out (shared tip: ${sibling})`, async (t) => {
    const { w, a } = await setup(t, { noOwner: true, ceremony: { reviewPerRevision: false }, world: { realSnapshot: true } });
    assert.equal((await triage(a, "standard")).details.tier, "standard");
    await a.writeLedger("# x\n\nTier: standard\n\n- [ ] 1. work\n- [ ] V. verify\n");
    await build(a, {}, w.project);
    if (sibling) {
      const other = worktree(w, "sibling");
      const next = await launch(a, "reviewer", "[pre-pr] review same tip", { cwd: other });
      assert.equal(next.blocked, null);
      await end(a, next, "reviewer", "Overall verdict: PASS", other);
    }
    assert.equal(await pr(a), "");
    const l = await launch(a, "reviewer", "[pre-pr] review current checkout", { cwd: w.project });
    assert.equal(l.blocked, null);
    const orig = cp.execFile;
    let release: (() => void) | undefined;
    (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
      const list = args[1];
      if (!release && args[0] === "git" && Array.isArray(list) && list.join(" ") === "rev-parse --show-toplevel") {
        const cb = args[args.length - 1] as (...r: unknown[]) => void;
        args[args.length - 1] = (...r: unknown[]) => { release = () => cb(...r); }; // a Git lookup that never completes until the test ends
      }
      return Reflect.apply(orig, cp, args);
    };
    syncBuiltinESMExports();
    t.after(() => {
      (cp as unknown as { execFile: unknown }).execFile = orig;
      syncBuiltinESMExports();
      release?.();
    });
    a.endRunAs(l.id, "reviewer", "1. FAIL one\nOverall verdict: FAIL", w.project);
    for (let i = 0; i < 100 && !release; i++) await tick(10);
    assert.ok(release);
    const state = () => (w.ceremonyEntries().at(-1) as { data: { gate: { reviewGate: { last: string } }; reviews: { verdict: string }[] } }).data;
    assert.equal(state().gate.reviewGate.last, "fail");
    await a.down("reload");
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
    assert.equal(state().gate.reviewGate.last, "fail", "the shutdown timeout keeps the completed FAIL");
    assert.equal(state().reviews.at(-1)?.verdict, "fail", "the FAIL record is kept before the comparison's Git lookup");
    const b = await w.adapter("reload");
    assert.notEqual(await pr(b), "", "the original tip stays blocked");
    if (!sibling) assert.match((await triage(b, "trivial")).content[0].text, /review_failed/);
    else {
      git(w.project, "commit", "-q", "--allow-empty", "-m", "same content");
      assert.notEqual(await pr(b), "", "no reuse of the sibling's PASS for content the FAIL rejected");
    }
  });
}

test("a recording that fails does not skip the shutdown cleanup", async (t) => {
  const { a, w } = await setup(t, { ceremony: { reviewPerRevision: false } });
  await build(a, {}, w.project);
  const l = await launch(a, "reviewer", "[pre-pr] branch review", { cwd: w.project });
  assert.equal(l.blocked, null);
  const orig = cp.execFile;
  // oxlint-disable-next-line typescript/unbound-method -- the original is called back with its own receiver
  const oldStop = StripSampler.prototype.stop;
  let armed = false;
  let thrown = false;
  let stopped = 0;
  StripSampler.prototype.stop = function (this: StripSampler) {
    stopped++;
    return oldStop.call(this);
  };
  (cp as unknown as { execFile: unknown }).execFile = function (...args: unknown[]): unknown {
    const list = args[1];
    if (armed && !thrown && args[0] === "git" && Array.isArray(list) && list.join(" ").startsWith("rev-parse --verify --quiet HEAD")) {
      thrown = true;
      throw new Error("one-off Git error");
    }
    return Reflect.apply(orig, cp, args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    (cp as unknown as { execFile: unknown }).execFile = orig;
    syncBuiltinESMExports();
    StripSampler.prototype.stop = oldStop;
  });
  a.endRunAs(l.id, "reviewer", "Overall verdict: PASS", w.project);
  armed = true;
  await a.launch("explorer").catch(() => undefined); // the launch barrier meets the failed recording
  assert.ok(thrown);
  await a.down("reload").catch(() => undefined);
  assert.equal(stopped, 1, "session_shutdown still stops the sampler");
});
