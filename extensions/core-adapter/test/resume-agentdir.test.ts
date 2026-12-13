// Resume (mode resume) printed commands: the settings folder like restart mode, and no "quit it" for a session that has quit already.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { NOW, UUID_A, quitFile, rig } from "./_sessionops-rig.ts";
import { handCommand } from "../sessionops-core.ts";

const shell = { id: UUID_A, pid: 101, term: "t1", rootPid: 50, label: "alpha" };
const SID = "11111111-2222-3333-4444-555555555555";

test("resume hand line: a reused terminal gets the start command with the agent-dir flag and no 'quit it'", async (t) => {
  const r = rig(t, [shell]);
  await r.call({ sessions: ["alpha"], mode: "quit" });
  r.st.get(UUID_A)!.rootPid = 999;
  r.dialogs.length = 0;
  const res = await r.call({ sessions: ["alpha"], mode: "resume" });
  assert.match(res.text, new RegExp(`in the folder "[^"]+": pi --session ${UUID_A} --agent-dir '${r.agentDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`));
  assert.doesNotMatch(res.text, /quit it/);
});

test("resume with hc absent: the printed command carries the agent-dir flag", async (t) => {
  const r = rig(t, [shell]);
  await r.call({ sessions: ["alpha"], mode: "quit" });
  const r2 = rig(t, [shell], { hcPresent: false });
  r2.d.agentDir = r.agentDir;
  const res = await r2.call({ sessions: ["alpha"], mode: "resume" }, null);
  assert.match(res.text, new RegExp(`pi --session ${UUID_A} --agent-dir '`));
  assert.doesNotMatch(res.text, /quit it/);
});

async function remoteResume(t: Parameters<typeof rig>[0], patch: Record<string, unknown>) {
  const get = (): Record<string, unknown> => ({ ...r.facts(), ...patch });
  const r: ReturnType<typeof rig> = rig(t, [shell], { facts: async () => ({ ok: true, facts: get() as never }) });
  // a quit-list entry of the remote shell whose terminal was reused (another root pid): the resume prints the command
  const entry = { machine: "box", terminal: "t1", sessionId: UUID_A, label: "alpha", child: null, kind: "shell", cwd: r.cwd, rootPid: 51, quitAt: NOW };
  fs.mkdirSync(path.dirname(quitFile(r.agentDir)), { recursive: true });
  fs.writeFileSync(quitFile(r.agentDir), JSON.stringify({ v: 1, entries: [entry] }));
  r.alive.delete(101);
  r.st.get(UUID_A)!.dead = true;
  return r.call({ sessions: ["alpha@box"], mode: "resume" });
}

test("resume, remote with a custom settings folder in its facts: the flag names it", async (t) => {
  const res = await remoteResume(t, { defaultAgentDir: false, agentDir: "/srv/pi agent" });
  assert.match(res.text, /on box: in the folder "[^"]+": pi --session \S+ --agent-dir '\/srv\/pi agent'/);
  assert.doesNotMatch(res.text, /settings folder is unknown/);
});

test("resume, remote whose facts lack the settings folder: the line says it is unknown", async (t) => {
  const res = await remoteResume(t, { defaultAgentDir: false });
  assert.match(res.text, /pi --session \S+ \(its settings folder is unknown: add the agent-dir option if that machine uses a custom one\)/);
});

test("resume, remote on the default settings folder: no flag, no note", async (t) => {
  const res = await remoteResume(t, {});
  assert.match(res.text, /pi --session \S+$/m);
  assert.doesNotMatch(res.text, /agent-dir|unknown/);
});

test("hand command of a session that quit already is only the start command", () => {
  const line = handCommand({ kind: "shell", sessionId: SID, cwd: "/w", alreadyQuit: true });
  assert.equal(line, `in the folder "/w": pi --session ${SID}`);
  assert.match(handCommand({ kind: "shell", sessionId: SID, cwd: "/w", machine: "box", alreadyQuit: true }), /^on box: in the folder/);
});
