// The spawning parent records the PID before it can exit, even for an unref'd child.
"use strict";
const { ChildProcess } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const { basename } = require("node:path");

const record = process.env.FOREMAN_REPLAY_PID_FILE;
if (record) {
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const result = spawn.call(this, options);
    if (this.pid > 0) {
      try {
        const file = basename(options.file);
        const entry = options.args?.[1];
        const command = /^node(?:\.exe)?$/i.test(file) && entry && !entry.startsWith("-")
          ? `${file} ${basename(entry)}` : file;
        appendFileSync(record, `${this.pid}\t${command.replace(/[\t\r\n]/g, " ")}\n`);
      } catch {
        // Teardown bookkeeping must not change whether the spawn succeeds.
      }
    }
    return result;
  };
}
