// The 3D office's desk layout (renderer/office.js is an ES module, so it is imported, not required).
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../renderer/office.js');
const key = (s) => `${s.x},${s.z}`;

test('every agent gets its own desk, the lead in the front row', async () => {
  const { deskSlots } = await load();
  const agents = [
    { id: 'a1', parentId: 'main' }, { id: 'main', parentId: null }, { id: 'a2', parentId: 'main' },
    { id: 'a3', parentId: 'a1' }, { id: 'a4', parentId: 'a1' }, { id: 'lost', parentId: 'gone' },
  ];
  const slots = deskSlots(agents);
  assert.equal(slots.size, agents.length);
  assert.equal(new Set([...slots.values()].map(key)).size, agents.length);
  const main = slots.get('main');
  assert.equal(main.z, 0);
  for (const s of slots.values()) assert.ok(s.z <= main.z);
  assert.ok(slots.get('a1').z < main.z && slots.get('a3').z < slots.get('a1').z); // each level one row back
  assert.equal(slots.get('a1').x, (slots.get('a3').x + slots.get('a4').x) / 2);     // a parent sits centred on its children
  assert.equal(slots.get('lost').z, 0);                                             // an unknown parent: front row
});

test('every defined agent keeps a desk, and a running one takes its own', async () => {
  const { seat } = await load();
  const defs = ['api', 'db', 'web'].map((type) => ({ type, badge: type, body: '#111', color: '#888' }));
  const idle = seat([{ id: 'main', type: 'main' }], defs);
  assert.deepEqual(idle.map((a) => a.id), ['main', 'desk:api', 'desk:db', 'desk:web']);
  assert.ok(idle.slice(1).every((a) => a.parentId === 'main' && a.dim && a.state === 'Idle'));
  const busy = seat([{ id: 'x1', type: 'Explore' }, { id: 'main', type: 'main' }, { id: 'd1', type: 'db' }, { id: 'd2', type: 'db' }], defs);
  assert.deepEqual(busy.map((a) => a.id), ['main', 'desk:api', 'd1', 'd2', 'desk:web', 'x1']); // db's seat stays second
  assert.deepEqual(seat([], defs).map((a) => a.parentId), [null, null, null]);
  assert.deepEqual(seat([{ id: 'main' }], []), [{ id: 'main' }]);
});

test('a wide team wraps into rows of four behind its lead', async () => {
  const { deskSlots } = await load();
  const team = [{ id: 'main', parentId: null }, ...Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, parentId: 'main' }))];
  const slots = deskSlots(team);
  assert.equal(new Set([...slots.values()].map(key)).size, 10);
  const rows = new Map();
  for (const [id, s] of slots) if (id !== 'main') rows.set(s.z, (rows.get(s.z) || 0) + 1);
  assert.deepEqual([...rows.values()], [4, 4, 1]);
  assert.equal(slots.get('main').x, (slots.get('a0').x + slots.get('a3').x) / 2);
});

test('empty, single and looping teams do not throw', async () => {
  const { deskSlots } = await load();
  assert.equal(deskSlots([]).size, 0);
  assert.deepEqual(deskSlots([{ id: 'main', parentId: null }]).get('main'), { x: 0, z: 0 });
  const loop = deskSlots([{ id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' }, { id: 'c', parentId: 'c' }]);
  assert.equal(loop.size, 3);
  assert.equal(new Set([...loop.values()].map(key)).size, 3);
});
