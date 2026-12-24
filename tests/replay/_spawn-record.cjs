// The spawning parent records the PID before it can exit, even for an unref'd child.
"use strict";
const { ChildProcess } = require("node:child_process");
const { appendFileSync } = require("node:fs");

const record = process.env.FOREMAN_REPLAY_PID_FILE;
if (record) {
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const result = spawn.call(this, options);
    if (this.pid > 0) {
      try {
        appendFileSync(record, `${this.pid}\n`);
      } catch {
        // Teardown bookkeeping must not change whether the spawn succeeds.
      }
    }
    return result;
  };
}
