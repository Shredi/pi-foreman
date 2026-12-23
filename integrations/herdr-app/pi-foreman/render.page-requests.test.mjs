import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./stubs-hooks.mjs', import.meta.url);
const { world } = await import('./stubs.mjs');
const { default: Mod } = await import('./main.js');
const { sess, treeOf } = await import('./fixtures.mjs');
const plan = { id: 'plan', file: 'plan.html', kind: 'plan', version: 1 };
const note = { id: 'note-1', file: 'note-1.html', kind: 'note', version: 1 };
const worker = { address: 't2', mk: 'local', dir: '/show/worker', label: 'Worker' };
const cx = { timer: { every() {} }, spawn: f => f(cx), notify() {}, sleep: () => new Promise(() => {}) };
const tick = () => new Promise(setImmediate);
const ok = (stdout = '') => ({ code: 0, stdout });
const url = file => `http://127.0.0.1:8123/abcdefghijklmnopqrstuvwxyz/${file}`;
const seen = id => world.shared['pi-foreman.seen']?.[`local:/show/worker|${id}`];
const opens = () => world.execCalls.filter(([cmd, args]) => cmd === 'xdg-open' || args[0] === '--owner');
const actions = () => world.runCalls.filter(([cmd]) => cmd === 'pane.focus' || cmd === 'terminal.peek');

function boot(props = {}) {
  const m = Object.create(Mod.prototype);
  m.poll = m.pollPrs = m.pollWatch = m.ensurePages = () => {};
  world.props = props;
  m.init(props, cx);
  world.props = undefined;
  return m;
}

function place(kept) {
  world.panes = [{ pane: 'mod-pane', terminal: null, tab: 'A' }, { pane: 'p1', terminal: 't1', tab: 'B' }, ...(kept ? [{ pane: 'p2', terminal: 't2', tab: 'B' }] : [])];
  world.agents = [{ address: 't1', pane: 'p1', tab: 'B', status: 'idle' }, ...(kept ? [{ address: 't2', pane: 'p2', tab: 'B', status: 'idle' }] : [])];
}

function setup() {
  Object.assign(world, { shared: {}, files: new Map(), platform: 'linux', overlays: [], notices: [], execCalls: [], runCalls: [],
    terminals: [{ address: 't1', state: 'live' }, { address: 't2', parent: 't1', state: 'live' }],
    focus: { terminal: 't1', tab: 'B' }, spaces: [{ id: 's', active: true, machine: null, tabs: [{ id: 'A', active: false }, { id: 'B', active: true }] }] });
  place(false);
  world.execFn = (_cmd, args) => {
    if (args[0] === 'pages') return ok(url(args[2].split('/').at(-1)));
    if (args[0] === 'run') {
      const address = 't3';
      const labels = Object.fromEntries(args.flatMap((arg, i) => arg === '--label' ? [args[i + 1].split('=')] : []));
      world.terminals.push({ address, state: 'live', labels });
      return ok(JSON.stringify({ address }));
    }
    if (args[0] === 'get') {
      const terminal = world.terminals.find(t => t.address === args[1]);
      return terminal ? ok(JSON.stringify(terminal)) : { code: 3, stdout: '' };
    }
    if (args[0] === '--json') return ok('{"running":true}');
    return ok();
  };
  return boot();
}

function allPages(sidebar, ref) {
  sidebar.pagesOf = () => [plan, note];
  sidebar.openList([ref], ref.label, false, 'pages');
  const props = world.overlays.at(-1).props;
  const list = boot(props);
  return index => list.openPage(props.pages[index], cx);
}

function findById(el, prefix) {
  if (!el || typeof el !== 'object') return;
  if (el.props?.id?.startsWith(prefix)) return el;
  return el.kids?.map(k => findById(k, prefix)).find(Boolean) ?? findById(el.contentEl, prefix);
}

function unreadJoinedRoot() {
  const sidebar = setup();
  world.terminals = [{ address: 't1', state: 'live' }, { address: 't2', state: 'live', foreground: { pid: 123 } }];
  world.panes = [{ pane: 'p2', terminal: 't2', tab: 'A' }, { pane: 'p1', terminal: 't1', tab: 'B' }];
  world.focus = { terminal: 't1', tab: 'B', pane: 'p1' };
  world.agents = [{ address: 't2', pane: 'p2', tab: 'A', space: 's', status: 'idle', app: 'pi' }];
  // The root joins by PID, with no hcTerminal on either radar session.
  const childDir = '/show/child';
  const child = sess('child', 'Child', { parent: 'root', show: { dir: childDir } });
  const root = sess('root', 'Worker', { pid: 123, show: { dir: worker.dir } }, [child]);
  sidebar.radar.set('local', { ok: true, tree: [treeOf(root)], openPrs: [], tried: Date.now() });
  sidebar.pgs.set(`local|${worker.dir}`, { idx: { pages: [plan, note] } });
  sidebar.pgs.set(`local|${childDir}`, { idx: { pages: [plan] } });
  const view = sidebar.render(cx);
  findById(view, 'new:').props.on_click({}, cx);
  const props = world.overlays.at(-1).props;
  const pages = boot(props).render(cx);
  return { sidebar: view, pages, childRow: props.pages.find(p => p.dir === childDir) };
}

test('N new for a joined root raises its tab and focuses its pane, without giving its address to its child', async () => {
  const { pages, childRow } = unreadJoinedRoot();
  findById(pages, 'pw-0-plan').props.on_click({}, cx); await tick();
  assert.deepEqual(world.runCalls, [['tab.select', { id: 'A' }], ['pane.focus', { pane: 'p2' }]]);
  assert.equal(childRow.target.address, null);
});

test('a fast sidebar Note click supersedes a slow N new Plan click for the same joined root', async () => {
  const { sidebar, pages } = unreadJoinedRoot();
  const pending = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === 'pages' && args[2].endsWith('/plan.html') ? pending.promise : raw(cmd, args);
  findById(pages, 'pw-0-plan').props.on_click({}, cx); await tick();
  findById(sidebar, 'pg-note:root').props.on_click({}, cx); await tick();
  pending.resolve(ok(url(plan.file))); await tick();
  assert.deepEqual(opens().map(([, args]) => args[3]), [url(note.file)]);
  assert.deepEqual(actions(), [['pane.focus', { pane: 'p2' }]]);
  assert.ok(seen(note.id));
  assert.equal(seen(plan.id), undefined);
});

for (const kept of [true, false]) test(`Rule 1: a newer sidebar click wins when the All Pages target is ${kept ? 'kept' : 'parked'}`, async () => {
  const sidebar = setup();
  place(!kept);
  const listClick = allPages(sidebar, worker);
  const pending = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === 'pages' && args[2].endsWith('/plan.html') ? pending.promise : raw(cmd, args);
  listClick(0); await tick();
  place(kept);
  sidebar.openFrom(worker, note, cx); await tick();
  if (!kept) boot(world.overlays.at(-1).layout.children[0].content.props);
  pending.resolve(ok(url(plan.file))); await tick();
  assert.deepEqual(opens().map(([, args]) => args[3]), [url(note.file)]);
  assert.deepEqual(actions(), kept ? [['pane.focus', { pane: 'p2' }]] : []);
  assert.ok(seen(note.id));
  assert.equal(seen(plan.id), undefined);
  assert.deepEqual(world.notices, []);
});

test('Rule 2: the live All Pages request falls back once after 8 s + 8 s + 5 s; the stale sidebar request does not', async t => {
  const sidebar = setup();
  const listClick = allPages(sidebar, worker);
  const slowSidebar = Promise.withResolvers();
  const slowGet = Promise.withResolvers();
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const raw = world.execFn;
  let checking = false;
  world.execFn = (cmd, args) => {
    if (args[0] === 'pages' && args[2].endsWith('/plan.html')) return slowSidebar.promise;
    if (args[0] === 'run' || args[0] === '--owner') time += 8000;
    if (args[0] === 'get' && !checking) { checking = true; return slowGet.promise; }
    return raw(cmd, args);
  };
  sidebar.openFrom(worker, plan, cx); await tick();
  listClick(1); await tick();
  assert.ok(checking);
  time += 5000;
  world.terminals.pop();
  sidebar.floats.sweep(cx); await tick();
  slowGet.resolve({ code: 3, stdout: '' });
  slowSidebar.resolve(ok(url(plan.file))); await tick();
  sidebar.floats.sweep(cx); await tick();
  assert.deepEqual(opens().filter(([cmd]) => cmd === 'xdg-open').map(([, args]) => args), [[url(note.file)]]);
  assert.deepEqual(actions(), [['terminal.peek', { terminal: worker.address }]]);
  assert.ok(seen(note.id));
  assert.equal(seen(plan.id), undefined);
  assert.equal(world.overlays.some(o => o.layout), false);
  assert.equal(Object.keys(world.shared['pi-foreman.floatOwner'].viewers).length, 0);
});

test('Rule 1: the remote terminal and its local attach identify the same page request', async t => {
  const sidebar = setup();
  const ref = { ...worker, mk: 'box', machine: 'box', address: 'box/t7', target: { address: 'box/t7', machine: 'box', hcTerminal: 't7', remote: true } };
  const listClick = allPages(sidebar, ref);
  const delayed = Promise.withResolvers();
  world.files.set(`${ref.dir}/pages/${plan.file}`, 'plan');
  world.files.set(`${ref.dir}/pages/${note.file}`, 'note');
  world.beforeWrite = path => path.endsWith('/slot-w0.html') ? delayed.promise : undefined;
  t.after(() => { delete world.beforeWrite; });
  listClick(0); await tick();
  sidebar.openFrom({ ...ref, address: 't2', target: { ...ref.target, address: 't2' } }, note, cx); await tick();
  delayed.resolve(); await tick();
  assert.deepEqual(opens().map(([cmd, args]) => [cmd, args]), [['xdg-open', ['/app/mods/pi-foreman/cache/pages/slot-s0.html']]]);
  assert.deepEqual(Object.keys(world.shared['pi-foreman.seen']), [`box:${ref.dir}|${note.id}`]);
});

test('Rule 3: an addressless radar card and its All Pages row share a request without selecting a mod pane', async () => {
  const sidebar = setup();
  const child = sess('child', 'Worker', { parent: 'parent', show: { dir: worker.dir } });
  sidebar.radar.set('local', { ok: true, tree: [treeOf(sess('parent', 'Parent', { hcTerminal: 't1' }, [child]))], openPrs: [], tried: Date.now() });
  const listClick = allPages(sidebar, { ...worker, address: '' });
  function button(el) {
    if (!el || typeof el !== 'object') return;
    if (el.props.id?.startsWith('pg-plan:')) return el;
    return el.kids?.map(button).find(Boolean) ?? button(el.contentEl);
  }
  const delayed = Promise.withResolvers();
  const raw = world.execFn;
  world.execFn = (cmd, args) => args[0] === 'pages' && args[2].endsWith('/note-1.html') ? delayed.promise : raw(cmd, args);
  listClick(1); await tick();
  const planButton = button(sidebar.render(cx));
  assert.ok(planButton);
  planButton.props.on_click({}, cx); await tick();
  delayed.resolve(ok(url(note.file))); await tick();
  assert.equal(opens().length, 1);
  assert.ok(opens()[0][1].includes(url(plan.file)));
  assert.deepEqual(actions(), []);
  assert.ok(seen(plan.id));
  assert.equal(seen(note.id), undefined);
});
