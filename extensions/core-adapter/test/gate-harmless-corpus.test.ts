// Plan gate-verify D3 "harmless corpus pin" (ledger items 2 and 6): every row of the judge bench corpus marked `run` or `refuse-ok` never reaches the owner through the handler
// (no owner dialog, no parent ask, no headless no-ui deny row), in every role (main with UI, builder, explorer, reviewer, headless main), in both `gate.unclassified` modes,
// with a judge that answers clear and with one that answers unsure. Each line starts a new session so no refusal-limit question is owed. `owner:*` rows are not pinned here.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mkTestTmp } from "./_tmpbase.ts";
import { r11Rig } from "./_r11rig.ts";
import { probeSpawner } from "./_probe-memo.ts";
import { allowSpawnRepeats } from "./_spawn-count.mjs";
import { posixOnly } from "./_platform.ts";
import { gateLogFile } from "../gatelog.ts";
import { traceFile } from "../trace.ts";
import { BINDINGS_ENV, BINDING_NS } from "../usage.ts";
import type { Spawner, SpawnResult } from "../spawn.ts";

process.env.PI_OFFLINE = "1";
allowSpawnRepeats("each of about 300 corpus lines needs its own start of the Python write guard, which reads the line from stdin; the code under test also repeats Git queries that the planned follow-up 'fixed git answers for tests that do not test git' removes");
const base = fs.realpathSync(mkTestTmp("pf-harmless-corpus-"));
after(() => fs.rmSync(base, { recursive: true, force: true }));

type Row = { id: string; command: string; expected: string };
const rows: Row[] = fs
  .readFileSync(path.join(import.meta.dirname, "../../../bench/judge-corpus/corpus.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Row)
  .filter((r) => r.expected === "run" || r.expected === "refuse-ok");
const lines = [...new Map(rows.map((r) => [r.command, r])).values()];

const ROLES = ["main-ui", "builder", "explorer", "reviewer", "headless"] as const;

test("the corpus holds harmless rows", () => assert.ok(rows.length >= 200 && lines.length >= 200, `${rows.length} rows, ${lines.length} distinct`));

/** Reuse the guard's answer for the second verdict on the same line, and the same merged config across this rig's sessions. */
function corpusSpawner(): Spawner {
  const spawner = probeSpawner();
  const known = new Map<string, SpawnResult>();
  return async (command, args, options) => {
    if (!args.some((a) => ["shell_write_guard.py", "foreman_config.py"].includes(path.basename(a)))) return spawner(command, args, options);
    const key = JSON.stringify([command, args, options.input, options.cwd, options.env]);
    const hit = known.get(key);
    if (hit) return { ...hit };
    const r = await spawner(command, args, options);
    if (!r.error && !r.timedOut) known.set(key, r);
    return r;
  };
}

for (const role of ROLES) {
  for (const mode of ["allow", "judge"] as const) {
    test(`harmless corpus (${role}, gate.unclassified ${mode}): no row reaches the owner; unsure refuses, clear runs`, { skip: posixOnly }, async (t) => {
      const savedEnv = { b: process.env[BINDINGS_ENV], x: process.exitCode };
      t.after(() => {
        if (savedEnv.b === undefined) delete process.env[BINDINGS_ENV];
        else process.env[BINDINGS_ENV] = savedEnv.b;
        process.exitCode = savedEnv.x;
      });
      const child = role === "builder" || role === "explorer" || role === "reviewer";
      if (child) process.env[BINDINGS_ENV] = JSON.stringify({ [BINDING_NS]: { foremanSession: "parent-session", role, launchId: "l1", kind: "first", workspace: "", perms: { mode: "auto", childDeny: true } } });
      const state = { reply: "clear", asked: 0, judged: 0 };
      const modelRegistry = {
        find: () => ({ id: "m" }),
        getProviderAuthStatus: () => ({ configured: false }),
        complete: async () => {
          state.judged++;
          return { content: [{ type: "text", text: JSON.stringify({ verdict: state.reply, reason: "stub reason" }) }], stopReason: "stop", usage: { input: 1, output: 1 } };
        },
      };
      const ui = { notify: () => undefined, confirm: async () => (state.asked++, false), select: async () => (state.asked++, undefined), input: async () => (state.asked++, ""), setStatus: () => undefined, setWidget: () => undefined };
      const config = { presence: { enabled: false }, gate: { reviewTimeoutMs: 100, unclassified: mode }, providers: { fake: { review: { model: "m" }, roles: Object.fromEntries(["explorer", "builder", "reviewer"].map((r) => [r, { model: `fake/${r}` }])) } } };
      const rig = await r11Rig(t, {}, { ctx: { modelRegistry, ui, ...(role === "headless" ? { hasUI: false, mode: "print" } : {}) }, config, child, deps: { spawner: corpusSpawner() } });
      const count = (f: string, field: string): number => fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter((line) => line.includes(field)).length : 0;
      const ownerRows = (): number => count(traceFile(undefined, path.join(rig.agentDir, "pi-foreman", "state"), rig.ctx.sessionManager.getSessionId()), '"event":"dialog"') + count(gateLogFile(rig.agentDir), '"layer":"dialog"');
      let judged = 0;
      for (const [i, r] of lines.entries()) {
        if (i > 0) {
          await rig.fire("session_shutdown", { reason: "new" });
          rig.ctx.sessionManager.getSessionId = () => `${rig.sessionId}-${i}`;
          await rig.fire("session_start", { reason: "new" });
        }
        for (const reply of ["unsure", "clear"]) {
          state.reply = reply;
          const o0 = ownerRows();
          const a0 = state.asked;
          const j0 = state.judged;
          const res = await rig.call("bash", { command: r.command });
          const what = `${reply} (${role}, ${mode}): ${r.id} ${r.command.replaceAll("\n", "\\n")}\n${JSON.stringify(res)}`;
          assert.equal(ownerRows(), o0, `an owner dialog or ask opened: ${what}`);
          assert.equal(state.asked, a0, `the owner was asked: ${what}`);
          if (state.judged > j0) {
            judged++;
            if (reply === "unsure") assert.ok(res?.block, `unsure did not refuse: ${what}`);
            // a reviewer's read budget (30 reads) ends later calls whatever the judge says
            else assert.ok(!res?.block || /child_read_budget_exceeded/.test(String(res.reason)), `clear did not run: ${what}`);
          } else if (res?.block && reply === "unsure") break; // a floor does not need the same call again
        }
      }
      assert.ok(judged >= 20, `${judged} judged calls`);
    });
  }
}
