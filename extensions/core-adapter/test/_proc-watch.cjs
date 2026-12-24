// Process watch for the spawn guard of scripts/foreman_test_run.mjs, loaded through `--require` in the run's NODE_OPTIONS (CJS, so it
// also runs in the `node --test` runner and in node descendants). Active only when the wrapper names a directory in FOREMAN_SPAWN_COUNT_DIR.
// Title watch: a process whose process.title changed writes title-<pid>.json (with its test file and whether it is npm/npx) into that directory, found by an
// unref'd 1 s check (so a process killed by a signal after its first second is still recorded) or at exit. Only npm/npx started with
// FOREMAN_SPAWN_GUARD_EXEMPT=1 (set by the installer shim on its forwarded npm) skips the title record.
// Parent watch: when FOREMAN_TEST_WRAPPER_PID is set, the same check exits the process once the wrapper is gone.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const DIR = process.env.FOREMAN_SPAWN_COUNT_DIR;
if (DIR) {
  const startTitle = process.title;
  let written = false;

  const script = process.argv[1];
  const basename = script ? path.basename(script) : "-";
  // NODE_TEST_CONTEXT is also inherited by grandchildren. Only replace the runner's label, not a test file's label.
  const runnerLabel = "test runner";
  const isRunner = process.execArgv.includes("--test");
  if (isRunner) {
    process.env.FOREMAN_TEST_FILE = runnerLabel;
  } else if (script && process.env.NODE_TEST_CONTEXT === "child-v8" && process.env.FOREMAN_TEST_FILE === runnerLabel) {
    const rel = path.relative(process.cwd(), script);
    process.env.FOREMAN_TEST_FILE = rel.startsWith("..") || path.isAbsolute(rel) ? basename : rel;
  }
  const npmCommand = /^(npm|npx)(?:-cli\.js)?$/i.exec(basename)?.[1]?.toLowerCase();
  const exemptTitle = npmCommand && process.env.FOREMAN_SPAWN_GUARD_EXEMPT === "1";

  const checkTitle = () => {
    if (exemptTitle || written || process.title === startTitle) return;
    written = true;
    try {
      const label = process.env.FOREMAN_TEST_FILE;
      const file = label || (isRunner ? runnerLabel : basename);
      fs.writeFileSync(path.join(DIR, `title-${process.pid}.json`), JSON.stringify({
        titled: true, file, ...(npmCommand && { command: npmCommand, fromTestFile: Boolean(label && label !== runnerLabel) }),
      }));
    } catch {}
  };

  process.on("exit", checkTitle);

  const wrapperPid = Number(process.env.FOREMAN_TEST_WRAPPER_PID);
  const watchParent = Number.isInteger(wrapperPid) && wrapperPid > 0;
  setInterval(() => {
    checkTitle();
    if (!watchParent) return;
    try {
      process.kill(wrapperPid, 0);
    } catch (e) {
      if (e && e.code === "ESRCH") {
        process.stderr.write(`foreman_test_run: wrapper pid ${wrapperPid} is gone, stopping pid ${process.pid}\n`);
        process.exit(1);
      }
    }
  }, 1000).unref();
}
