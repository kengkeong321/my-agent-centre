const test = require('node:test');
const assert = require('node:assert');
const { chatsConfig, pickEvictions } = require('../main/claude');
const { pickOrphans } = require('../main/orphans');

test('chatsConfig: defaults, overrides and clamping', () => {
  assert.deepStrictEqual(chatsConfig({}), { idleCloseMs: 10 * 60 * 1000, maxLive: 6 });
  assert.deepStrictEqual(chatsConfig({ chats: { idleCloseMinutes: 3, maxLive: 2 } }), { idleCloseMs: 3 * 60 * 1000, maxLive: 2 });
  assert.deepStrictEqual(chatsConfig({ chats: { idleCloseMinutes: 0, maxLive: 999 } }), { idleCloseMs: 60 * 1000, maxLive: 50 });
  assert.deepStrictEqual(chatsConfig({ chats: { idleCloseMinutes: 'x', maxLive: null } }), { idleCloseMs: 10 * 60 * 1000, maxLive: 6 });
});

test('pickEvictions: nothing to close while under the limit', () => {
  assert.deepStrictEqual(pickEvictions([{ id: 'a', busy: false, lastUsed: 1 }], 2), []);
});

test('pickEvictions: closes the least recently used idle chat, never a busy one', () => {
  const live = [
    { id: 'old-busy', busy: true, lastUsed: 1 },
    { id: 'newer', busy: false, lastUsed: 30 },
    { id: 'older', busy: false, lastUsed: 20 },
  ];
  assert.deepStrictEqual(pickEvictions(live, 3), ['older']);
  assert.deepStrictEqual(pickEvictions(live, 2), ['older', 'newer']);
});

test('pickEvictions: null when every chat is busy', () => {
  assert.strictEqual(pickEvictions([{ id: 'a', busy: true }, { id: 'b', busy: true }], 2), null);
});

const CMD = 'C:\\x\\claude.exe --output-format stream-json --verbose --input-format stream-json';

test('pickOrphans: takes SDK chat processes of a dead previous run', () => {
  const prev = { pid: 100, startedAt: 1_000_000 };
  const r = { parentAlive: false, procs: [
    { pid: 1, created: 1_005_000, cmd: CMD },
    { pid: 2, created: 900_000, cmd: CMD }, // older than the previous run: pid reuse, left alone
    { pid: 3, created: 1_005_000, cmd: 'C:\\x\\claude.exe' }, // not an SDK chat process
  ] };
  assert.deepStrictEqual(pickOrphans(prev, r, 999), [1]);
});

test('pickOrphans: stops nothing when the parent is alive or is this run', () => {
  const r = { parentAlive: true, procs: [{ pid: 1, created: 5000, cmd: CMD }] };
  assert.deepStrictEqual(pickOrphans({ pid: 100, startedAt: 1000 }, r, 999), []);
  assert.deepStrictEqual(pickOrphans({ pid: 999, startedAt: 1000 }, { ...r, parentAlive: false }, 999), []);
  assert.deepStrictEqual(pickOrphans(null, r, 999), []);
});
