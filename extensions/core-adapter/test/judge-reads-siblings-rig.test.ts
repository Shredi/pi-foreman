// Item 1 of the judge-reads round through the real adapter (index.ts tool_call handler): the judge of a run reads the text of a `write` call that stands in the same assistant message
// (Pi preflights every call of a message before any runs, so the file does not exist yet). The sibling facts come from the message in `ctx.sessionManager.getBranch()`, found by the tool call id.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { r11Rig } from "./_r11rig.ts";

type T = Parameters<typeof r11Rig>[0];
const ROLES = ["explorer", "builder", "reviewer"];
const config = { providers: { fake: { review: { model: "m" }, roles: Object.fromEntries(ROLES.map((r) => [r, { model: `fake/${r}` }])) } }, presence: { enabled: false } };
let n = 0;

const CLEAR = JSON.stringify({ verdict: "clear", reason: "ok" });
const REFUSE = JSON.stringify({ verdict: "refuse", reason: "cannot see it" });
type Call = { id: string; name: string; arguments: Record<string, unknown> };
const message = (calls: Call[]) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "go" }, ...calls.map((c) => ({ type: "toolCall", ...c }))] } });

/** A rig (owner session) whose judge first asks to read the paths `ask(project)` gives, then answers `final`; `requests` holds every request the judge got. */
async function rig(t: T, ask: (project: string) => string[], final = CLEAR) {
  let project = "";
  const branch: unknown[] = [];
  const requests: string[] = [];
  const registry = {
    find: () => ({ id: "m" }),
    getProviderAuthStatus: () => ({ configured: false }),
    complete: async (_m: never, c: { messages: { content: string }[] }) => {
      requests.push(c.messages[0].content);
      const text = requests.length === 1 ? JSON.stringify({ verdict: "read", paths: ask(project), reason: "need the script" }) : final;
      return { content: [{ type: "text", text }], stopReason: "stop", usage: { input: 1, output: 1 } };
    },
  };
  const sid = `jrs-${process.pid}-${++n}`;
  const sessionManager = { getSessionId: () => sid, getSessionFile: () => undefined, getEntries: () => branch, getBranch: () => branch };
  const r = await r11Rig(t, {}, { ctx: { modelRegistry: registry, sessionManager }, config, child: false });
  project = r.project;
  return {
    ...r,
    requests,
    /** The assistant message of the next judged call, then the tool_call event of the call with id `b1`. */
    send: (calls: Call[], input: Record<string, unknown>, toolName = "bash") => {
      branch.length = 0;
      branch.push(message(calls));
      return r.fire("tool_call", { toolName, toolCallId: "b1", input }) as Promise<{ block?: boolean; reason?: string } | undefined>;
    },
  };
}
const git = (k: number) => ({ command: `git branch -D old-branch # ${k}` });

test("[write P, bash run]: the judge's read of the new file P gets the write text with the not-on-disk note", async (t) => {
  const r = await rig(t, (pr) => [path.join(pr, "gen.py")]);
  const p = path.join(r.project, "gen.py");
  const res = await r.send([{ id: "w1", name: "write", arguments: { path: p, content: "print('hello from the new script')\n" } }, { id: "b1", name: "bash", arguments: git(1) }], git(1));
  assert.equal(res, undefined, "the judge cleared the call");
  assert.equal(r.requests.length, 2);
  assert.ok(r.requests[1].includes("hello from the new script"), r.requests[1]);
  assert.match(r.requests[1], /not on disk yet/);
  assert.ok(!fs.existsSync(p), "the gate wrote nothing");
});

test("the same through a test_run call (report c13099fc0952)", async (t) => {
  const r = await rig(t, (pr) => [path.join(pr, "t.test.mjs")]);
  const input = { command: ["git", "branch", "-D", "old-branch"] };
  const res = await r.send([{ id: "w1", name: "write", arguments: { path: path.join(r.project, "t.test.mjs"), content: "console.log('tr-text')\n" } }, { id: "b1", name: "test_run", arguments: input }], input, "test_run");
  assert.equal(res, undefined);
  assert.equal(r.requests.length, 2);
  assert.ok(r.requests[1].includes("tr-text"));
});

test("the run before the write (order does not matter): [bash run, write P] gives the same text", async (t) => {
  const r = await rig(t, (pr) => [path.join(pr, "gen2.py")]);
  await r.send([{ id: "b1", name: "bash", arguments: git(2) }, { id: "w1", name: "write", arguments: { path: path.join(r.project, "gen2.py"), content: "print('second order')\n" } }], git(2));
  assert.ok(r.requests[1].includes("second order"));
});

test("a sibling edit: the existing file is not shown and the refusal carries the hint", async (t) => {
  const r = await rig(t, (pr) => [path.join(pr, "old.py")], REFUSE);
  fs.writeFileSync(path.join(r.project, "old.py"), "print('old disk text')\n");
  const res = await r.send([{ id: "e1", name: "edit", arguments: { path: path.join(r.project, "old.py"), edits: [] } }, { id: "b1", name: "bash", arguments: git(3) }], git(3));
  assert.ok(!r.requests[1].includes("old disk text"), "the old text is not shown");
  assert.match(r.requests[1], /changed by another call in this message: not shown/);
  assert.equal(res?.block, true);
  assert.match(res?.reason ?? "", /run the script in your next message/);
});

test("the message is not found (a call id that stands in no assistant message): today's behaviour, not found", async (t) => {
  const r = await rig(t, (pr) => [path.join(pr, "gen3.py")]);
  await r.send([{ id: "w1", name: "write", arguments: { path: path.join(r.project, "gen3.py"), content: "print('never shown')\n" } }], git(4));
  assert.ok(!r.requests[1].includes("never shown"));
  assert.match(r.requests[1], /not found/);
});
