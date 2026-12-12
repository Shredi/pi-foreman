// endGroup when the freeze fails with EPERM (macOS: a group of unreaped zombies): an empty `pgrep -g` means an empty group.
import { test } from "node:test";
import assert from "node:assert/strict";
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
