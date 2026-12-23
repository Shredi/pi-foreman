import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import * as opener from './opener.js';

const launcher = fileURLToPath(new URL('./float-view.mjs', import.meta.url));
const env = { ...process.env, HERDR_ENV: 'legacy', HERDR_PANE_ID: 'legacy-pane', HC_TERMINAL_ID: 't9' };
const windows = process.platform === 'win32';

function windowsLauncher(dir, sentinel) {
  const mod = join(dir, 'mods', 'pi-foreman');
  mkdirSync(mod, { recursive: true });
  copyFileSync(launcher, join(mod, 'float-view.mjs'));
  const [, ...args] = opener.floatViewerArgv('win32', dir, process.execPath, sentinel);
  return [process.execPath, ...args];
}

test('both float launchers keep punctuated paths positional', () => {
  const unix = "/App Files/quotes' mixed; & (test)";
  const bin = unix + '/browser';
  const go = opener.floatSignalPath(unix, 'token');
  const sh = opener.floatViewerArgv('darwin', unix, bin, go);
  assert.deepEqual(sh.slice(0, 2), ['sh', '-c']);
  assert.equal(sh[2].includes(unix), false);
  assert.deepEqual(sh.slice(3), ['_', bin, go]);
  const win = String.raw`C:\App Files\A&B (test)`;
  const exe = `${win}\\browser.exe`;
  const signal = opener.floatSignalPath(win, 'token');
  assert.deepEqual(opener.floatViewerArgv('win32', win, exe, signal), ['node', `${win}\\mods\\pi-foreman\\float-view.mjs`, exe, `${win}\\mods\\pi-foreman\\cache\\float-go-token`]);
});


test('Node launcher polls for the sentinel, unlinks it, then starts ownerless view with a clean environment', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'foreman float '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sentinel = join(dir, 'go file');
  // Node as the native browser executable: it executes the file named by argv[0], `view`.
  writeFileSync(join(dir, 'view'), `const ok = process.argv.length === 2 &&
    process.env.HC_TERMINAL_ID === 't9' && !('HERDR_ENV' in process.env) && !('HERDR_PANE_ID' in process.env);
    process.exit(ok ? 17 : 90);`);
  const child = spawn(process.execPath, [launcher, process.execPath, sentinel], { cwd: dir, env, stdio: 'inherit' });
  const done = once(child, 'exit');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(child.exitCode, null, 'viewer waits until signalled');
  writeFileSync(sentinel, '1');
  assert.deepEqual(await done, [17, null]);
  assert.equal(existsSync(sentinel), false);
});

test('platform launcher clears the legacy env and consumes the sentinel before exec', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'foreman float '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sentinel = join(dir, 'go file');
  let argv;
  if (windows) {
    writeFileSync(join(dir, 'view'), `const ok = process.argv.length === 2 &&
      process.env.HC_TERMINAL_ID === 't9' && !('HERDR_ENV' in process.env) && !('HERDR_PANE_ID' in process.env) &&
      !require('node:fs').existsSync(process.env.SENTINEL);
      if (ok) process.stdout.write('started'); else process.exitCode = 90;`);
    argv = windowsLauncher(dir, sentinel);
  } else {
    const bin = join(dir, 'browser binary');
    writeFileSync(bin, '#!/bin/sh\n[ -z "${HERDR_ENV+x}${HERDR_PANE_ID+x}" ] && [ "$HC_TERMINAL_ID" = t9 ] && [ "$#" = 1 ] && [ "$1" = view ] && [ ! -e "$SENTINEL" ] && printf started', { mode: 0o700 });
    argv = opener.floatViewerArgv(process.platform, dir, bin, sentinel);
  }
  writeFileSync(sentinel, '1');
  const [command, ...args] = argv;
  assert.equal(execFileSync(command, args, { cwd: dir, env: { ...env, SENTINEL: sentinel }, encoding: 'utf8' }), 'started');
});

test('launchers self-exit without executing view when no sentinel arrives', { timeout: 19000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'foreman float '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, 'missing');
  writeFileSync(join(dir, 'view'), 'process.exit(90)');
  if (!windows) {
    const bin = join(dir, 'browser');
    writeFileSync(bin, '#!/bin/sh\nexit 90', { mode: 0o700 });
    // Simulate an integer-only sleep without waiting another 15 s.
    const calls = join(dir, 'sleeps');
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\n[ "$1" = 1 ] || exit 1\nprintf "." >> "$SLEEPS"', { mode: 0o700 });
    const [sh, ...args] = opener.floatViewerArgv(process.platform, dir, bin, missing);
    assert.throws(() => execFileSync(sh, args, { env: { ...env, SLEEPS: calls, PATH: `${dir}:/bin:/usr/bin` } }), { status: 1 });
    assert.equal(readFileSync(calls, 'utf8').length, 15);
  }
  const [command, ...args] = windows ? windowsLauncher(dir, missing) : [process.execPath, launcher, process.execPath, missing];
  const child = spawn(command, args, { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe'] });
  const start = Date.now();
  assert.deepEqual(await once(child, 'exit'), [1, null]);
  assert.ok(Date.now() - start >= 14900, 'the process waited rather than immediately failing');
  assert.equal(child.stderr.read()?.toString() ?? '', '');
});

test('Node launcher propagates the viewer signal on Unix and viewer exit code on Windows', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'foreman float '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sentinel = join(dir, 'go file');
  writeFileSync(sentinel, '1');
  writeFileSync(join(dir, 'view'), windows ? 'process.exit(17)' : 'process.kill(process.pid, "SIGTERM")');
  const [command, ...args] = windows ? windowsLauncher(dir, sentinel) : [process.execPath, launcher, process.execPath, sentinel];
  const child = spawn(command, args, { cwd: dir, env, stdio: 'inherit' });
  assert.deepEqual(await once(child, 'exit'), windows ? [17, null] : [null, 'SIGTERM']);
});
