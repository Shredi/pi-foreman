import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import * as logic from './logic.js';
import * as opener from './opener.js';

register('./stubs-hooks.mjs', import.meta.url);
const { world } = await import('./stubs.mjs');
const { default: Mod } = await import('./main.js');
const { parseRadarDoc, buildTree } = await import('./model.js');
const { sess } = await import('./fixtures.mjs');
const page = { id: 'plan', kind: 'plan', file: 'plan.html' };
const ok = (stdout = '') => ({ code: 0, stdout });
const tick = () => new Promise(setImmediate);

test('native since is used across reloads while null falls back to the last transition and done normalizes to idle', () => {
  const { trackAgents } = logic;
  const empty = Object.freeze({});
  const changed = trackAgents(empty, [{ address: 't1', status: 'done', since: 9 }, { address: 't2', status: 'working', since: null }], 10);
  assert.deepEqual(changed, { t1: { s: 'idle', at: 9 }, t2: { s: 'working', at: 10 } });
  const same = trackAgents(changed, [{ address: 't1', status: 'idle', since: 9 }, { address: 't2', status: 'working', since: Infinity }], 20);
  assert.equal(same, changed);
  const next = trackAgents(changed, [{ address: 't2', status: 'idle', since: null }], 30);
  assert.equal(next.t2.at, 30);
});

test('pane labels: initial, reload reuse, radar miss, shell retirement, prune, manual edit or clear', () => {
  const pane = (name) => [{ pane: 'p', name, terminal: 't' }];
  const label = (name) => new Map(name ? [['t', name]] : []);
  const plan = logic.paneRenames;
  const initial = plan(pane(null), label('First'), true, {});
  assert.deepEqual(initial.calls, [{ pane: 'p', name: 'First' }]);
  const reused = plan(pane('First'), label('Next'), true, JSON.parse(JSON.stringify(initial.owners)));
  assert.deepEqual(reused.calls, [{ pane: 'p', name: 'Next' }]);
  const missed = plan(pane('Next'), label(), false, reused.owners);
  assert.deepEqual(missed, { calls: [], owners: reused.owners });
  assert.deepEqual(plan(pane('Next'), label(), true, missed.owners), { calls: [{ pane: 'p', name: '' }], owners: {} });
  assert.deepEqual(plan([], label(), true, reused.owners).owners, {});
  assert.deepEqual(plan([], label(), false, reused.owners).owners, reused.owners);
  for (const manual of ['A custom name', null]) {
    const edited = plan(pane(manual), label('Other'), true, reused.owners);
    assert.deepEqual(edited, { calls: [], owners: { p: { userOwned: true } } });
    assert.deepEqual(plan(pane(null), label('Other'), true, JSON.parse(JSON.stringify(edited.owners))).calls, []);
  }
  assert.deepEqual(plan(pane('already named'), label('Other'), true, {}).calls, []);
});

test('All Pages preserves the clicked session independently of the stored browser owner', () => {
  const target = { address: 't1', pane: 'p1', tab: 'tab', parent: 't0', remote: false };
  const [row] = logic.windowPages([{ target, owner: 't2', tab: 'tab', dir: '/show/a', pages: [page] }], {}, false);
  assert.deepEqual(row.target, target);
  assert.equal(row.owner, 't2');
});

test('the palette registers all four commands and dispatches against the latest focused snapshot', async () => {
  const { palette } = JSON.parse(readFileSync(new URL('./mod.json', import.meta.url), 'utf8'));
  const commands = ['watch', 'plan', 'note', 'pages'];
  assert.deepEqual(palette.map(x => x.command), commands.map(x => `pi-foreman.${x}`));
  assert.ok(palette.every(x => x.group === 'Foreman' && x.words && !x.args));
  const m = Object.create(Mod.prototype);
  const ref = { mk: 'local', dir: '/show/latest', label: 'Latest' };
  const actions = [];
  m.openWatch = () => actions.push('watch');
  m.openFrom = (s, p) => actions.push([s, p.id]);
  m.openList = ([s]) => actions.push([s, 'pages']);
  m.pagesOf = () => [page, { id: 'note-1', kind: 'note' }];
  world.commands = [...commands];
  m.listenCommands({ spawn: f => f() });
  m.focusedSession = ref;
  await tick();
  assert.deepEqual(actions, ['watch', [ref, 'plan'], [ref, 'note-1'], [ref, 'pages']]);
  actions.length = 0;
  m.listening = false; m.focusedSession = null;
  world.commands = commands.slice(1);
  m.listenCommands({ spawn: f => f() });
  await tick();
  m.listening = false; m.focusedSession = ref; m.pagesOf = () => [];
  world.commands = commands.slice(1);
  m.listenCommands({ spawn: f => f() });
  await tick();
  assert.deepEqual(actions, []);
});

test('viewer argv is ownerless and secret-free on Unix and Windows; GC checks running status first', async () => {
  const { floatViewerArgv, floatSignalPath, createOpener } = opener;
  const url = 'http://127.0.0.1:8123/abcdefghijklmnopqrstuvwxyz/plan.html';
  const signalPath = floatSignalPath('/app home', 'token');
  const argv = floatViewerArgv('linux', '/app home', '/bin/we b', signalPath);
  assert.deepEqual(argv.slice(0, 2), ['sh', '-c']);
  assert.match(argv[2], /^unset HERDR_ENV HERDR_PANE_ID; /);
  assert.match(argv[2], /exec "\$1" view$/);
  assert.deepEqual(argv.slice(3), ['_', '/bin/we b', signalPath]);
  const exe = 'C:\\User Files\\browser.exe';
  const win = floatViewerArgv('win32', 'C:\\App Home', exe, 'C:\\go');
  assert.deepEqual(win, ['node', 'C:\\App Home\\mods\\pi-foreman\\float-view.mjs', exe, 'C:\\go']);
  assert.doesNotMatch(JSON.stringify([argv, win]), /https?:|abcdefghijklmnopqrstuvwxyz|--owner|--own-tab/);
  const calls = [];
  let response = ok();
  const p = createOpener({ exec: async (bin, args) => { calls.push([bin, args]); if (response instanceof Error) throw response; return response; } });
  assert.equal((await p.openViewer(exe, 't9', url)).ok, true);
  assert.deepEqual(calls.splice(0), [[exe, ['--owner', 't9', 'open', url]]]);
  for (const result of [ok('{"running":true}'), ok('{"running":false}'), ok('{}'), ok('not JSON'), { code: 1, stdout: '{"running":true}' }, new Error('not installed')]) {
    response = result;
    await p.gcViewers(exe);
    assert.deepEqual(calls.splice(0), [[exe, ['--json', 'status']], ...(result.stdout === '{"running":true}' && result.code === 0 ? [[exe, ['tabs']]] : [])]);
  }
});

const cx = { spawn: f => f(cx), notify() {}, timer: { every() {} }, sleep: () => new Promise(() => {}) };
const url = 'http://127.0.0.1:8123/abcdefghijklmnopqrstuvwxyz/plan.html';
const placed = () => {
  Object.assign(world, { platform: 'linux', shared: {}, overlays: [], reads: [], runCalls: [], execCalls: [], notices: [], writes: [], files: new Map(),
    terminals: [{ address: 't1', state: 'live' }, { address: 't2', state: 'live' }], agents: [],
    spaces: [{ id: 'space-other', active: true, machine: null, tabs: [] }, { id: 'space1', active: false, machine: null, tabs: [{ id: 'tab', active: false }] }],
    panes: [{ pane: 'p1', terminal: 't1', tab: 'tab' }, { pane: 'p2', terminal: 't2', tab: 'tab' }], focus: { terminal: 't2', tab: 'tab' } });
  const m = Object.create(Mod.prototype);
  m.recs = new Map();
  return m;
};

const radar = (name = 'One', health = {}) => {
  const doc = parseRadarDoc(JSON.stringify({ v: 1, roots: [sess('one', name, { hcTerminal: 't1', show: { dir: '/show/one' } }),
    sess('two', 'Two', { hcTerminal: 't2', show: { dir: '/show/two' } })] }));
  return { ok: true, tree: buildTree(doc.nodes), nodes: doc.nodes, openPrs: [], tried: Date.now(), ...health };
};
const sidebar = (view = 'sidebar') => {
  const m = Object.create(Mod.prototype);
  m.poll = m.pollPrs = m.pollWatch = m.ensurePages = () => {};
  world.props = { view };
  m.init({}, cx);
  world.props = undefined;
  return m;
};
const listBoth = () => {
  world.agents = world.panes.map((p) => ({ address: p.terminal, pane: p.pane, tab: p.tab, space: 'space1', status: 'idle', program: { name: 'Pi' } }));
};

test('palette follows the latest actual render, not the terminal that was focused when listening started', async () => {
  placed(); listBoth();
  const m = sidebar();
  m.radar.set('local', radar());
  m.pagesOf = () => [page];
  const chosen = [];
  m.openFrom = (ref) => chosen.push(ref.address);
  world.commands = ['plan'];
  world.focus = { terminal: 't1', agent: 't1' };
  m.render(cx);
  m.listenCommands(cx);
  world.focus = { terminal: 't2', agent: 't2' };
  m.render(cx);
  await tick();
  assert.deepEqual(chosen, ['t2']);
});

test('sidebar applies pane.rename from good joins and persists ownership across a remount; pages copy never renames', (t) => {
  placed(); listBoth();
  const key = 'pi-foreman.paneLabels';
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete globalThis.localStorage; });
  world.panes[1].name = 'Manual';
  const first = sidebar();
  first.radar.set('local', radar());
  first.render(cx); first.syncPaneLabels();
  assert.deepEqual(world.runCalls, [['pane.rename', { pane: 'p1', name: 'One' }]]);
  assert.deepEqual(JSON.parse(storage.get(key)), { p1: { managed: 'One' }, p2: { userOwned: true } });
  const again = sidebar();
  world.panes[0].name = 'One'; world.runCalls = [];
  again.radar.set('local', radar('Replacement'));
  again.render(cx);
  again.radar.set('local', radar('Replacement')); // a fresh identical radar read needs no render
  again.syncPaneLabels();
  assert.deepEqual(world.runCalls, [['pane.rename', { pane: 'p1', name: 'Replacement' }]]);
  world.panes[0].name = 'Replacement'; world.runCalls = [];
  world.agents = world.agents.slice(1);
  again.radar.set('local', radar('Replacement', { misses: 1 }));
  again.render(cx); again.syncPaneLabels();
  assert.deepEqual(world.runCalls, []);
  again.radar.set('local', radar('Replacement'));
  again.render(cx);
  const pages = sidebar('pages');
  pages.labelSnapshot = again.labelSnapshot; pages.paneOwners = again.paneOwners; pages.radar = again.radar;
  pages.syncPaneLabels();
  assert.deepEqual(world.runCalls, []);
  again.syncPaneLabels();
  assert.deepEqual(world.runCalls, [['pane.rename', { pane: 'p1', name: '' }]]);
});

for (const plugin of [true, false]) test(`placed page raises and focuses the clicked pane (${plugin ? 'keeps per-tab owner' : 'system fallback'})`, async () => {
  const m = placed();
  world.execFn = (_cmd, args) => args[0] === 'pages' ? ok(url) : args[0] === '--version' && !plugin ? { code: 127 } : ok();
  m.openFrom({ address: 't1', machine: null, dir: '/show/a' }, page, cx);
  await tick();
  assert.deepEqual(world.execCalls.find(([, args]) => args[0] === '--owner')?.[1], plugin ? ['--owner', 't2', 'open', url, '--show'] : undefined);
  if (!plugin) assert.ok(world.execCalls.some(([cmd]) => cmd === 'xdg-open'));
  assert.deepEqual(world.runCalls.slice(-3), [['space.select', { id: 'space1' }], ['tab.select', { id: 'tab' }], ['pane.focus', { pane: 'p1' }]]);
});

test('resolveOwner passes the parent chain of a placed browser terminal to chooseOwner', () => {
  const m = placed();
  world.focus = { terminal: null, tab: 'tab' };
  world.panes.push({ pane: 'p3', terminal: 't3', tab: 'tab' });
  world.terminals.push({ address: 't3', parent: 't4', state: 'live', argv: ['herdr-web-browser', 'view'] }, { address: 't4', parent: 't1', state: 'live' });
  const resolved = m.resolveOwner('t3');
  assert.equal(resolved.owner, 't1');
  assert.equal(resolved.target.parent, 't4');
});

for (const attach of ['placed', 'pane-less', 'none']) test(`remote page opens a local copy and only focuses an existing ${attach} attach`, async () => {
  const m = placed();
  const target = { address: 'box/t9', remote: true, machine: 'box', hcTerminal: 't9' };
  if (attach !== 'none') world.terminals.push({ address: 't5', state: 'live', argv: ['hc', 'attach', 'box/t9'] });
  if (attach === 'placed') world.panes.push({ pane: 'p5', terminal: 't5', tab: 'tab' });
  world.files.set('/show/remote/pages/plan.html', '<p>remote</p>');
  world.execFn = () => ok();
  m.openFrom({ address: target.address, machine: 'box', dir: '/show/remote', target }, page, cx);
  await tick();
  assert.deepEqual(world.reads[0], ['/show/remote/pages/plan.html', 'box']);
  assert.deepEqual(world.execCalls.map(([cmd, args]) => [cmd, args]), [['xdg-open', ['/app/mods/pi-foreman/cache/pages/slot-s0.html']]]);
  const actions = world.runCalls.filter(([cmd]) => cmd.startsWith('pane.') || cmd.startsWith('terminal.'));
  assert.deepEqual(actions, attach === 'placed' ? [['pane.focus', { pane: 'p5' }]] : attach === 'pane-less' ? [['terminal.peek', { terminal: 't5' }]] : []);
});
