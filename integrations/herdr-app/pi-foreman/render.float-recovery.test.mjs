import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./stubs-hooks.mjs', import.meta.url);
const { exec, world } = await import('./stubs.mjs');
const { default: Mod } = await import('./main.js');
const { floatSignalPath } = await import('./opener.js');
const KEY = 'pi-foreman.floatOwner';
const SEEN = 'pi-foreman.seen';
const page = { id: 'plan', kind: 'plan', file: 'plan.html', version: 1 };
const child = { address: 't2', mk: 'local', dir: '/show/child', label: 'Worker' };
const ok = (stdout = '') => ({ code: 0, stdout });
const gone = { code: 3, stdout: '', stderr: '{"error":{"kind":"not_found"}}' };
const tick = () => new Promise(setImmediate);
const record = () => Object.values(world.shared[KEY].viewers)[0];
const labels = (token, address = child.address) => ({ 'pi-foreman-role': 'float-viewer', 'pi-foreman-child': address, 'pi-foreman-token': token });
const kills = () => world.runCalls.filter(([cmd]) => cmd === 'terminal.kill');
const coreKills = () => world.execCalls.filter(([cmd, args]) => cmd === 'hc' && args[0] === 'kill').map(([, args]) => args);
const gets = () => world.execCalls.filter(([cmd, args]) => cmd === 'hc' && args[0] === 'get').map(([, args]) => args);
const gc = () => world.execCalls.filter(([cmd, args]) => cmd === 'herdr-web-browser' && ['--json', 'tabs'].includes(args[0])).map(([, args]) => args);
const gcCalls = [['--json', 'status'], ['tabs']];

function setup() {
  const sleeping = [];
  const cx = { spawn: f => f(cx), notify() {}, timer: { every() {} }, sleep: ms => new Promise(r => sleeping.push([ms, r])) };
  const advance = async ms => {
    for (const [delay, r] of sleeping.splice(0)) if (delay <= ms) r(); else sleeping.push([delay, r]);
    await tick();
  };
  const boot = (props = {}) => {
    const m = Object.create(Mod.prototype);
    m.poll = m.pollPrs = m.pollWatch = m.ensurePages = () => {};
    world.props = props;
    m.init(props, cx);
    world.props = undefined;
    return m;
  };
  let viewerNum = 9;
  const hc = new Map();
  Object.assign(world, { platform: 'linux', agents: [], execCalls: [], runCalls: [], overlays: [], closed: [], reads: [], writes: [], unlinks: [], notices: [],
    files: new Map(), spaces: [], panes: [], focus: null, terminals: [{ address: 't1', state: 'live' }, { address: 't2', state: 'live', parent: 't1' }], shared: {} });
  world.execFn = (cmd, args) => {
    if (args[0] === 'pages') return ok(`http://127.0.0.1:8123/abcdefghijklmnopqrstuvwxyz/${args[2].split('/').at(-1)}`);
    if (cmd === 'hc' && args[0] === 'run') {
      const address = `t${++viewerNum}`;
      const labels = Object.fromEntries(args.flatMap((arg, i) => arg === '--label' ? [args[i + 1].split('=')] : []));
      const term = { address, state: 'live', labels };
      hc.set(address, term);
      world.terminals.push(term);
      return ok(JSON.stringify({ address }));
    }
    if (cmd === 'hc' && args[0] === 'get') return hc.has(args[1]) ? ok(JSON.stringify(hc.get(args[1]))) : gone;
    if (args[0] === '--json') return ok('{"running":true}');
    return ok();
  };
  return { boot, cx, advance, hc };
}

for (const state of ['active', 'closing']) test(`startup checks hc for a saved ${state} viewer missing from the snapshot before kill and GC`, async () => {
  const { boot, advance, hc } = setup();
  const viewer = 't10';
  const signalPath = floatSignalPath('/app', 'old');
  const entry = { token: 'old', gen: 1, child: 't2', viewer, state, mounted: true, bootId: 'old', createdBoot: 'old', openAttempted: true, signalPath, browserBin: 'herdr-web-browser' };
  world.shared[KEY] = { bootId: 'old', seqByChild: { t2: 1 }, viewers: { old: entry }, activeByChild: { t2: 'old' } };
  world.terminals = [];
  hc.set(viewer, { address: viewer, state: 'live', labels: labels(entry.token) });
  world.files.set(signalPath, '1');
  boot();
  await advance(3000);
  assert.deepEqual(gets()[0], ['get', viewer, '--json']);
  assert.deepEqual(coreKills(), [['kill', viewer, '--json']], 'app terminal.kill itself requires a live snapshot entry');
  assert.deepEqual(kills(), []);
  assert.deepEqual(gc(), [], 'empty snapshot is not proof the kill completed');
  assert.equal(world.files.has(signalPath), true);
  world.terminals = [{ address: viewer, state: 'live' }]; // Snapshot can also lag after exit.
  hc.delete(viewer);
  await advance(100);
  assert.deepEqual(world.unlinks, [signalPath]);
  assert.deepEqual(gc(), gcCalls);
  assert.equal(record(), undefined);
});

test('current-boot teardown retries unknown hc failures and never kills a recycled viewer', async () => {
  const { boot, cx, hc } = setup();
  const sidebar = boot();
  const pages = boot({ view: 'pages' });
  pages.openFrom(child, page, cx); await tick();
  const v = record();
  world.shared[KEY].viewers[v.token] = { ...v, state: 'closing', watch: null };
  const raw = world.execFn;
  world.execFn = (cmd, args) => cmd === 'hc' && args[0] === 'get' ? { code: 1, stderr: 'unavailable', stdout: '' } : raw(cmd, args);
  world.terminals = [];
  const beforeSweep = gets().length;
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(gets().slice(beforeSweep), [['get', v.viewer, '--json']]);
  assert.equal(record()?.token, v.token);
  assert.deepEqual([kills(), gc(), world.unlinks], [[], [], []]);
  world.execFn = raw;
  hc.set(v.viewer, { address: v.viewer, state: 'live', labels: { ...labels(v.token), 'pi-foreman-child': 't3' } });
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(kills(), []);
  assert.deepEqual(gc(), gcCalls);
  assert.deepEqual(world.unlinks, [v.signalPath]);
  assert.equal(record(), undefined);
});

test('All Pages closing during an attempted open hands off only its own spawn; late completion cannot reopen it', async () => {
  const { boot, cx, hc } = setup();
  const sidebar = boot();
  const pages = boot({ view: 'pages' });
  const pending = Promise.withResolvers();
  const other = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === '--owner' ? (args[1] === 't10' ? pending : other).promise : raw(cmd, args);
  pages.openFrom(child, page, cx); await tick();
  const v = record();
  assert.equal(v.openAttempted, true);
  world.terminals.push({ address: 't3', state: 'live', parent: 't1' });
  sidebar.openFrom({ ...child, address: 't3' }, page, cx); await tick();
  pages.close(cx);
  assert.equal(record()?.state, 'closing');
  hc.delete(v.viewer); // The launcher self-exited; terminals() still says live.
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(gc(), gcCalls);
  assert.deepEqual(world.unlinks, [v.signalPath]);
  assert.deepEqual(kills(), []);
  assert.deepEqual(Object.values(world.shared[KEY].viewers).map(x => [x.child, x.state]), [['t3', 'spawning']]);
  pending.resolve(ok()); await tick();
  assert.deepEqual([world.overlays, world.writes], [[], []]);
});

test('All Pages close releases its pending failed-open reap and the sidebar cleans up', async () => {
  const { boot, cx, hc, advance } = setup();
  const sidebar = boot();
  const pages = boot({ view: 'pages' });
  const opening = Promise.withResolvers();
  const checking = Promise.withResolvers();
  const raw = world.execFn;
  let first = true;
  world.execFn = (cmd, args) => {
    if (args[0] === '--owner') return opening.promise;
    if (args[0] === 'get' && first) { first = false; return checking.promise; }
    return raw(cmd, args);
  };
  pages.openFrom(child, page, cx); await tick();
  const v = record();
  opening.resolve({ code: 1 }); await tick();
  assert.deepEqual(gets(), [['get', v.viewer, '--json']]);
  pages.close(cx);
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(kills(), [['terminal.kill', { terminal: v.viewer }]]);
  checking.resolve(ok(JSON.stringify(hc.get(v.viewer)))); await tick();
  assert.equal(kills().length, 1, 'closed view cannot act on its late get reply');
  hc.delete(v.viewer);
  world.terminals.pop();
  await advance(100);
  assert.deepEqual(gc(), gcCalls);
  assert.equal(record(), undefined);
  assert.ok(!world.execCalls.some(([cmd]) => cmd === 'xdg-open'), 'a closed caller must not continue to fallback');
});

test('viewer exit during a live pending open preserves only the latest fallback', async () => {
  const { boot, cx, hc } = setup();
  const sidebar = boot();
  const pending = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === '--owner' ? pending.promise : raw(cmd, args);
  sidebar.openFrom(child, page, cx); await tick();
  const v = record();
  hc.delete(v.viewer); // The core knows the launcher is gone before panes catch up.
  sidebar.floats.sweep(cx); await tick();
  pending.resolve(ok()); await tick();
  assert.deepEqual(world.overlays, []);
  assert.deepEqual(gc(), gcCalls);
  assert.equal(record(), undefined);
  assert.equal(world.execCalls.filter(([cmd]) => cmd === 'xdg-open').length, 1);
  assert.deepEqual(world.runCalls.filter(([cmd]) => cmd === 'terminal.peek'), [['terminal.peek', { terminal: child.address }]]);
});

test('keeping a child in a pane during plugin open skips the stale float and focuses the new pane', async () => {
  const { boot, cx, hc, advance } = setup();
  const sidebar = boot();
  const pending = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === '--owner' ? pending.promise : raw(cmd, args);
  sidebar.openFrom(child, page, cx); await tick();
  const v = record();
  world.panes.push({ pane: 'kept', terminal: child.address, tab: 'B' });
  pending.resolve(ok()); await tick();
  assert.deepEqual([world.overlays, world.writes.filter(([path]) => path === v.signalPath)], [[], []]);
  assert.deepEqual(kills(), [['terminal.kill', { terminal: v.viewer }]]);
  hc.delete(v.viewer); await advance(100);
  assert.deepEqual(world.runCalls.filter(([cmd]) => cmd === 'pane.focus' || cmd === 'terminal.peek'), [['pane.focus', { pane: 'kept' }]]);
});

test('a closing pre-ID viewer is not forgotten while hc run can still create it', async () => {
  const { boot, cx, hc, advance } = setup();
  const sidebar = boot();
  const pages = boot({ view: 'pages' });
  const launch = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === 'run' ? launch.promise : raw(cmd, args);
  pages.openFrom(child, page, cx); await tick();
  const v = record();
  pages.close(cx);
  sidebar.floats.sweep(cx); await tick();
  assert.equal(record()?.token, v.token);
  const [, runArgs] = world.execCalls.find(([cmd, args]) => cmd === 'hc' && args[0] === 'run');
  const viewer = JSON.parse(raw('hc', runArgs).stdout).address;
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(kills(), [['terminal.kill', { terminal: viewer }]]);
  hc.delete(viewer); await advance(100);
  assert.equal(record(), undefined);
});

test('All Pages close during the ready write leaves the signal for the sidebar to remove', async t => {
  const { boot, cx, hc } = setup();
  const sidebar = boot();
  const pages = boot({ view: 'pages' });
  const ready = Promise.withResolvers();
  world.beforeWrite = path => path.includes('float-go-') ? ready.promise : undefined;
  t.after(() => { delete world.beforeWrite; });
  pages.openFrom(child, page, cx); await tick();
  const v = record();
  assert.ok(world.writes.some(([path]) => path === v.signalPath));
  pages.close(cx);
  hc.delete(v.viewer);
  world.terminals.pop();
  sidebar.floats.sweep(cx); await tick();
  assert.equal(record()?.token, v.token);
  ready.resolve(); await tick();
  sidebar.floats.sweep(cx); await tick();
  assert.equal(world.files.has(v.signalPath), false);
  assert.equal(record(), undefined);
  assert.deepEqual(world.overlays, []);
});

test('a watchdog stops when recovery disarms its watch during sleep', async () => {
  const { boot, cx, hc, advance } = setup();
  const sidebar = boot();
  sidebar.openFrom(child, page, cx); await tick();
  const v = record();
  sidebar.floats.sweep(cx);
  world.shared[KEY].viewers[v.token] = { ...v, state: 'closing', watch: null };
  hc.delete(v.viewer);
  await advance(100);
  assert.deepEqual(world.runCalls, []);
  assert.ok(!world.execCalls.some(([cmd]) => cmd === 'xdg-open'), 'a disarmed watchdog cannot fall back');
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(gc(), gcCalls);
  assert.equal(record(), undefined);
});

test('a late viewer ID arriving during the pre-ID sweep is verified on the next sweep', async () => {
  const { boot, cx, hc, advance } = setup();
  const sidebar = boot();
  const pages = boot({ view: 'pages' });
  const launch = Promise.withResolvers();
  const probe = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === 'run' ? launch.promise : args[0] === 'get' && args[1] === 't1' ? probe.promise : raw(cmd, args);
  pages.openFrom(child, page, cx); await tick();
  assert.equal(record().viewer, null);
  pages.close(cx);
  sidebar.floats.sweep(cx); await tick();
  const viewer = 't10';
  hc.set(viewer, { address: viewer, state: 'live', labels: labels(record().token) });
  launch.resolve(ok(JSON.stringify({ address: viewer }))); await tick();
  probe.resolve(ok(JSON.stringify({ address: 't1', state: 'live' }))); await tick();
  assert.equal(record()?.viewer, viewer, 'pre-ID scan must not prune a newly saved ID');
  assert.deepEqual(world.unlinks, [], 'cannot tear down before checking the saved ID');
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(coreKills(), [['kill', viewer, '--json']]);
  hc.delete(viewer); await advance(100);
  assert.equal(record(), undefined);
  assert.deepEqual(gc(), [], 'browser open was never attempted');
});

for (const exited of [false, true]) test(exited ? 'sidebar reaps an exited superseded spawn without a caller close' : 'elapsed startup does not abandon a live caller', async () => {
  const { boot, cx, hc } = setup();
  const sidebar = boot();
  const pending = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === '--owner' ? pending.promise : raw(cmd, args);
  const started = Date.now();
  sidebar.openFrom(child, page, cx); await tick();
  const v = record();
  assert.equal(v.state, 'spawning');
  assert.ok(v.startedAt >= started && v.startedAt <= Date.now());
  if (exited) {
    hc.set(v.viewer, { address: v.viewer, state: 'finished', labels: labels(v.token) });
    sidebar.floats.begin(child.address); // A newer request abandoned this one without a view close.
  }
  else {
    // Rule 2: wall time is not caller liveness, even past the old 20 s deadline.
    world.shared[KEY].viewers[v.token] = { ...record(), startedAt: Date.now() - 21000 };
    world.terminals.pop();
    hc.delete(v.viewer);
  }
  sidebar.floats.sweep(cx); await tick();
  if (!exited) {
    assert.equal(record()?.state, 'spawning');
    assert.deepEqual([coreKills(), gc()], [[], []]);
    pending.resolve(ok()); await tick();
    assert.equal(world.execCalls.filter(([cmd]) => cmd === 'xdg-open').length, 1);
    assert.deepEqual(world.runCalls.filter(([cmd]) => cmd === 'terminal.peek'), [['terminal.peek', { terminal: child.address }]]);
  }
  assert.deepEqual(kills(), []);
  assert.deepEqual(gc(), gcCalls);
  assert.deepEqual(world.unlinks, [v.signalPath]);
  assert.equal(record(), undefined);
  pending.resolve(ok()); await tick();
  assert.deepEqual([world.overlays, world.writes.filter(([path]) => path === v.signalPath)], [[], []]);
});

test('the mount ack marks seen before the watchdog even if the user promptly clicks ×', async () => {
  const { boot, cx, hc, advance } = setup();
  const sidebar = boot();
  sidebar.openFrom(child, page, cx); await tick();
  const v = record();
  const props = world.overlays[0].layout.children[0].content.props;
  sidebar.floats.sweep(cx);
  const bar = boot({ ...props, overlay: 'ov1' });
  const seenAtMount = world.shared[SEEN]?.['local:/show/child|plan'];
  await advance(100);
  bar.render(cx).kids.find(x => x.props.id === 'child-page-close').props.on_click({}, cx);
  assert.deepEqual(world.closed, ['ov1']);
  bar.close(cx);
  hc.delete(v.viewer);
  await advance(100);
  sidebar.floats.sweep(cx); await tick();
  assert.ok(seenAtMount, 'seen at mount, before a sidebar tick');
  assert.equal(world.shared[SEEN]?.['local:/show/child|plan'], seenAtMount);
  assert.deepEqual(gc(), gcCalls);
  assert.equal(record(), undefined);
});

for (const byButton of [false, true]) for (const own of [false, true]) {
  test(`adopted viewer: ${byButton ? '× button' : 'bar close'} leaves ${own ? 'matching' : 'foreign'} terminal for label-checked reap`, async () => {
    const { boot, cx, hc, advance } = setup();
    const viewer = 't10';
    const entry = { token: 'old', gen: 1, child: 't2', viewer, state: 'active', mounted: true, bootId: 'old', createdBoot: 'old', signalPath: floatSignalPath('/app', 'old') };
    world.shared[KEY] = { bootId: 'old', seqByChild: { t2: 1 }, viewers: { old: entry }, activeByChild: { t2: 'old' } };
    const terminal = { address: viewer, state: 'live', labels: labels(own ? 'old' : 'other') };
    world.terminals.push(terminal);
    hc.set(viewer, terminal);
    boot();
    const bar = boot({ view: 'child-page-bar', child: 't2', token: 'old', gen: 1, overlay: 'ov1' });
    assert.equal(record().bootId, world.shared[KEY].bootId, 'the bar adopted the window');
    if (byButton) {
      bar.render(cx).kids.find(x => x.props.id === 'child-page-close').props.on_click({}, cx);
      assert.deepEqual(world.closed, ['ov1']);
    }
    bar.close(cx);
    assert.deepEqual(kills(), [], 'close must not kill from the snapshot');
    assert.equal(record().killIssued, false);
    await advance(3000);
    assert.deepEqual(gets(), [['get', viewer, '--json']]);
    assert.deepEqual(kills(), own ? [['terminal.kill', { terminal: viewer }]] : []);
    assert.deepEqual(coreKills(), []);
    hc.delete(viewer);
    await advance(100);
    assert.equal(record(), undefined);
  });
}

for (const restart of ['missing boot', 'storage only', 'restored by begin', 'persisted shared']) {
  test(`pre-sidebar close (${restart}) leaves a recycled terminal for label-checked reap`, async t => {
    const { boot, cx, hc, advance } = setup();
    const storage = new Map();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
    } });
    t.after(() => previous ? Object.defineProperty(globalThis, 'localStorage', previous) : Reflect.deleteProperty(globalThis, 'localStorage'));
    boot().openFrom(child, page, cx); await tick();
    const v = record();
    const saved = JSON.parse(JSON.stringify(world.shared));
    assert.equal(JSON.parse(storage.get(KEY)).viewers[v.token].createdBoot, v.createdBoot);
    if (restart === 'missing boot') {
      delete saved[KEY].bootId;
      saved[KEY].viewers[v.token].createdBoot = null;
    }
    world.shared = restart === 'storage only' || restart === 'restored by begin' ? {} : saved;
    const terminal = { address: v.viewer, state: 'live', labels: labels('recycled') };
    world.terminals[world.terminals.findIndex(t => t.address === v.viewer)] = terminal;
    hc.set(v.viewer, terminal);
    // A restart reloads the module even when the host can restore saved shared values or localStorage.
    const { ChildFloats } = await import(`./child-float.js?restart=${encodeURIComponent(restart)}`);
    const floats = new ChildFloats({ gcViewers: async () => {} }, args => exec('hc', args), () => true);
    if (restart === 'restored by begin') {
      floats.begin('t3');
      assert.equal(world.shared[KEY].bootId, v.createdBoot, 'begin copied the stale boot from localStorage');
    }
    const beforeClose = gets().length;
    floats.close({ child: v.child, token: v.token, gen: v.gen }, true);
    assert.deepEqual(kills(), [], 'close must not kill from the snapshot');
    assert.equal(record().state, 'closing');
    assert.equal(record().killIssued, false);
    floats.start(cx, () => {});
    await advance(3000);
    assert.deepEqual(gets().slice(beforeClose), [['get', v.viewer, '--json']]);
    assert.deepEqual([kills(), coreKills()], [[], []]);
    assert.equal(record(), undefined);
  });
}

test('current-boot bar close kills its viewer immediately without waiting for a label read', async () => {
  const { boot, cx } = setup();
  boot().openFrom(child, page, cx); await tick();
  const v = record();
  const bar = boot(world.overlays[0].layout.children[0].content.props);
  const beforeClose = gets();
  bar.close(cx);
  assert.deepEqual(kills(), [['terminal.kill', { terminal: v.viewer }]]);
  assert.deepEqual(gets(), beforeClose);
  assert.equal(record().killIssued, true);
});

test('button close with a stale snapshot leaves the verified core kill to the sidebar', async () => {
  const { boot, cx, hc, advance } = setup();
  const sidebar = boot();
  sidebar.openFrom(child, page, cx); await tick();
  const v = record();
  const bar = boot(world.overlays[0].layout.children[0].content.props);
  world.terminals = world.terminals.filter(t => t.address !== v.viewer);
  bar.closeByButton = true;
  bar.close(cx);
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(coreKills(), [['kill', v.viewer, '--json']]);
  assert.deepEqual(kills(), [], 'app kill cannot act on a viewer absent from its snapshot');
  hc.delete(v.viewer); await advance(100);
  assert.deepEqual(gc(), gcCalls);
  assert.equal(record(), undefined);
});

test('a stale title bar mounting after a newer click began does not mark its page seen', async () => {
  const { boot, cx } = setup();
  const sidebar = boot();
  sidebar.openFrom(child, page, cx); await tick();
  const props = world.overlays[0].layout.children[0].content.props;
  boot({ view: 'pages' }).openFrom(child, { ...page, id: 'note-1', file: 'note-1.html' }, cx);
  boot(props); // First bar acknowledges while the replacement is still launching.
  assert.equal(world.shared[SEEN]?.['local:/show/child|plan'], undefined);
  await tick();
  boot(world.overlays[1].layout.children[0].content.props);
  assert.ok(world.shared[SEEN]?.['local:/show/child|note-1']);
  assert.equal(world.shared[SEEN]?.['local:/show/child|plan'], undefined);
});
