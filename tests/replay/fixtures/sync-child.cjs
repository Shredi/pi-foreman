// Stand-in Pi blocks in a native synchronous spawn; the child holds the project until released.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const gate = process.argv[2];
if (process.argv[3] === "child") {
  const fd = fs.openSync("sync-child-handle", "w");
  fs.writeFileSync(path.join(gate, "sync-child-pid"), String(process.pid));
  const deadline = Date.now() + 120_000; // Only ends a child whose test died: the process listing before the release may take 30 s.
  const timer = setInterval(() => {
    // The test removes the gate directory at its end, possibly before this sees the release file in it.
    if (fs.existsSync(gate) && !fs.existsSync(path.join(gate, "sync-child-release")) && Date.now() < deadline) return;
    fs.closeSync(fd);
    clearInterval(timer);
  }, 20);
} else {
  spawnSync(process.execPath, [__filename, gate, "child"], { stdio: "ignore", windowsHide: true });
}
