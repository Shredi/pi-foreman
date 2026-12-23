import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./stubs-hooks.mjs', import.meta.url);
const { world } = await import('./stubs.mjs');
const { default: Mod } = await import('./main.js');
const { parseRadarDoc, buildTree } = await import('./model.js');
const { sess } = await import('./fixtures.mjs');
const OWNER = 'pi-foreman.browserOwner';
const page = { id: 'plan', kind: 'plan', file: 'plan.html' };
const note = { id: 'note-1', kind: 'note', file: 'note-1.html' };
const cx = { spawn: f => f(cx), notify() {}, timer: { every() {} }, sleep: () => new Promise(() => {}) };
const ok = (stdout = '') => ({ code: 0, stdout });
const tick = () => new Promise(setImmediate);
const ref = (address, dir) => ({ address, mk: 'local', dir, label: address });

function setup() {
  Object.assign(world, { platform: 'linux', shared: {}, overlays: [], reads: [], runCalls: [], execCalls: [], notices: [], writes: [], files: new Map(),
    terminals: [{ address: 't1', state: 'live' }, { address: 't2', state: 'live', parent: 't1' }, { address: 't3', state: 'live' }],
    panes: [{ pane: 'p1', terminal: 't1', tab: 'A' }, { pane: 'p3', terminal: 't3', tab: 'B' }, { pane: 'pm', terminal: null, tab: 'B', mod: 'test' }],
    spaces: [{ id: 's', active: true, machine: null, tabs: [{ id: 'A', active: false }, { id: 'B', active: true }] }],
    agents: [{ address: 't1', pane: 'p1', tab: 'A', space: 's', focused: true, status: 'idle', program: { name: 'Pi' } }],
    focus: { tab: 'B', pane: 'pm', terminal: null, agent: 't1' } });
  world.execFn = (_cmd, args) => {
    if (args[0] === 'pages') return ok(`http://127.0.0.1:8123/abcdefghijklmnopqrstuvwxyz/${args[2].split('/').at(-1)}`);
    if (args[0] === 'run') return ok('{"address":"t10"}');
    return ok();
  };
  const m = Object.create(Mod.prototype);
  m.poll = m.pollPrs = m.pollWatch = m.ensurePages = () => {};
  m.init({}, cx);
  return m;
}

for (const plugin of [true, false]) test(`pane-less child from focused mod pane on B never reads or writes tab owners (${plugin ? 'float' : 'system fallback'})`, async () => {
  const m = setup();
  const child = ref('t2', '/show/child');
  const raw = world.execFn;
  if (!plugin) world.execFn = (cmd, args) => args[0] === '--version' ? { code: 127, stdout: '' } : raw(cmd, args);
  let accessed = 0;
  let saved;
  Object.defineProperty(world.shared, OWNER, { get: () => { accessed++; return saved; }, set: value => { accessed++; saved = value; } });
  m.openFrom(child, page, cx); await tick();
  const accessesAfterOpen = accessed;
  assert.equal(world.overlays.some(o => o.layout), plugin);
  assert.equal(world.runCalls.some(([cmd]) => cmd === 'terminal.peek'), !plugin);
  m.pagesOf = () => [page];
  m.openList([child], 'Worker', false, 'pages');
  const accessesAfterList = accessed;
  assert.equal(world.overlays.at(-1).props.pages[0].owner, null);
  world.execFn = raw;
  world.focus = { tab: 'B', pane: 'p3', terminal: 't3' };
  // Use a fresh opener after a plugin miss, which is deliberately cached by the original.
  const placed = plugin ? m : Object.create(Mod.prototype);
  placed.openFrom(ref('t3', '/show/B'), page, cx); await tick();
  assert.equal(world.execCalls.find(([, args]) => args.includes('--show'))?.[1][1], 't3');
  assert.equal(accessesAfterOpen, 0, 'direct child click bypasses the map');
  assert.equal(accessesAfterList, 0, 'All Pages also bypasses the map');
  assert.deepEqual(saved, { B: 't3' });
});

test('placed click ignores an owner stored under the wrong tab and never substitutes an off-tab terminal', async () => {
  const m = setup();
  world.shared[OWNER] = { A: 't1', B: 't1' };
  m.openFrom(ref('t3', '/show/B'), page, cx); await tick();
  assert.equal(world.execCalls.find(([, args]) => args.includes('--show'))?.[1][1], 't3');
  assert.deepEqual(world.shared[OWNER], { A: 't1', B: 't3' });
});

for (const moved of ['owner', 'session', 'owner during plugin lookup', 'vanished owner']) test(`All Pages revalidates the ${moved} against the clicked session's live tab`, async () => {
  const m = setup();
  world.panes.push({ pane: 'p2', terminal: 't2', tab: 'B' });
  world.focus = { tab: 'B', pane: 'p2', terminal: 't2' };
  m.pagesOf = () => [page];
  m.openList([ref('t3', '/show/B')], 'B', false, 'pages');
  const props = world.overlays[0].props;
  assert.equal(props.pages[0].owner, 't2');
  const list = Object.create(Mod.prototype);
  world.props = props;
  list.init(props, cx);
  world.props = undefined;
  const move = () => {
    if (moved === 'session') {
      world.panes[1] = { pane: 'new-session', terminal: 't3', tab: 'A' };
      world.focus = { tab: 'B', pane: 'p2', terminal: 't2' };
    } else if (moved === 'vanished owner') {
      world.panes.pop();
      world.terminals = world.terminals.filter(t => t.address !== 't2');
      world.focus = { tab: 'A', pane: 'p1', terminal: 't1' };
    } else {
      world.panes[3] = { pane: 'new-owner', terminal: 't2', tab: 'A' };
      world.focus = { tab: 'A', pane: 'new-owner', terminal: 't2' };
    }
  };
  const lookup = Promise.withResolvers();
  if (moved === 'owner during plugin lookup') {
    const raw = world.execFn;
    world.execFn = (cmd, args) => args[0] === '--version' ? lookup.promise : raw(cmd, args);
  } else move();
  list.render(cx).kids.find(el => el.props?.id === 'pages-body').kids[0].props.on_click({}, cx);
  if (moved === 'owner during plugin lookup') {
    await tick();
    assert.ok(world.execCalls.some(([, args]) => args[0] === '--version'));
    move();
    lookup.resolve(ok());
  }
  await tick();
  const tab = moved === 'session' ? 'A' : 'B';
  const focus = moved === 'session' ? 'new-session' : 'p3';
  assert.equal(world.execCalls.find(([, args]) => args.includes('--show'))?.[1][1], 't3');
  assert.equal(world.shared[OWNER][tab], 't3');
  assert.deepEqual(world.runCalls.filter(([cmd]) => cmd === 'pane.focus'), [['pane.focus', { pane: focus }]]);
});

test('closing All Pages during plugin discovery cannot dispatch an open or focus a pane', async () => {
  const m = setup();
  m.pagesOf = () => [page];
  m.openList([ref('t3', '/show/B')], 'B', false, 'pages');
  const props = world.overlays[0].props;
  const list = Object.create(Mod.prototype);
  world.props = props;
  list.init(props, cx);
  world.props = undefined;
  const lookup = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === '--version' ? lookup.promise : raw(cmd, args);
  list.openPage(props.pages[0], cx); await tick();
  assert.ok(world.execCalls.some(([, args]) => args[0] === '--version'));
  list.close(cx);
  lookup.resolve(ok()); await tick();
  assert.ok(!world.execCalls.some(([cmd, args]) => cmd === 'xdg-open' || args[0] === '--owner'));
  assert.deepEqual(world.runCalls, []);
  assert.equal(world.shared['pi-foreman.seen'], undefined);
});

for (const [label, focus] of [
  ['plain shell', { tab: 'B', pane: 'p3', terminal: 't3', agent: 't1' }],
  ['mod pane', { tab: 'B', pane: 'pm', terminal: null, agent: 't1' }],
  ['mod pane with no agent-block selection', { tab: 'B', pane: 'pm', terminal: null }],
  ['terminal.show replacement', { tab: 'B', pane: 'p3', terminal: 't3', shown: 't2', agent: 't1' }],
]) test(`palette plan/note use keyboard focus on ${label}`, async () => {
  const m = setup();
  world.focus = focus;
  const { nodes } = parseRadarDoc(JSON.stringify({ v: 1, roots: [
    sess('one', 'One', { hcTerminal: 't1', show: { dir: '/show/A' } }),
    sess('two', 'Two', { hcTerminal: 't2', show: { dir: '/show/child' } }),
  ] }));
  m.radar.set('local', { ok: true, tree: buildTree(nodes), nodes, openPrs: [], tried: Date.now() });
  m.pagesOf = () => [page, note];
  world.commands = ['plan', 'note'];
  m.render(cx);
  m.listenCommands(cx);
  await tick();
  const reads = world.execCalls.filter(([, args]) => args[0] === 'pages').map(([, args]) => args[2]);
  assert.deepEqual(reads, focus.shown ? ['/show/child/pages/plan.html', '/show/child/pages/note-1.html'] : []);
  assert.equal(m.focusedSession?.address, focus.shown);
});
