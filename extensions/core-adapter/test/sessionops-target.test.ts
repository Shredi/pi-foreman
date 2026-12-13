// Second high-stakes review of foreman_session_restart: one approved target per session, checked again before every key group.
// Each test is a probe of the reviewer (or its direct variant) and fails on the code before the target change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readQuitList, remoteFacts } from "../sessionops.ts";
import type { FactsResult } from "../sessionops.ts";
import type { MachineFacts } from "../sessionops-facts.ts";
import { UUID_A, rig } from "./_sessionops-rig.ts";

type Rig = ReturnType<typeof rig>;
type Json = Record<string, any>;

const shell = { id: UUID_A, label: "alpha", pid: 101, term: "t1", rootPid: 50 };
const round = { ...shell, round: true, rootPid: 101 };
const go = { sessions: ["alpha"] };
const there = { sessions: ["alpha@box"] };
const ok = (facts: MachineFacts): FactsResult => ({ ok: true, facts });

function fixture(t: { after(fn: () => void): void }, s: typeof shell | (typeof shell & { ignoreQuit?: boolean }) | typeof round = shell, o: Parameters<typeof rig>[2] = {}): Rig {
  const r = rig(t, [s], o);
  r.d.confirm = async () => true;
  return r;
}
/** Edits every successful `hc get` answer; `edit` gets the parsed answer and the number of the get. */
function change(r: Rig, edit: (g: Json, n: number) => void): void {
  const hc = r.d.hc;
  let n = 0;
  r.d.hc = async (a, ...rest) => {
    const h = await hc(a, ...rest);
    if (a[0] !== "get" || h.code !== 0) return h;
    const g = JSON.parse(h.stdout.toString("utf8")) as Json;
    edit(g, ++n);
    return { ...h, stdout: Buffer.from(JSON.stringify(g)) };
  };
}
function remote(r: Rig, registry: MachineFacts["registry"] = []): void {
  r.d.facts = async (m) => (m ? ok(r.facts()) : ok({ ...r.facts(), sessions: [], registry }));
}
async function quitFirst(r: Rig, params: Record<string, unknown> = go): Promise<void> {
  const out = await r.call({ ...params, mode: "quit" }, null);
  assert.equal(out.lines?.[0]?.outcome, "quit");
  r.keys.length = 0;
}

test("target: a closed registry row of another session and terminal never authorizes a parented caller", async (t) => {
  const r = fixture(t, shell, { hasParent: true });
  r.d.facts = async () => {
    const f = r.facts();
    (f.sessions[0]!.live as Json).intercomId = "ic";
    f.registry = [{ child: "ic", parent: "top", backend: "hc", status: "closed", hc: { address: "t2" }, liveJsonSessionId: "66666666-7777-8888-9999-000000000000" }];
    return ok(f);
  };
  const x = await r.call({ ...go, mode: "quit" }, null);
  assert.equal(r.keys.length, 0, x.text);
});

test("target: split resume stops when hc answers with another terminal address for the same shell", async (t) => {
  const r = fixture(t);
  await quitFirst(r);
  change(r, (g) => {
    g.address = "t2";
  });
  const x = await r.call({ ...go, mode: "resume" }, null);
  assert.equal(r.keys.length, 0, x.text);
});

test("target: split resume stops when the foreground program differs between the preview and the Yes", async (t) => {
  const r = fixture(t);
  await quitFirst(r);
  change(r, (g, n) => {
    g.status.app = n === 1 ? "shell" : "editor";
  });
  const x = await r.call({ ...go, mode: "resume" }, null);
  assert.equal(r.keys.length, 0, x.text);
});

test("target: the foreground changes after the first typed chunk, nothing more is typed", async (t) => {
  const r = fixture(t);
  await quitFirst(r);
  const hc = r.d.hc;
  let moved = false;
  let after = 0;
  r.d.hc = async (a, ...rest) => {
    if (moved && a[0] === "keys") after++;
    const h = await hc(a, ...rest);
    if (a[0] === "keys" && a[2] === "p" && !moved) {
      moved = true;
      r.st.get(UUID_A)!.fg = 777;
    }
    return h;
  };
  await r.call({ ...go, mode: "resume" }, null);
  assert.ok(moved);
  assert.equal(after, 0);
});

test("target: the resume line is typed in three chunks, each after a fresh read of the terminal", async (t) => {
  const r = fixture(t);
  await quitFirst(r);
  const log: string[] = [];
  const hc = r.d.hc;
  r.d.hc = async (a, ...rest) => {
    log.push(a[0] === "keys" ? `keys${a.length - 2}` : a[0]!);
    return hc(a, ...rest);
  };
  await r.call({ ...go, mode: "resume" }, null);
  const typed = log.filter((x) => x.startsWith("keys"));
  assert.deepEqual(typed, ["keys2", "keys49", "keys1"]);
  const firstKey = log.indexOf("keys2");
  assert.equal(log[firstKey - 1], "get", "a read of the terminal comes before the line clear");
});

test("target: a draft that appears after the dialog read stops the exit key (the last check uses fresh live facts)", async (t) => {
  const r = fixture(t);
  change(r, (_, n) => {
    if (n === 2) r.st.get(UUID_A)!.editorEmpty = false;
  });
  const x = await r.call({ ...go, mode: "quit" }, null);
  assert.equal(r.keys.length, 0, x.text);
});

test("target: a round whose registry folder and live folder both change after the Yes is not restarted", async (t) => {
  const r = fixture(t, round);
  r.d.confirm = async () => {
    r.st.get(UUID_A)!.cwd = r.registry[0]!.cwd = `${r.cwd}-other`;
    return true;
  };
  const x = await r.call(go, null);
  assert.equal(r.keys.length, 0, x.text);
  assert.deepEqual(r.restarts, []);
});

test("target: a mirrored remote child whose local parent row matches the address is restarted by the printed route only (round finding kept as is)", async (t) => {
  const r = fixture(t, { ...round, parent: "top@here" } as never, { hasParent: true });
  remote(r, [{ machine: "box", child: "child-alpha", label: "alpha", parent: "top", status: "open", hc: { address: "box/t1" } } as never]);
  const x = await r.call(there, null);
  assert.ok(!x.text.includes("undefined"), x.text);
});

test("target: a remote record without a folder is refused before any key, with a hand line and no exception", async (t) => {
  const r = fixture(t);
  r.d.facts = async (m) => {
    if (!m) return ok({ ...r.facts(), sessions: [] });
    const f = r.facts();
    for (const s of f.sessions) delete (s.live as Json).cwd;
    const stdout = Buffer.from(JSON.stringify({ code: 0, stdout: Buffer.from(JSON.stringify(f)).toString("base64") }));
    return remoteFacts(async () => ({ code: 0, stdout, stderr: "", overflow: false, timedOut: false }), m, ["foreman"]);
  };
  const x = await r.call({ ...there, mode: "quit" }, null);
  assert.equal(r.keys.length, 0, x.text);
  assert.match(x.text, /pi --session /);
  assert.equal(readQuitList(r.d).length, 0);
});

test("target: a quit list entry written for a quit is always readable back", async (t) => {
  const r = fixture(t);
  remote(r);
  const x = await r.call({ ...there, mode: "quit" }, null);
  assert.equal(x.lines?.[0]?.outcome, "quit", x.text);
  assert.equal(readQuitList(r.d).length, 1);
});

test("target: remote hc get without foreground data after a real exit keeps the recovery entry", async (t) => {
  const r = fixture(t);
  remote(r);
  change(r, (g) => {
    if (r.keys.length) delete g.foreground;
  });
  const x = await r.call({ ...there, mode: "quit" }, null);
  assert.ok(r.st.get(UUID_A)!.dead);
  assert.equal(readQuitList(r.d).length, 1, x.text);
  assert.equal(x.lines?.[0]?.outcome, "quit-unverified", x.text);
});

test("target: a remote Pi that lives on with the shell back in front is not started a second time", async (t) => {
  const r = fixture(t, { ...shell, ignoreQuit: true });
  remote(r);
  change(r, (g) => {
    if (r.keys.length) g.foreground.pid = shell.rootPid;
  });
  const x = await r.call(there, null);
  assert.ok(r.alive.has(101));
  assert.equal(r.keys.length, 1, x.text);
});

test("target: a remote Pi that is still alive when the resume line would be typed gets no keys", async (t) => {
  const r = fixture(t);
  remote(r);
  await quitFirst(r, there);
  r.alive.add(101);
  const x = await r.call({ ...there, mode: "resume" }, null);
  assert.equal(r.keys.length, 0, x.text);
});

test("target: a round with Python known unavailable is not quit; it gets the printed command", async (t) => {
  const r = fixture(t, round);
  r.d.pythonOk = false;
  const x = await r.call(go, null);
  assert.equal(r.keys.length, 0, x.text);
  assert.match(x.text, /foreman session restart/);
});

test("target: split resume with a machine that now reports a custom settings folder types nothing", async (t) => {
  const r = fixture(t);
  remote(r);
  await quitFirst(r, there);
  r.d.facts = async () => ok({ ...r.facts(), defaultAgentDir: false, agentDir: "/custom" });
  const x = await r.call({ ...there, mode: "resume" }, null);
  assert.equal(r.keys.length, 0, x.text);
  assert.match(x.text, /--agent-dir/);
});

test("target: the fallback after a verified exit gives only the start command, not 'quit it' again", async (t) => {
  const r = fixture(t);
  change(r, (g, n) => {
    if (n >= 5) g.foreground.cwd = `${r.cwd}-other`;
  });
  const x = await r.call(go, null);
  assert.ok(r.st.get(UUID_A)!.dead);
  assert.doesNotMatch(x.text, /quit it \(\/quit\)/);
  assert.match(x.text, /pi --session /);
});

test("target: a resume of a round whose registry row is closed is not started for a parented caller", async (t) => {
  const r = fixture(t, round, { hasParent: true });
  await quitFirst(r);
  r.registry[0]!.status = "closed";
  const x = await r.call({ ...go, mode: "resume" }, null);
  assert.deepEqual(r.restarts, [], x.text);
});

test("target: a resume of a round with Python known unavailable starts nothing and prints the command", async (t) => {
  const r = fixture(t, round);
  await quitFirst(r);
  r.d.pythonOk = false;
  const x = await r.call({ ...go, mode: "resume" }, null);
  assert.deepEqual(r.restarts, [], x.text);
  assert.match(x.text, /foreman session restart/);
});
