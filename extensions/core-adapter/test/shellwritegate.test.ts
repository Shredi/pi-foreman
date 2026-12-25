// ShellWriteGate (shellwritegate.ts): an entry belongs to one call of one session. After `clear()` or `forget()` no check that started earlier leaves
// an entry or a clear behind, whether the script or the judge was still running. The guard script is faked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ShellWriteGate, type ShellWriteFacts } from "../shellwritegate.ts";
import type { Spawner } from "../spawn.ts";

const DENY = `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "fixture: shell write refused" }, kind: "touch", unresolved: true })}\n`;
const ctx = { cwd: process.cwd() };
const call = { toolName: "bash", input: { command: 'cd "$P" && touch f' } };

function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

/** A gate whose first guard run ends only when `release` is resolved. */
function rig() {
  const state = { runs: 0, started: signal(), release: signal() };
  const spawner = (async () => {
    if (++state.runs === 1) {
      state.started.resolve();
      await state.release.promise;
    }
    return { status: "ran", exitCode: 0, stdout: DENY, stderr: "" };
  }) as unknown as Spawner;
  const facts: ShellWriteFacts = { isChild: false, markerDir: ctx.cwd, mode: "readonly", scratchDir: "", ownHandoff: undefined, python: "python3", payload: { sessionId: "s1", cwd: ctx.cwd } as ShellWriteFacts["payload"], workspace: ctx.cwd, ownedDirs: [], trace: () => undefined, editRefused: () => "" };
  return { state, gate: new ShellWriteGate({ pkgRoot: ctx.cwd, coreDir: ctx.cwd, platform: process.platform, spawner, facts: async () => facts }) };
}

const drops: [string, (g: ShellWriteGate<typeof ctx>) => void][] = [["clear()", (g) => g.clear()], ["forget()", (g) => g.forget("c1")]];
for (const [name, drop] of drops) {
  test(`${name} while the guard script runs: the late answer and its clear let nothing pass`, async () => {
    const { state, gate } = rig();
    const checking = gate.check(ctx, "c1", call);
    await state.started.promise;
    drop(gate);
    state.release.resolve();
    const checked = await checking;
    assert.equal(checked.unreadable, true);
    checked.clear();
    assert.equal((await gate.take("c1")(ctx, call))?.block, true);
    assert.equal(state.runs, 2, "no entry is left: the later handler runs the script itself");
  });

  test(`${name} while the judge looks at the line: its clear lets nothing pass`, async () => {
    const { state, gate } = rig();
    state.release.resolve();
    const checked = await gate.check(ctx, "c1", call);
    drop(gate);
    checked.clear();
    assert.equal((await gate.take("c1")(ctx, call))?.block, true);
  });
}

test("a late check of an emptied gate does not touch the entry a newer check made for the same id", async () => {
  const { state, gate } = rig();
  const old = gate.check(ctx, "c1", call);
  await state.started.promise;
  gate.clear();
  await gate.check(ctx, "c1", call);
  state.release.resolve();
  (await old).clear();
  assert.equal((await gate.take("c1")(ctx, call))?.block, true);
});

test("a cleared call passes once, with one guard run", async () => {
  const { state, gate } = rig();
  state.release.resolve();
  (await gate.check(ctx, "c1", call)).clear();
  assert.equal(await gate.take("c1")(ctx, call), undefined);
  assert.equal(state.runs, 1);
  assert.equal((await gate.take("c1")(ctx, call))?.block, true);
});
