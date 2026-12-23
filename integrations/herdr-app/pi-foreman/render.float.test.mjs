import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./stubs-hooks.mjs', import.meta.url);
const { world } = await import('./stubs.mjs');
const { default: Mod } = await import('./main.js');
const KEY = 'pi-foreman.floatOwner';
const SENTINEL = '/app/mods/pi-foreman/cache/float-go-';
const url = (file) => `http://127.0.0.1:8123/abcdefghijklmnopqrstuvwxyz/${file}`;
const ok = (stdout = '') => ({ code: 0, stdout });
const deferred = () => Promise.withResolvers();
const settle = () => new Promise(setImmediate);
const labelMap = (token, child = 't2') => ({ 'pi-foreman-role': 'float-viewer', 'pi-foreman-child': child, 'pi-foreman-token': token });
const labelsIn = (args) => Object.fromEntries(args.flatMap((arg, i) => arg === '--label' ? [args[i + 1].split('=')] : []));
const entry = (token, viewer, extra = {}) => ({ token, child: 't2', viewer, gen: 1, signalPath: `${SENTINEL}${token}`, browserBin: 'herdr-web-browser', openAttempted: Boolean(viewer), state: viewer ? 'active' : 'spawning', bootId: 'old', mounted: true, ...extra });
const ref = { address: 't2', mk: 'local', dir: '/show/child', label: 'Worker' };
const plan = { id: 'plan', kind: 'plan', file: 'plan.html' };
const note = { id: 'note-1', kind: 'note', file: 'note-1.html' };
const viewerRecords = () => Object.values(world.shared[KEY]?.viewers ?? {});
const live = (id) => world.terminals.find(t => t.address === id && t.state === 'live');
const drop = (id) => { world.terminals = world.terminals.filter(t => t.address !== id); };
const browserCalls = () => world.execCalls.filter(([cmd]) => cmd === 'herdr-web-browser').map(([, args]) => args);
const peekCalls = () => world.runCalls.filter(([cmd]) => cmd === 'terminal.peek');
const fallbackCalls = () => world.execCalls.filter(([cmd]) => cmd === 'xdg-open' || cmd === 'rundll32');
const kills = () => world.runCalls.filter(([cmd]) => cmd === 'terminal.kill');
const floats = () => world.overlays.filter(x => x.layout);
const floatsState = () => world.shared[KEY];
const active = () => floatsState().viewers[floatsState().activeByChild.t2];
const barProps = (spec) => spec.layout.children[0].content.props;
const open = (m, which, cx) => m.openFrom(ref, which, cx);
const sleepQueue = [];
const cx = { spawn: f => f(cx), notify() {}, timer: { every() {} }, sleep: ms => { const d = deferred(); sleepQueue.push([ms, d.resolve]); return d.promise; } };
const boot = (props, context = cx) => {
  const m = Object.create(Mod.prototype);
  m.poll = m.pollPrs = m.pollWatch = m.ensurePages = () => {};
  world.props = props;
  m.init(props, context);
  world.props = undefined;
  return m;
};
function setup({ inherited, platform = 'linux', stopped = false } = {}) {
  sleepQueue.length = 0;
  Object.assign(world, { platform, agents: [], execCalls: [], runCalls: [], overlays: [], closed: [], reads: [], writes: [], unlinks: [], notices: [], files: new Map(), spaces: [], panes: [], focus: null,
    terminals: [{ address: 't1', state: 'live' }, { address: 't2', state: 'live', parent: 't1' }], shared: inherited ? { [KEY]: inherited } : {} });
  const storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) } });
  let viewer = 9;
  world.execFn = (cmd, args) => {
    if (args[0] === 'pages') return ok(url(args[2].split('/').at(-1)));
    if (cmd === 'hc' && args[0] === 'run') {
      const address = `t${++viewer}`;
      world.terminals.push({ address, state: 'live', labels: labelsIn(args) });
      return ok(JSON.stringify({ address }));
    }
    if (cmd === 'hc' && args[0] === 'get') return ok(JSON.stringify(live(args[1]) ?? {}));
    if (args[0] === '--json') return ok(JSON.stringify({ running: !stopped }));
    return ok();
  };
  return storage;
}
async function advance(ms) {
  for (const resolve of sleepQueue.splice(0).flatMap(([delay, resolve]) => delay <= ms ? [resolve] : (sleepQueue.push([delay, resolve]), []))) resolve();
  await settle();
}
const assertNoFocus = () => assert.equal(world.runCalls.some(([cmd]) => cmd === 'pane.focus'), false);

test('Form b persists the pre-ID record, uses exactly three labels, opens before signalling, and never focuses the pane-less terminal', async () => {
  const storage = setup({ platform: 'windows' });
  const sidebar = boot({});
  const raw = world.execFn;
  world.execFn = (cmd, args) => {
    if (args[0] === 'run') {
      const [record] = viewerRecords();
      assert.equal(record.state, 'spawning');
      assert.equal(record.viewer, null);
      assert.deepEqual(JSON.parse(storage.get(KEY)).viewers[record.token], record);
      assert.deepEqual(labelsIn(args), labelMap(record.token));
      assert.deepEqual(args.slice(args.indexOf('--') + 1), ['node', '/app/mods/pi-foreman/float-view.mjs', 'herdr-web-browser', record.signalPath]);
      assert.doesNotMatch(JSON.stringify(args), /http|abcdefghijklmnopqrstuvwxyz/);
    }
    if (args[0] === '--owner') {
      const [record] = viewerRecords();
      assert.equal(record.viewer, 't10');
      assert.equal(record.openAttempted, true);
      assert.equal(world.files.has(record.signalPath), false);
      assert.deepEqual(args, ['--owner', 't10', 'open', url('plan.html')]);
    }
    return raw(cmd, args);
  };
  open(sidebar, plan, cx);
  await settle();
  const view = floats()[0];
  assert.equal(view.kind, 'window');
  assert.equal(view.layout.children[0].size.px, 32);
  assert.deepEqual(view.layout.children[1].children.map(x => x.content.terminal), ['t2', 't10']);
  assert.equal(world.files.get(active().signalPath), '1');
  const bar = boot({ ...barProps(view), overlay: 'some-id' });
  assert.equal(bar.view, 'child-page-bar');
  assert.equal(active().mounted, true);
  assert.equal(active().bootId, floatsState().bootId);
  sidebar.floats.sweep(cx);
  for (let i = 0; i < 30; i++) await advance(100);
  assert.ok(world.shared['pi-foreman.seen']['local:/show/child|plan'], 'marked seen after mount ack');
  assertNoFocus();
});

for (const reject of [false, true]) test(`cross-copy overlap: late ${reject ? 'rejection' : 'success'} does not replace the newer float, peek, or toast`, async () => {
  setup();
  const sidebar = boot({});
  const pages = boot({ view: 'pages' });
  const first = deferred();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === '--owner' && args.includes(url('plan.html')) ? first.promise : raw(cmd, args);
  open(reject ? pages : sidebar, plan, cx);
  assert.equal(floatsState().seqByChild.t2, 1, 'reserved synchronously');
  await settle();
  const [a] = viewerRecords();
  open(reject ? sidebar : pages, note, cx);
  assert.equal(floatsState().seqByChild.t2, 2);
  await settle();
  const b = active();
  if (reject) first.reject(new Error('late plugin error')); else first.resolve(ok());
  await settle();
  assert.equal(floats().length, 1);
  assert.equal(active().token, b.token);
  assert.equal(floatsState().viewers[a.token].state, 'closing');
  assert.deepEqual([fallbackCalls(), peekCalls(), world.notices], [[], [], []]);
  assertNoFocus();
});

test('late hc rejection after a newer click closes only its own pre-ID record without falling back', async () => {
  setup();
  const sidebar = boot({});
  const pages = boot({ view: 'pages' });
  const reply = deferred();
  const raw = world.execFn;
  let first = true;
  world.execFn = (cmd, args) => {
    const result = raw(cmd, args);
    if (args[0] === 'run' && first) { first = false; return reply.promise; }
    return result;
  };
  open(pages, plan, cx); await settle();
  const [a] = viewerRecords();
  assert.equal(a.viewer, null);
  open(sidebar, note, cx); await settle();
  const b = active();
  reply.reject(new Error('reply was lost after hc started the viewer'));
  await settle();
  assert.equal(floatsState().viewers[a.token].state, 'closing');
  sidebar.floats.sweep(cx); await settle();
  assert.deepEqual(kills(), [['terminal.kill', { terminal: 't10' }]]);
  drop('t10'); await advance(100);
  assert.equal(viewerRecords().length, 1);
  assert.equal(active().token, b.token);
  assert.deepEqual([fallbackCalls(), peekCalls(), world.notices], [[], [], []]);
});

test('repeat close leaves the replacement alone, genuine close kills directly and sidebar waits then GCs', async () => {
  setup();
  const sidebar = boot({});
  open(sidebar, plan, cx); await settle();
  const a = active();
  const abar = boot({ ...barProps(floats()[0]), overlay: 'old' });
  open(sidebar, note, cx); await settle();
  const b = active();
  const bbar = boot({ ...barProps(floats()[1]), overlay: 'new' });
  assert.equal(floats()[0].key, floats()[1].key);
  assert.equal(b.gen, a.gen + 1);
  assert.equal(floatsState().viewers[a.token].state, 'closing');
  abar.close(cx);
  assert.deepEqual(kills(), [], 'old close must not kill the replacement or take over sidebar teardown');
  bbar.close(cx);
  assert.deepEqual(kills(), [['terminal.kill', { terminal: b.viewer }]]);
  assert.equal(floatsState().viewers[b.token].state, 'closing');
  sidebar.floats.sweep(cx); await settle();
  assert.ok(kills().some(([, x]) => x.terminal === a.viewer));
  assert.equal(browserCalls().some(args => args[0] === '--json'), false, 'no tabs GC before removal');
  assert.ok(floatsState().viewers[a.token], 'old token kept while terminal lives');
  drop(a.viewer); drop(b.viewer);
  await advance(100);
  assert.deepEqual(viewerRecords(), []);
  assert.deepEqual(world.unlinks.sort(), [a.signalPath, b.signalPath].sort());
  assert.deepEqual(browserCalls().filter(x => x[0] === '--json' || x[0] === 'tabs'), [['--json', 'status'], ['--json', 'status'], ['tabs'], ['tabs']]);
  assertNoFocus();
});

test('startup recovery verifies three labels for both crash boundaries, ignores stale acks and keeps fresh acks and new clicks', async () => {
  const records = {
    old: entry('old', 't3', { state: 'closing' }),
    fresh: entry('fresh', 't4', { gen: 2 }),
    unknown: entry('unknown', null),
    recycled: entry('recycled', 't6'),
    exited: entry('exited', 't7'),
  };
  setup({ inherited: { bootId: 'old', seqByChild: { t2: 2 }, activeByChild: { t2: 'fresh' }, viewers: records }, stopped: true });
  world.terminals.push(...[['t3', 'old'], ['t4', 'fresh'], ['t5', 'unknown'], ['t6', 'different']].map(([address, token]) => ({ address, state: 'live', labels: labelMap(token) })));
  const sidebar = boot({});
  boot({ view: 'child-page-bar', child: 't2', token: 'fresh', gen: 2 });
  assert.equal(active().bootId, floatsState().bootId);
  // New unrelated child click during the grace period.
  world.terminals.push({ address: 't8', parent: 't1', state: 'live' });
  sidebar.openFrom({ ...ref, address: 't8' }, plan, cx);
  await settle();
  const brandNew = floatsState().activeByChild.t8;
  await advance(3000);
  assert.deepEqual(kills().map(([, x]) => x.terminal).sort(), ['t3', 't5']);
  drop('t3'); drop('t5');
  await advance(100);
  assert.deepEqual(Object.keys(floatsState().viewers).sort(), [brandNew, 'fresh'].sort());
  assert.ok(browserCalls().some(args => args.join(' ') === '--json status'));
  assert.ok(browserCalls().every(args => !['tabs', 'close'].includes(args[0])));
});

for (const early of [false, true]) test(`${early ? 'early viewer exit' : 'missing mount ack'} tears down then opens in system browser and peeks child`, async () => {
  setup();
  const sidebar = boot({});
  const pages = boot({ view: 'pages' });
  const click = { ...cx, spawn: f => f(click), sleep: () => { throw new Error('All Pages closed'); } };
  open(pages, plan, click); await settle();
  const v = active();
  assert.deepEqual(fallbackCalls(), []);
  assert.doesNotMatch(JSON.stringify(floatsState()), /http|abcdefghijklmnopqrstuvwxyz/);
  sidebar.floats.sweep(cx);
  if (early) {
    const bar = boot({ ...barProps(floats()[0]), overlay: 'some-id' });
    drop(v.viewer);
    bar.close(cx); // also exercise Herdr closing the layout automatically after the viewer exits
    await advance(100);
  } else {
    for (let i = 0; i < 30; i++) await advance(100);
    assert.deepEqual(kills(), [['terminal.kill', { terminal: v.viewer }]]);
    assert.deepEqual(fallbackCalls(), [], 'fallback waits for teardown');
    drop(v.viewer);
    await advance(100);
  }
  assert.deepEqual(viewerRecords(), []);
  assert.equal(fallbackCalls().length, 1);
  assert.deepEqual(peekCalls(), [['terminal.peek', { terminal: 't2' }]]);
  assert.ok(browserCalls().some(args => args[0] === 'tabs'));
  assertNoFocus();
});

test('plugin unavailability opens in the system browser and peeks without spawning any terminal or window', async () => {
  setup();
  const sidebar = boot({});
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === '--version' ? { code: 127, stdout: '' } : raw(cmd, args);
  open(sidebar, plan, cx); await settle();
  assert.equal(fallbackCalls().length, 1);
  assert.deepEqual(peekCalls(), [['terminal.peek', { terminal: 't2' }]]);
  assert.deepEqual([viewerRecords(), floats()], [[], []]);
  assert.ok(!world.execCalls.some(([, args]) => args[0] === 'run'));
  assertNoFocus();
});

test('a newer click during watchdog teardown prevents the old fallback and any late error notice', async () => {
  setup();
  const sidebar = boot({});
  open(sidebar, plan, cx); await settle();
  const a = active();
  sidebar.floats.sweep(cx);
  for (let i = 0; i < 30; i++) await advance(100);
  assert.deepEqual(kills(), [['terminal.kill', { terminal: a.viewer }]]);
  open(boot({ view: 'pages' }), note, cx); await settle();
  const b = active();
  drop(a.viewer);
  await advance(100);
  assert.equal(viewerRecords().length, 1);
  assert.equal(active().token, b.token);
  assert.deepEqual([fallbackCalls(), peekCalls(), world.notices], [[], [], []]);
});

test('an old sidebar watchdog cannot close a window that acknowledged the replacement sidebar boot', async () => {
  setup();
  const old = boot({});
  open(old, plan, cx); await settle();
  const token = active().token;
  old.floats.sweep(cx);
  boot({});
  boot({ ...barProps(floats()[0]), overlay: 'some-id' });
  await advance(100);
  await advance(3000);
  assert.equal(active().token, token);
  assert.equal(active().state, 'active');
  assert.equal(active().bootId, floatsState().bootId);
  assert.deepEqual(kills(), []);
});

test('spawn failure without an attempted browser open never calls status or tabs', async () => {
  setup();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === 'run' ? { code: 1, stdout: '' } : raw(cmd, args);
  open(boot({}), plan, cx); await settle();
  assert.deepEqual(viewerRecords(), []);
  assert.deepEqual(browserCalls(), [['--version']]);
  assert.equal(fallbackCalls().length, 1);
  assert.equal(peekCalls().length, 1);
});
