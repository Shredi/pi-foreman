// Gate the real shutdown writers until the test observes the rig probing their PID.
const fs = require("node:fs");
const path = require("node:path");
const { getCompileCacheDir, flushCompileCache } = require("node:module");
const script = path.basename(process.argv[1] ?? "");
function waitForRelease(gate) {
  const release = path.join(gate, "release");
  const expires = Date.now() + 120_000; // Only ends a process whose test died: it must outlast the 15 s wait of Rig.close, else it ends on its own under load.
  const delay = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(release) && Date.now() < expires) Atomics.wait(delay, 0, 0, 10);
}

const writerGate = process.env.REPLAY_CACHE_WRITER_GATE;
if (writerGate && script === "foreman_test_run.mjs" && process.argv.includes("--stop-owner")) {
  fs.writeFileSync(path.join(writerGate, "writer-pid"), String(process.pid));
  waitForRelease(writerGate);
  require(path.join(writerGate, "unique-module.cjs"));
  flushCompileCache();
  process.on("exit", () => fs.writeFileSync(path.join(writerGate, "writer-exiting"), getCompileCacheDir() ?? ""));
}

const brokerGate = process.env.REPLAY_CACHE_BROKER_GATE;
if (brokerGate && script === "broker.ts") {
  // On POSIX, the real broker handles SIGTERM and calls process.exit after cleanup.
  const exit = process.exit;
  process.exit = function (code) {
    waitForRelease(brokerGate);
    fs.writeFileSync(path.join(brokerGate, "broker-exiting"), String(process.pid));
    return exit(code);
  };
}
