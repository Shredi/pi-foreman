// The switch board inside the extension (index.ts): a `ledger` entry answers runLedger (no Python), and a throwing spawn-gate main blocks the
// launch like a gate whose Python could not start (FAIL_POLICY closed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { injectBoard } from "../board.ts";
import { r11Rig } from "./_r11rig.ts";

type Res = { content: { text: string }[]; isError?: boolean };

test("runLedger: a `ledger` entry answers the status run; the init still binds through the TypeScript path", async (t) => {
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<Res> }>();
  const a = await r11Rig(t, { ledgerHelper: "tool" }, { piExtra: { registerTool: (d: { name: string; execute: never }) => void tools.set(d.name, d as never) } });
  const seen: string[][] = [];
  t.after(injectBoard({ ledger: async () => async (argv) => (seen.push(argv), { exit: 0, stdout: `BOARD-LEDGER ${argv.join(" ")}`, stderr: "" }) }));
  const r = await tools.get("foreman_ledger")!.execute("id", { action: "init", topic: "board", texts: ["one"] }, undefined, undefined, a.ctx);
  const initText = r.content.map((c) => c.text).join("\n");
  assert.match(initText, /created .*LEDGER-board\.md/);
  assert.match(initText, /counts: 2 open, 0 closed/);
  const s = await tools.get("foreman_ledger")!.execute("id2", { action: "status" }, undefined, undefined, a.ctx);
  const text = s.content.map((c) => c.text).join("\n");
  assert.ok(seen.some((argv) => argv[0] === "status"), text);
  assert.match(text, /BOARD-LEDGER status/);
});

test("a throwing ledger_guard_spawn main blocks a builder launch (closed), like a failed start", async (t) => {
  const a = await r11Rig(t, { ledgerHelper: "tool" });
  t.after(injectBoard({ ledger_guard_spawn: async () => async () => { throw new Error("main crashed"); } }));
  const { res } = await a.launch({ agent: "builder", task: `Build the thing. ${"detail ".repeat(400)}` });
  assert.ok(res?.block, "the launch is blocked");
  assert.match(String(res?.reason), /spawn gate could not run/);
});
