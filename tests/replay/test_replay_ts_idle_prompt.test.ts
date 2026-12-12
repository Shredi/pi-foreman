// PiRpc.prompt of the TypeScript driver waits for an idle session and queues its prompt as a follow-up (twin of test_driver_idle_prompt.py).
// The child is a plain Node process that answers get_state and prompt from a canned scenario, so no Pi CLI is needed.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PiRpc, type Rec } from "./driver.ts";

const CODE = `
const scen = process.argv[1];
const emit = (r) => process.stdout.write(JSON.stringify(r) + "\\n");
let states = 0;
let settled = false;
// the busy run ends on its own, 300 ms after its first get_state: a record, then the settle
const runEnds = () => { emit({ type: "message_end" }); emit({ type: "agent_settled" }); settled = true; };
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const c = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    emit({ type: "echo", cmd: c });
    if (c.type === "get_state") {
      states += 1;
      const busy = scen === "busy" && (states === 1 || !settled);
      const compacting = scen === "compact" && states === 1;
      emit({ type: "response", id: c.id, success: true, data: { isStreaming: busy, isCompacting: compacting } });
      if (scen === "busy" && states === 1) setTimeout(runEnds, 300);
    } else if (c.type === "prompt") {
      if (scen === "early_settle") emit({ type: "agent_settled" });
      emit({ type: "response", id: c.id, success: true, data: { disposition: scen === "queued" ? "queued" : "started" } });
      emit({ type: "agent_settled" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

async function run(scenario: string): Promise<{ out: Rec[]; took: number }> {
  const p = new PiRpc([process.execPath, "-e", CODE, scenario], process.cwd(), { ...(process.env as Record<string, string>) });
  try {
    const t0 = Date.now();
    const out = await p.prompt("hello", { timeout: 20 });
    return { out, took: (Date.now() - t0) / 1000 };
  } finally {
    await p.close(20);
  }
}

const cmds = (out: Rec[]): string[] => out.filter((r) => r.type === "echo").map((r) => r.cmd.type);
const types = (out: Rec[]): string[] => out.map((r) => r.type);

describe("driver prompt waits for an idle session", () => {
  test("(a) a busy session is waited for, then asked again before the prompt", async () => {
    const { out } = await run("busy");
    assert.deepEqual(cmds(out), ["get_state", "get_state", "prompt"]);
    const settle = types(out).indexOf("agent_settled");
    // a record of the busy run arrives before its settle, so the driver reads more than one record while it waits
    assert.ok(types(out).slice(0, settle).includes("message_end"), "message_end comes before the settle");
    const secondState = out.findIndex((r, i) => r.type === "echo" && r.cmd.type === "get_state" && i > 0 && out.slice(0, i).some((x) => x.type === "agent_settled"));
    assert.ok(secondState > settle, "the busy run's settle comes before the second get_state");
    const promptAt = out.findIndex((r) => r.type === "echo" && r.cmd.type === "prompt");
    assert.ok(promptAt > settle, "the prompt is sent only after the settle");
    assert.equal(types(out).at(-1), "agent_settled");
  });

  test("(b) the prompt is a follow-up", async () => {
    const { out } = await run("idle");
    const prompt = out.find((r) => r.type === "echo" && r.cmd.type === "prompt")?.cmd;
    assert.equal(prompt.streamingBehavior, "followUp");
    assert.equal(prompt.message, "hello");
  });

  test("(c) disposition queued ends at the following settle", async () => {
    const { out } = await run("queued");
    assert.deepEqual(types(out).slice(-2), ["response", "agent_settled"]);
    assert.equal(out.at(-2)?.data.disposition, "queued");
  });

  test("(d) a settle before the prompt response is not the end", async () => {
    const { out } = await run("early_settle");
    assert.equal(types(out).filter((t) => t === "agent_settled").length, 2);
    assert.deepEqual(types(out).slice(-2), ["response", "agent_settled"]);
  });

  test("compacting only asks again after half a second", async () => {
    const { out, took } = await run("compact");
    assert.deepEqual(cmds(out), ["get_state", "get_state", "prompt"]);
    assert.ok(took >= 0.45, `took ${took}`);
  });
});
