import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LiveState, liveDir, type LiveFile } from "../livestate.ts";
import { needPython } from "./_parity.ts";
import { trackedTmp } from "./_tmpbase.ts";

const GAP = 1000;
function start() {
  const dir = trackedTmp("pf-live-rename-");
  const live = LiveState.start({ agentDir: dir, sessionId: "s", cwd: dir, mode: "rpc", env: {} }, () => [])!;
  const file = path.join(liveDir(dir), "s.json");
  const read = () => (JSON.parse(fs.readFileSync(file, "utf8")) as LiveFile).state;
  return { dir, live, file, read };
}

function inject(t: TestContext, fail: () => string | undefined) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 100_000 });
  const rig = start();
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    const code = to === rig.file ? fail() : undefined;
    if (code) throw Object.assign(new Error(code), { code });
    rename(from, to);
  });
  t.after(() => rig.live.stop());
  return { ...rig, attempts: () => mock.mock.callCount(), tick: (ms = GAP) => t.mock.timers.tick(ms) };
}

test("one live write gets past three sharing refusals; stop gets its last state on disk", (t) => {
  let failures = 3;
  const { live, read, attempts, tick } = inject(t, () => failures-- > 0 ? "EPERM" : undefined);
  live.setBlocked(true);
  live.flush();
  assert.equal(attempts(), 4);
  assert.equal(read(), "blocked");
  failures = 1;
  live.stop();
  assert.equal(attempts(), 6);
  assert.equal(read(), "done");
  tick();
  assert.equal(attempts(), 6);
});

for (const [label, code, perWrite, failedWrites] of [["one sharing failure", "EPERM", 8, 1], ["two sharing failures", "EPERM", 8, 2], ["ENOSPC", "ENOSPC", 1, 1]] as const) {
  test(`${label} reschedules live writes until blocked is on disk`, (t) => {
    let remaining = perWrite * failedWrites;
    const { live, read, attempts, tick } = inject(t, () => remaining-- > 0 ? code : undefined);
    live.setBlocked(true);
    assert.doesNotThrow(() => live.flush());
    assert.equal(read(), "idle");
    for (let i = 0; i < failedWrites; i++) {
      assert.equal(attempts(), (i + 1) * perWrite);
      tick(GAP - 1);
      assert.equal(read(), "idle");
      tick(1);
    }
    assert.equal(read(), "blocked");
    assert.equal(attempts(), failedWrites * perWrite + 1);
  });
}

test("a slow write failure waits a gap instead of reentering write in the same turn", (t) => {
  let first = true;
  const { live, read, attempts, tick } = inject(t, () => {
    if (!first) return;
    first = false;
    t.mock.timers.setTime(Date.now() + GAP + 1);
    return "ENOSPC";
  });
  live.setBlocked(true);
  live.flush();
  assert.equal(attempts(), 1);
  assert.equal(read(), "idle");
  tick(GAP - 1);
  assert.equal(attempts(), 1);
  tick(1);
  assert.equal(attempts(), 2);
  assert.equal(read(), "blocked");
});

test("a failed answer write does not add a timer when touch already scheduled one", (t) => {
  let first = true;
  const { live, read, attempts, tick } = inject(t, () => {
    if (!first) return;
    first = false;
    return "ENOSPC";
  });
  live.setBlocked(true);
  live.recordAnswer("dialog", "answered");
  assert.equal(attempts(), 1);
  tick();
  assert.equal(read(), "blocked");
  assert.equal(attempts(), 2);
  tick();
  assert.equal(attempts(), 2);
});

test("touch after the gap still writes immediately", (t) => {
  const { live, read, attempts, tick } = inject(t, () => undefined);
  tick(GAP + 1);
  live.setBlocked(true);
  assert.equal(read(), "blocked");
  assert.equal(attempts(), 1);
});

test("persistent failure tries once per gap and stops retrying after stop", (t) => {
  const { live, attempts, read, tick } = inject(t, () => "ENOSPC");
  live.setBlocked(true);
  live.flush();
  for (let i = 1; i <= 3; i++) {
    assert.equal(attempts(), i);
    tick(GAP - 1);
    assert.equal(attempts(), i);
    tick(1);
  }
  assert.equal(read(), "idle");
  assert.equal(attempts(), 4);
  live.stop();
  assert.equal(attempts(), 5);
  tick(3 * GAP);
  assert.equal(attempts(), 5);
});

// A real reader which does not share delete on Windows. The short synchronous
// wait in the first case lets the external reader close while write() is still on the stack.
const HOLD_FILE = `
import pathlib, sys, time
file, held, release, closed = map(pathlib.Path, sys.argv[1:])
with file.open('rb'):
    held.touch()
    end = time.monotonic() + 15
    while not release.exists() and time.monotonic() < end:
        time.sleep(0.001)
closed.touch()
`;

for (const inline of [true, false]) {
  test(`Windows live write recovers when a real reader closes ${inline ? "during rename retry" : "after write returns"}`, {
    skip: process.platform !== "win32" && "Windows file-sharing semantics",
  }, async (t) => {
    const py = await needPython(t);
    if (!py) return;
    const { dir, live, file, read } = start();
    const held = path.join(dir, "held");
    const release = path.join(dir, "release");
    const closed = path.join(dir, "closed");
    const reader = spawn(py.executable, ["-B", "-c", HOLD_FILE, file, held, release, closed], { stdio: "ignore", windowsHide: true });
    const ended = new Promise((resolve) => {
      reader.once("error", () => resolve(null));
      reader.once("exit", resolve);
    });
    const rename = fs.renameSync;
    const codes: (string | undefined)[] = [];
    const spy = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      try {
        rename(from, to);
      } catch (e) {
        if (to === file) {
          codes.push((e as NodeJS.ErrnoException).code);
          if (inline && codes.length === 1) {
            fs.writeFileSync(release, "");
            const end = Date.now() + 5000;
            const flag = new Int32Array(new SharedArrayBuffer(4));
            while (!fs.existsSync(closed) && Date.now() < end) Atomics.wait(flag, 0, 0, 5);
          }
        }
        throw e;
      }
    });
    try {
      for (const until = Date.now() + 10_000; !fs.existsSync(held) && Date.now() < until;) await sleep(20);
      assert.ok(fs.existsSync(held), "the real reader opened the presence file");
      live.setBlocked(true);
      live.flush();
      assert.match(codes[0] ?? "", /^(EPERM|EACCES|EBUSY)$/);
      if (inline) {
        assert.ok(fs.existsSync(closed), "the reader closed before write returned");
      } else {
        assert.equal(read(), "idle");
        fs.writeFileSync(release, "");
        assert.equal(await ended, 0);
        for (const until = Date.now() + 5000; read() !== "blocked" && Date.now() < until;) await sleep(20);
      }
      assert.equal(read(), "blocked");
    } finally {
      fs.writeFileSync(release, "");
      await ended;
      spy.mock.restore();
      live.stop();
    }
  });
}
