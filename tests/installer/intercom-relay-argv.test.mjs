// hcRelayArgv: the own crossMachine.remoteArgv, path resolution and the skip reason (runs on every OS).
import { test } from "node:test";
import assert from "node:assert/strict";
import { hcRelayArgv } from "../../setup.mjs";

test("a win32 backslash path becomes forward slashes", () => {
  const r = hcRelayArgv("C:\\Users\\me\\.pi\\agent", { platform: "win32", realpath: (p) => p, execPath: "C:\\Program Files\\nodejs\\node.exe" });
  assert.equal(r.reason, undefined);
  assert.deepEqual(r.argv, ["C:/Program Files/nodejs/node.exe", "C:/Users/me/.pi/agent/intercom/relay.mjs"]);
});

test("an 8.3 short name is expanded through the resolver", () => {
  const long = (p) => p.replace("RUNNER~1", "runneradmin");
  const r = hcRelayArgv("C:\\Users\\RUNNER~1\\Temp\\agent", { platform: "win32", realpath: long, execPath: "C:\\node\\node.exe" });
  assert.deepEqual(r.argv, ["C:/node/node.exe", "C:/Users/runneradmin/Temp/agent/intercom/relay.mjs"]);
});

test("a path with ~ that cannot be resolved yields a skip reason, no argv", () => {
  const r = hcRelayArgv("C:\\Users\\RUNNER~1\\Temp\\agent", { platform: "win32", realpath: () => { throw new Error("ENOENT"); }, execPath: "C:\\node\\node.exe" });
  assert.equal(r.argv, undefined);
  assert.match(r.reason, /RUNNER~1.*cannot be used as crossMachine\.remoteArgv/);
});
