// endGroup when the freeze fails with EPERM (macOS: a group of unreaped zombies): an empty `pgrep -g` means an empty group.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { endGroup } from "../scriptrun.ts";
import type { GroupExec } from "../scriptrun.ts";

const eperm = (): never => {
  throw Object.assign(new Error("EPERM"), { code: "EPERM" });
};

test("endGroup: EPERM at the freeze and pgrep exit 1 without output: empty group (undefined)", async () => {
  const signals: unknown[] = [];
  const kill = (pid: number, sig: NodeJS.Signals | number) => {
    signals.push(sig);
    if (sig === "SIGSTOP") eperm();
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  };
  const exec: GroupExec = async () => ({ code: 1, stdout: "" });
  assert.equal(await endGroup(4242, "linux", { exec, kill }), undefined);
});

test("endGroup: EPERM at the freeze and pgrep lists members: unknown, and the group is still killed", async () => {
  const signals: unknown[] = [];
  const kill = (pid: number, sig: NodeJS.Signals | number) => {
    signals.push(sig);
    if (sig === "SIGSTOP") eperm();
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  };
  const exec: GroupExec = async () => ({ code: 0, stdout: "900001\n" });
  const l = await endGroup(4242, "linux", { exec, kill });
  assert.equal(l?.unknown, true);
  assert.ok(signals.includes("SIGKILL"));
});

test("endGroup: EPERM at the freeze and a failed pgrep: unknown, still killed", async () => {
  const signals: unknown[] = [];
  const kill = (pid: number, sig: NodeJS.Signals | number) => {
    signals.push(sig);
    if (sig === "SIGSTOP") eperm();
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  };
  const exec: GroupExec = async () => ({ code: null, stdout: "", failed: true });
  const l = await endGroup(4242, "linux", { exec, kill });
  assert.equal(l?.unknown, true);
  assert.ok(signals.includes("SIGKILL"));
});

// A real group whose only member was SIGKILLed and is not reaped (its parent never waits): macOS answers EPERM to signals for it.
const hasPython = process.platform === "darwin" && spawnSync("python3", ["-I", "-c", "pass"]).status === 0;
const ZOMBIE_PARENT = [
  "import os, sys, time",
  "r, w = os.pipe()",
  "pid = os.fork()",
  "if pid == 0:",
  "    os.setpgid(0, 0)",
  "    os.write(w, b'x')",
  "    time.sleep(100)",
  "    os._exit(0)",
  "os.read(r, 1)",
  "print(pid, flush=True)",
  "time.sleep(100)",
].join("\n");

test("endGroup: a real group of one unreaped zombie is empty (darwin)", { skip: !hasPython && "needs macOS and python3" }, async () => {
  const parent = spawn("python3", ["-I", "-c", ZOMBIE_PARENT], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const pgid = await new Promise<number>((res, rej) => {
      parent.stdout!.once("data", (b: Buffer) => res(Number(String(b).trim())));
      parent.once("error", rej);
      parent.once("exit", () => rej(new Error("parent exited early")));
    });
    assert.ok(Number.isInteger(pgid) && pgid > 1, `pgid ${pgid}`);
    process.kill(pgid, "SIGKILL"); // the python parent never waits: the child stays a zombie and the sole member of its group
    let code: string | undefined;
    // polls up to ~10 s, ends at once on EPERM: a loaded runner may need longer than 1 s for the SIGKILL to land
    for (let i = 0; i < 500 && code !== "EPERM"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      try {
        process.kill(-pgid, 0);
      } catch (e) {
        code = (e as NodeJS.ErrnoException).code;
      }
    }
    assert.equal(code, "EPERM", "the group is a zombie-only group");
    assert.equal(await endGroup(pgid), undefined);
  } finally {
    parent.kill("SIGKILL");
  }
});
