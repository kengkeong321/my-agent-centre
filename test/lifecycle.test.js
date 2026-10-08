// The main process's module registry (main/lifecycle.js): page-event forwarding, stop order, error
// isolation at quit, and a parity guard that every stoppable module main.js builds is registered.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Lifecycle } = require('../main/lifecycle');

// A sink that records (channel, payload) pairs.
function sink() {
  const sent = [];
  const send = (ch, payload) => sent.push([ch, payload]);
  return { sent, send };
}

// A fake module whose stop records into a shared log.
function fakeModule(name, log) {
  const m = new EventEmitter();
  m.stop = () => log.push(name);
  return m;
}

// ───── Events ────────────────────────────────────────────────────
test('events go to their page channel with the payload as it is', () => {
  const life = new Lifecycle();
  const { sent, send } = sink();
  const a = new EventEmitter();
  life.add('a', a, { events: { status: 'a:status', 'devices-changed': 'a:devicesChanged' } });
  life.wire(send);
  const p = { x: 1 };
  a.emit('status', p);
  a.emit('devices-changed', [1, 2]);
  a.emit('unlisted', 'ignored');
  assert.deepEqual(sent, [['a:status', p], ['a:devicesChanged', [1, 2]]]);
  assert.equal(sent[0][1], p, 'the same object, not a copy');
});

test('a mapping function picks the channel and payload; a falsy result sends nothing', () => {
  const life = new Lifecycle();
  const { sent, send } = sink();
  const a = new EventEmitter();
  life.add('a', a, { events: { data: (p) => (p.keep ? ['a:data', p.body] : null) } });
  life.wire(send);
  a.emit('data', { keep: true, body: 'hi' });
  a.emit('data', { keep: false, body: 'no' });
  assert.deepEqual(sent, [['a:data', 'hi']]);
});

test('an entry added after wire() is wired on add, in place among its other listeners', () => {
  const life = new Lifecycle();
  const order = [];
  life.wire((ch) => order.push(`page:${ch}`));
  const a = new EventEmitter();
  life.add('a', a, { events: { chat: 'a:chat' } });
  a.on('chat', () => order.push('later listener'));
  a.emit('chat', {});
  assert.deepEqual(order, ['page:a:chat', 'later listener']);
});

test('wire() subscribes each entry once', () => {
  const life = new Lifecycle();
  const { sent, send } = sink();
  const a = new EventEmitter();
  life.add('a', a, { events: { s: 'a:s' } });
  life.wire(send);
  life.wire(send);
  a.emit('s', 1);
  assert.equal(sent.length, 1);
});

test('a name registered twice throws', () => {
  const life = new Lifecycle();
  life.add('a', {});
  assert.throws(() => life.add('a', {}), /registered twice/);
});
// ─────────────────────────────────────────────────────────

// ───── stopAll ────────────────────────────────────────────────────
test('stopAll follows the given order, then the rest in reverse registration order', () => {
  const log = [];
  const life = new Lifecycle();
  for (const n of ['a', 'b', 'c', 'd', 'e']) life.add(n, fakeModule(n, log), { stop: (x) => x.stop() });
  life.stopAll(['c', 'a']);
  assert.deepEqual(log, ['c', 'a', 'e', 'd', 'b']);
});

test('stopAll with no order stops in reverse registration order', () => {
  const log = [];
  const life = new Lifecycle();
  for (const n of ['a', 'b', 'c']) life.add(n, fakeModule(n, log), { stop: (x) => x.stop() });
  life.stopAll();
  assert.deepEqual(log, ['c', 'b', 'a']);
});

test('a failing stop is logged and the rest still stop', () => {
  const log = [];
  const logged = [];
  const life = new Lifecycle({ log: (...a) => logged.push(a.join(' ')) });
  life.add('a', fakeModule('a', log), { stop: (x) => x.stop() });
  life.add('bad', {}, { stop: () => { throw new Error('boom'); } });
  life.add('c', fakeModule('c', log), { stop: (x) => x.stop() });
  const errors = life.stopAll(['a', 'bad', 'c']);
  assert.deepEqual(log, ['a', 'c']);
  assert.deepEqual(errors.map((e) => [e.name, e.error.message]), [['bad', 'boom']]);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /bad/);
});

test('an entry without stop is skipped; an unknown name is logged', () => {
  const log = [];
  const logged = [];
  const life = new Lifecycle({ log: (...a) => logged.push(a.join(' ')) });
  life.add('events-only', new EventEmitter(), { events: { s: 'x:s' } });
  life.add('a', fakeModule('a', log), { stop: (x) => x.stop() });
  assert.deepEqual(life.stopAll(['nope', 'events-only', 'a']), []);
  assert.deepEqual(log, ['a']);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /nope/);
});

test('a collection entry stops every member', () => {
  const life = new Lifecycle();
  const m = new Map();
  const done = [];
  for (const id of [1, 2]) m.set(id, { unwatch: () => done.push(id) });
  life.add('watchers', m, { stop: (c) => { for (const x of c.values()) x.unwatch(); } });
  life.stopAll(['watchers']);
  assert.deepEqual(done, [1, 2]);
});
// ─────────────────────────────────────────────────────────

// ───── Parity with main.js ────────────────────────────────────────────────────
// main.js needs Electron, so it is read as text: every top-level `const x = new Class(...)` whose class
// has a stop / close / kill / unwatch method must be registered with life.add, and every registered name
// must appear in before-quit's stop order.
const MAIN_DIR = path.join(__dirname, '..', 'main');
const mainSrc = fs.readFileSync(path.join(MAIN_DIR, 'main.js'), 'utf8');
const STOP_METHOD = /^ {2}(?:async )?(stop|stopAll|close|closeAll|kill|killAll|unwatch)\s*\(/m;
// Built in main.js but deliberately not registered, with the reason.
const EXEMPT = {
  explorer: 'stateless calls only; watching goes through explorerFor, whose instances are the explorerWatchers entry',
  life: 'the registry itself',
};
// Stoppable classes built inside a function (one per window) and the registered collection that holds them.
const PER_WINDOW = { Explorer: 'explorerWatchers' };

// Class name -> its module file, from main.js's `const { A, B } = require('./file')` lines.
function classFiles() {
  const out = {};
  for (const m of mainSrc.matchAll(/^const \{([^}]+)\} = require\('\.\/([\w-]+)'\);/gm)) {
    for (const name of m[1].split(',').map((s) => s.trim()).filter(Boolean)) out[name] = m[2];
  }
  return out;
}

function hasStop(cls, file) {
  const src = fs.readFileSync(path.join(MAIN_DIR, `${file}.js`), 'utf8');
  const start = src.indexOf(`class ${cls} `);
  assert.ok(start >= 0, `class ${cls} in main/${file}.js`);
  const end = src.indexOf('\n}', start);
  return STOP_METHOD.test(src.slice(start, end < 0 ? undefined : end));
}

const registered = () => new Map([...mainSrc.matchAll(/\blife\.add\('(\w+)',\s*(\w+)/g)].map((m) => [m[1], m[2]]));

test('every stoppable module main.js builds at top level is registered', () => {
  const files = classFiles();
  const regVars = new Set(registered().values());
  const built = [...mainSrc.matchAll(/^const (\w+) = new (\w+)\(/gm)].filter((m) => files[m[2]]);
  assert.ok(built.length >= 10, 'the parse found main.js\'s modules');
  const stoppable = built.filter((m) => hasStop(m[2], files[m[2]])).map((m) => m[1]);
  assert.ok(stoppable.includes('watcher') && stoppable.includes('terminals'), 'the parse sees stop methods');
  const missing = stoppable.filter((v) => !regVars.has(v) && !EXEMPT[v]);
  assert.deepEqual(missing, [], 'stoppable modules not registered with life.add');
});

test('every stoppable module built inside a function belongs to a registered collection', () => {
  const files = classFiles();
  const names = new Set(registered().keys());
  for (const m of mainSrc.matchAll(/^ +(?:const |let )?\w+ = new (\w+)\(/gm)) {
    const cls = m[1];
    if (!files[cls] || !hasStop(cls, files[cls])) continue;
    assert.ok(PER_WINDOW[cls], `${cls} is built inside a function: register its collection and list it in PER_WINDOW`);
    assert.ok(names.has(PER_WINDOW[cls]), `${PER_WINDOW[cls]} is registered`);
  }
});

test('before-quit names every registered module in its stop order, once', () => {
  const m = mainSrc.match(/app\.on\('before-quit',[\s\S]*?life\.stopAll\(\[([^\]]*)\]\)/);
  assert.ok(m, 'before-quit calls life.stopAll([...])');
  const order = [...m[1].matchAll(/'(\w+)'/g)].map((x) => x[1]);
  assert.deepEqual([...order].sort(), [...registered().keys()].sort());
  assert.equal(new Set(order).size, order.length);
});

test('page fan-out goes through the registry, not hand-wired toPage listeners', () => {
  assert.deepEqual([...mainSrc.matchAll(/\.on\([^\n]*toPage\(/g)].map((x) => x[0]), []);
});
// ─────────────────────────────────────────────────────────
