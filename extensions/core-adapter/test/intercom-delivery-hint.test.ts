// intercomDeliveryHint (intercomguard.ts): the one hint line for a failed cross-machine send over hc, structured fields only.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { intercomDeliveryHint } from "../intercomguard.ts";
import { trackedTmp } from "./_tmpbase.ts";

const FAILED = { error: true, crossMachine: false };

function agentDir(config: unknown): string {
  const dir = trackedTmp("pf-hint-");
  if (config !== null) {
    fs.mkdirSync(path.join(dir, "intercom"), { recursive: true });
    fs.writeFileSync(path.join(dir, "intercom", "config.json"), JSON.stringify(config));
  }
  return dir;
}
const HC = { crossMachine: { transport: "hc" } };

test("send and handover to name@machine over hc get the hint with the config path and the machine", () => {
  const dir = agentDir(HC);
  for (const action of ["send", "handover"]) {
    const hint = intercomDeliveryHint("intercom", { action, to: "worker@<machine>", message: "x" }, FAILED, dir);
    assert.equal(hint, `pi-foreman: check crossMachine.machines.<machine>.remoteArgv (fallback crossMachine.remoteArgv) in ${path.join(dir, "intercom", "config.json")}; run foreman doctor`);
  }
});

test("no hint for a local target, success, ask, another tool, or the wrong details", () => {
  const dir = agentDir(HC);
  const send = { action: "send", to: "worker@m", message: "x" };
  assert.equal(intercomDeliveryHint("intercom", { action: "send", to: "worker", message: "x" }, FAILED, dir), undefined);
  assert.equal(intercomDeliveryHint("intercom", send, { delivered: true, crossMachine: true }, dir), undefined);
  assert.equal(intercomDeliveryHint("intercom", { ...send, action: "ask" }, FAILED, dir), undefined);
  assert.equal(intercomDeliveryHint("bash", send, FAILED, dir), undefined);
  assert.equal(intercomDeliveryHint("intercom", send, { error: true }, dir), undefined);
  assert.equal(intercomDeliveryHint("intercom", send, undefined, dir), undefined);
});

test("no hint when the transport is not hc or the config is absent", () => {
  const send = { action: "send", to: "worker@m", message: "x" };
  for (const cfg of [null, {}, { crossMachine: { transport: "herdr" } }]) assert.equal(intercomDeliveryHint("intercom", send, FAILED, agentDir(cfg)), undefined);
});

test("no hint for a refusal before delivery: noWake, openProjectPaneIfMissing, cwd, attachments, replyTo, supersedes, retryOf", () => {
  const dir = agentDir(HC);
  for (const extra of [{ noWake: true }, { openProjectPaneIfMissing: true }, { cwd: "/x" }, { attachments: [{}] }, { replyTo: "id" }, { supersedes: "id" }, { retryOf: "id" }]) {
    assert.equal(intercomDeliveryHint("intercom", { action: "send", to: "worker@m", message: "x", ...extra }, FAILED, dir), undefined, JSON.stringify(extra));
  }
});

test("no hint for a target with two @ or whitespace or an empty part", () => {
  const dir = agentDir(HC);
  for (const to of ["a@b@c", "a b@m", "a@m x", "@m", "a@"]) assert.equal(intercomDeliveryHint("intercom", { action: "send", to, message: "x" }, FAILED, dir), undefined, to);
});
