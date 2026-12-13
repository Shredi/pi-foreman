// High-stakes review of foreman_session_restart: every probe of the reviewer as a repository test, plus the dedicated conditions
// (machine scope, ownership after Yes, resume preview, rounds, quit list on timeout, lock interleaving, round code stamp).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as ops from "../sessionops.ts";
import * as core from "../sessionops-core.ts";
import type { FactsResult } from "../sessionops.ts";
import type { MachineFacts } from "../sessionops-facts.ts";
import { NEW, NOW, OLD, UUID_A, rig } from "./_sessionops-rig.ts";

type Rig = ReturnType<typeof rig>;
type Json = Record<string, any>;

const shell = { id: UUID_A, label: "alpha", pid: 101, term: "t1", rootPid: 50 };
const round = { ...shell, rootPid: 101, round: true };
const go = { sessions: ["alpha"] };
const there = { sessions: ["alpha@box"] };
const ok = (facts: MachineFacts): FactsResult => ({ ok: true, facts });

/** Edits every successful `hc get` answer; `fn` gets the parsed answer and the number of the get. */
function editGets(r: Rig, fn: (value: Json, n: number) => void): void {
  const hc = r.d.hc;
  let n = 0;
  r.d.hc = async (a, ...rest) => {
    const h = await hc(a, ...rest);
    if (a[0] !== "get" || h.code !== 0) return h;
    const value = JSON.parse(h.stdout.toString("utf8")) as Json;
    fn(value, ++n);
    return { ...h, stdout: Buffer.from(JSON.stringify(value)) };
  };
}
const afterYes = (r: Rig, fn: (spec: Parameters<NonNullable<Rig["d"]["confirm"]>>[0]) => void): void => {
  r.d.confirm = async (spec) => {
    fn(spec);
    return true;
  };
};
/** Machine `box` is the only place the sessions are; the caller's own machine knows no sessions and `mirror` as its registry. */
const remote = (r: Rig, mirror: unknown[] = []): void => {
  r.d.facts = async (m) => (m ? ok(r.facts()) : ok({ ...r.facts(), sessions: [], registry: mirror as never }));
};
const lostHc = (r: Rig): void => {
  const hc = r.d.hc;
  r.d.hc = async (a, ...rest) => (r.keys.length ? { code: null, timedOut: true, stdout: Buffer.alloc(0), stderr: "", overflow: false } : hc(a, ...rest));
};

// ---- printed commands -------------------------------------------------------------------------------------------------------------------

test("review: the fixed resume template rejects a session id that is not a UUID", () => {
  assert.equal(core.resumeKeys("alpha beta", "darwin"), null);
});

test("review: a session id with whitespace is not printed as extra command words", async (t) => {
  const r = rig(t, [{ ...shell, id: "alpha beta" }]);
  const x = await r.call(go);
  assert.doesNotMatch(x.text, /pi --session alpha beta/);
});

test("review: the printed command of a local session in a custom settings folder carries that folder", async (t) => {
  const r = rig(t, [shell]);
  r.d.facts = async () => ok({ ...r.facts(), defaultAgentDir: false });
  const x = await r.call(go);
  assert.ok(x.text.includes(r.agentDir), x.text);
});

test("review: hc not installed, a registry round still gets the printed command", async (t) => {
  const r = rig(t, [{ ...round }], { hcPresent: false });
  r.d.hc = async () => ({ code: null, error: new Error("missing"), stdout: Buffer.alloc(0), stderr: "", timedOut: false, overflow: false });
  const x = await r.call(go);
  assert.match(x.text, /foreman session restart alpha/);
});

// ---- machine scope ----------------------------------------------------------------------------------------------------------------------

test("machine scope: a local session whose terminal answers with a machine address gets no key", async (t) => {
  const r = rig(t, [shell]);
  r.d.facts = async () => {
    const f = r.facts();
    f.sessions[0]!.live.hcTerminal = "box/t1";
    return ok(f);
  };
  editGets(r, (h) => {
    h.address = "box/t1";
  });
  await r.call({ ...go, mode: "quit" });
  assert.deepEqual(r.keys, []);
});

test("machine scope: resume refuses an entry of a machine that is no longer configured", async (t) => {
  const r = rig(t, [shell]);
  remote(r);
  await r.call({ ...there, mode: "quit" });
  assert.equal(ops.readQuitList(r.d).length, 1);
  r.dialogs.length = 0;
  r.keys.length = 0;
  r.d.machines = [];
  const x = await r.call({ ...there, mode: "resume" });
  assert.equal(r.keys.length, 0, x.text);
  assert.equal(ops.readQuitList(r.d).length, 1, "the entry stays for when the machine is configured again");
});

test("machine scope: the dialog of a remote-only call names the machine, not this machine", async (t) => {
  const r = rig(t, [shell]);
  remote(r);
  await r.call(there, false);
  const where = JSON.stringify(r.dialogs[0]!.spec.facts);
  assert.match(where, /box/);
  assert.doesNotMatch(where, /this machine/);
});

test("machine scope: the dialog of a local call names this machine", async (t) => {
  const r = rig(t, [shell]);
  await r.call(go, false);
  assert.match(JSON.stringify(r.dialogs[0]!.spec.facts), /this machine/);
});

// ---- ownership and waits after Yes ------------------------------------------------------------------------------------------------------

test("after Yes: a round whose parent changed is not quit", async (t) => {
  const r = rig(t, [round], { hasParent: true });
  afterYes(r, () => {
    r.registry[0]!.parent = "someone-else";
  });
  await r.call(go);
  assert.deepEqual(r.keys, []);
});

test("after Yes: a resume of a round whose parent changed starts nothing", async (t) => {
  const r = rig(t, [round], { hasParent: true });
  await r.call({ ...go, mode: "quit" });
  r.d.confirm = async () => {
    r.registry[0]!.parent = "someone-else";
    return true;
  };
  await r.call({ ...go, mode: "resume" });
  assert.deepEqual(r.restarts, []);
});

test("after Yes: a wait that appeared after the dialog was not approved, nothing is quit", async (t) => {
  const r = rig(t, [shell]);
  afterYes(r, (s) => {
    assert.doesNotMatch((s.detail ?? []).join(" "), /loses/);
    r.st.get(UUID_A)!.waits = [{ kind: "file", note: "new build" }];
    r.st.get(UUID_A)!.presence = "waiting-external";
  });
  await r.call({ ...go, mode: "quit" });
  assert.deepEqual(r.keys, []);
});

// ---- resume preview ---------------------------------------------------------------------------------------------------------------------

test("resume preview: a session that runs again is marked already running, not promised a start", async (t) => {
  const r = rig(t, [shell]);
  await r.call({ ...go, mode: "quit" });
  r.startAgain(r.st.get(UUID_A)!);
  const x = await r.call({ ...go, mode: "resume", dryRun: true });
  assert.match(x.text, /already running/);
});

test("resume preview: the dialog of a split resume warns that unsent shell input is erased", async (t) => {
  const r = rig(t, [shell]);
  await r.call({ ...go, mode: "quit" });
  r.dialogs.length = 0;
  await r.call({ ...go, mode: "resume" }, false);
  assert.match(JSON.stringify(r.dialogs[0]!.spec), /clear|unsent|draft|erase/);
});

// ---- foreground identity ----------------------------------------------------------------------------------------------------------------

test("foreground: another program takes the terminal during the key calls, Enter is not sent", async (t) => {
  const r = rig(t, [shell]);
  const hc = r.d.hc;
  r.d.hc = async (a, ...rest) => {
    const h = await hc(a, ...rest);
    if (r.keys.length === 5) r.st.get(UUID_A)!.fg = 777;
    return h;
  };
  await r.call(go);
  assert.ok(!r.keys.includes("t1 enter"));
});

test("foreground: the last read before the exit key shows another program, no key", async (t) => {
  const r = rig(t, [shell]);
  editGets(r, (h, n) => {
    if (n === 3) {
      h.status.app = "editor";
      h.foreground.pid = 777;
    }
  });
  await r.call({ ...go, mode: "quit" });
  assert.deepEqual(r.keys, []);
});

test("foreground: a round must be the foreground process of its terminal", async (t) => {
  const r = rig(t, [round]);
  editGets(r, (h) => {
    h.foreground.pid = 777;
  });
  await r.call({ ...go, mode: "quit" });
  assert.deepEqual(r.keys, []);
});

test("foreground: another process owns the terminal after the quit poll, only the exit key was sent", async (t) => {
  const r = rig(t, [shell]);
  editGets(r, (h, n) => {
    if (n === 5) h.pid = h.foreground.pid = 777;
  });
  await r.call(go);
  assert.equal(r.keys.length, 1);
});

test("cancel: an abort while the last read before the first exit key is pending sends no key", async (t) => {
  const r = rig(t, [shell]);
  const ac = new AbortController();
  editGets(r, (_h, n) => {
    if (n === 3) ac.abort();
  });
  await r.call({ ...go, mode: "quit" }, true, ac.signal);
  assert.deepEqual(r.keys, []);
});

// ---- remote state -----------------------------------------------------------------------------------------------------------------------

const hcAnswering = (stdout: Buffer) => async () => ({ code: 0, stdout, stderr: "", overflow: false, timedOut: false });

test("remote state: a failed state command cannot authorize an action from its stdout", async (t) => {
  const r = rig(t, [shell]);
  const stdout = Buffer.from(JSON.stringify({ code: 1, stdout: Buffer.from(JSON.stringify(r.facts())).toString("base64") }));
  const fr = await ops.remoteFacts(hcAnswering(stdout), "box", ["foreman"]);
  assert.equal(fr.ok, false);
});

test("remote state: facts that lack a field are rejected before use", async (t) => {
  const r = rig(t, [shell]);
  const f: Json = r.facts();
  delete f.alive;
  const stdout = Buffer.from(JSON.stringify({ code: 0, stdout: Buffer.from(JSON.stringify(f)).toString("base64") }));
  const fr = await ops.remoteFacts(hcAnswering(stdout), "box", ["foreman"]);
  assert.equal(fr.ok, false);
});

test("remote state: the configured dispatcher words (dotted machine name, spaces in a path) are used as argv", async () => {
  const cfg = { "box.example": { foremanArgv: ["/opt/bin/foreman"] }, box: { foremanArgv: ["powershell.exe", "-File", "C:/Program Files/foreman.ps1"] } };
  for (const machine of ["box.example", "box"]) {
    const a = ops.machineArgv(cfg, machine);
    assert.ok(a.ok);
    let seen: string[] = [];
    await ops.remoteFacts(async (args) => {
      seen = args;
      return { code: 1, stdout: Buffer.alloc(0), stderr: "", overflow: false, timedOut: false };
    }, machine, a.ok ? a.argv : []);
    assert.deepEqual(seen.slice(seen.indexOf("--") + 1, -3), (cfg as Record<string, { foremanArgv: string[] }>)[machine]!.foremanArgv);
  }
});

test("remote state: the verification deadline includes the time spent in remote requests", async (t) => {
  const r = rig(t, [shell]);
  remote(r);
  let ms = 0;
  r.d.now = () => NOW + ms;
  r.d.sleep = async (n) => {
    ms += n;
  };
  const facts = r.d.facts;
  r.d.facts = async (m, sig) => {
    if (r.keys.at(-1) === "box/t1 enter") {
      ms += 30000;
      return { ok: false, why: "unreachable" };
    }
    return facts(m, sig);
  };
  await r.call(there);
  assert.ok(ms <= 62000, `elapsed ${ms} ms`);
});

// ---- rounds -----------------------------------------------------------------------------------------------------------------------------

test("rounds: a remote round without a restart route on the caller's side is not quit", async (t) => {
  const r = rig(t, [round]);
  remote(r);
  const x = await r.call(there);
  assert.equal(r.keys.length, 0, x.text);
});

test("rounds: a remote round that lost hc after the key is not reported as quit", async (t) => {
  const r = rig(t, [{ ...round, ignoreQuit: true }]);
  lostHc(r);
  const x = await r.call({ sessions: ["alpha@box"], mode: "quit" });
  assert.ok(r.alive.has(101));
  assert.notEqual(x.lines?.[0]?.outcome, "quit", x.text);
});

test("rounds: a mirrored remote round (parent id@machine) gets the printed command and no key in restart, quit and resume modes", async (t) => {
  for (const mode of ["restart", "quit", "resume"] as const) {
    const r = rig(t, [{ ...round, parent: "top@here" }]);
    remote(r, [{ machine: "box", child: "child-alpha", label: "alpha", parent: "top", parentAddress: "top@here", status: "open", handoffName: "test-round", hc: { address: "box/t1" } }]);
    const x = await r.call({ sessions: ["alpha@box"], mode });
    assert.deepEqual(r.keys, [], `${mode}: ${x.text}`);
    assert.deepEqual(r.restarts, [], mode);
    if (mode !== "resume") assert.match(x.text, /foreman session restart alpha@box/, mode); // resume has no quit-list entry to print
  }
});

test("rounds: a round whose parent is id@machine on its own machine is not restartable there, it gets the printed command", async (t) => {
  const r = rig(t, [{ ...round, parent: "top@here" }]);
  remote(r);
  const x = await r.call(there);
  assert.equal(r.keys.length, 0);
  assert.deepEqual(r.restarts, []);
  assert.match(x.text, /foreman session restart alpha@box/);
});

test("rounds: the registry folder must equal the folder shown in the dialog", async (t) => {
  const r = rig(t, [round]);
  r.registry[0]!.cwd = `${r.cwd}-other`;
  const x = await r.call(go);
  assert.equal(r.keys.length, 0, x.text);
  assert.deepEqual(r.restarts, []);
});

// ---- quit list --------------------------------------------------------------------------------------------------------------------------

test("quit list: the exit key was delivered but the answer timed out, the entry stays", async (t) => {
  const r = rig(t, [shell]);
  const hc = r.d.hc;
  r.d.hc = async (a, ...rest) => {
    const h = await hc(a, ...rest);
    return a[0] === "keys" ? { ...h, code: null, timedOut: true } : h;
  };
  const x = await r.call(go);
  assert.ok(r.st.get(UUID_A)!.dead);
  assert.equal(ops.readQuitList(r.d).length, 1, x.text);
});

test("quit list: hc is lost after the shell exited, the entry stays and the outcome is not-verified", async (t) => {
  const r = rig(t, [shell]);
  lostHc(r);
  const x = await r.call(go);
  assert.ok(r.st.get(UUID_A)!.dead);
  assert.equal(ops.readQuitList(r.d).length, 1, x.text);
  assert.equal(x.lines![0]!.outcome, "quit-unverified");
});

test("quit list: a session that did not quit is removed from the list", async (t) => {
  const r = rig(t, [{ ...shell, ignoreQuit: true }]);
  const x = await r.call(go);
  assert.equal(ops.readQuitList(r.d).length, 0, x.text);
  assert.equal(x.lines![0]!.outcome, "did-not-quit");
});

// ---- lock -------------------------------------------------------------------------------------------------------------------------------

test("lock: a second taker that runs completely while the first evaluates the stale lock does not also win", (t) => {
  const r = rig(t, []);
  assert.ok(ops.takeLock({ ...r.d, now: () => NOW - 1_000_000 }));
  let inner = false;
  // the hook runs while the outer taker looks at the stale lock: the whole second take happens in that window
  const outer = ops.takeLock({ ...r.d, pidAlive: () => {
    inner = ops.takeLock(r.d);
    return true;
  } });
  assert.equal(Number(inner) + Number(outer), 1, `inner ${inner}, outer ${outer}`);
});

test("lock: the taker that made the newer generation keeps it while a slower taker finishes", (t) => {
  const r = rig(t, []);
  assert.ok(ops.takeLock({ ...r.d, now: () => NOW - 1_000_000 }));
  let slow = true;
  let fast = false;
  slow = ops.takeLock({ ...r.d, pidAlive: () => {
    fast = ops.takeLock(r.d);
    return false;
  } });
  assert.equal(Number(fast) + Number(slow), 1, `fast ${fast}, slow ${slow}`);
  assert.ok(ops.lockHeld(r.d), "the winner's lock is held afterwards");
});

// ---- round code stamp -------------------------------------------------------------------------------------------------------------------

test("round stamp: a restarted round whose live file still reports the old code is not verified", async (t) => {
  const r = rig(t, [round]);
  const restart = r.d.restart;
  r.d.restart = async (target) => {
    const y = await restart(target);
    r.st.get(UUID_A)!.stamp = OLD;
    return y;
  };
  const x = await r.call(go);
  assert.match(x.text, /not verified|older code/);
  assert.notEqual(x.lines![0]!.outcome, "restarted");
});

test("round stamp: a restarted round whose live file reports the installed code is verified", async (t) => {
  const r = rig(t, [round]);
  const x = await r.call(go);
  assert.deepEqual(r.restarts.length, 1);
  assert.equal(r.st.get(UUID_A)!.stamp, NEW);
  assert.doesNotMatch(x.text, /not verified|older code/);
});
