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
  assert.deepEqual(busy.map((a) => a.id), ['main', 'desk:api', 'desk:db', 'desk:web', 'desk:Explore']); // db's seat stays second, its two runs share it
  const db = busy.find((a) => a.id === 'desk:db');
  assert.deepEqual([db.badge, db.role, db.n, db.runs.map((r) => r.id)], ['db ×2', 'db', 2, ['d1', 'd2']]);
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

test('the runs of a type share one desk, showing the run that needs you', async () => {
  const { seat } = await load();
  const defs = ['api', 'Explore'].map((type) => ({ type, badge: type, body: '#111', color: '#888' }));
  const run = (id, more) => ({ id, parentId: 'main', type: 'Explore', badge: 'Explore', name: id, active: true, asking: false, ...more });
  const out = seat([{ id: 'main', type: 'main' }, run('e1', { prompt: 'find x' }), run('e2', { asking: true, state: 'Needs you' }), run('e3'), { id: 'k', parentId: 'e3', type: 'api', badge: 'api' }], defs);
  assert.deepEqual(out.map((a) => a.id), ['main', 'desk:api', 'desk:Explore']);
  const ex = out.find((a) => a.id === 'desk:Explore');
  assert.equal(ex.badge, 'Explore ×3');
  assert.equal(ex.name, 'e2');
  assert.equal(ex.state, 'Needs you');
  assert.equal(ex.parentId, 'main');
  assert.deepEqual(ex.runs.map((r) => [r.id, r.prompt, r.asking]), [['e1', 'find x', false], ['e2', '', true], ['e3', '', false]]);
  assert.equal(out.find((a) => a.id === 'desk:api').parentId, 'main'); // a desk never moves when its agent starts
  const one = seat([{ id: 'main' }, run('e1')], defs).find((a) => a.id === 'desk:Explore');
  assert.deepEqual([one.badge, one.name, one.n], ['Explore', 'e1', 1]); // one run: no count
  assert.equal(seat([{ id: 'main' }], defs).find((a) => a.id === 'desk:Explore').idle, true);
});

test('a message finds its receiver by name, type or role, and the lead by its names', async () => {
  const { seat, talkTarget } = await load();
  const defs = [{ type: 'bantu-api', badge: 'API', body: '#111', color: '#888' }, { type: 'bantu-db', badge: 'DB', body: '#111', color: '#888' }];
  const list = seat([{ id: 'main', type: 'main', badge: 'Lead' }, { id: 'r1', parentId: 'main', type: 'bantu-api', badge: 'API', name: 'add endpoint' }], defs);
  assert.equal(talkTarget(list, 'main', 'bantu-api'), 'desk:bantu-api');
  assert.equal(talkTarget(list, 'main', 'API'), 'desk:bantu-api');
  assert.equal(talkTarget(list, 'main', 'r1'), 'desk:bantu-api');
  assert.equal(talkTarget(list, 'desk:bantu-api', 'bantu-db'), 'desk:bantu-db');
  assert.equal(talkTarget(list, 'desk:bantu-api', 'team-lead'), 'main');
  assert.equal(talkTarget(list, 'desk:bantu-api', 'bantu-api'), null); // not to itself
  assert.equal(talkTarget(list, 'main', 'nobody'), null);
  assert.equal(talkTarget(list, 'main', ''), null);
});

test('the lead sits in its own room right of the floor', async () => {
  const { floor } = await load();
  const team = [{ id: 'main', parentId: null }, { id: 'a', parentId: 'main' }, { id: 'b', parentId: 'main' }, { id: 'c', parentId: 'a' }];
  const { slots, L } = floor(team);
  const lead = slots.get('main');
  assert.ok(L.ceo && lead.x > L.ceo.x0 && lead.x < L.ceo.x1);
  for (const [id, s] of slots) if (id !== 'main') assert.ok(s.x < L.ceo.x0 - 2, `${id} is not on the open floor`);
  const front = Math.max(...[...slots].filter(([id]) => id !== 'main').map(([, p]) => p.z));
  assert.equal(slots.get('a').z, front); // the lead's subagents are the floor's front row
  assert.ok(L.room.x1 >= L.ceo.x1);
  assert.equal(floor([]).L.ceo, null);
});

test('the meeting room is left of the floor behind its glass, with a seat per chair and the chess table in the lounge', async () => {
  const { floor } = await load();
  const { MEET_SEATS } = await import('../renderer/office-life.js');
  for (const team of [[], [{ id: 'main', parentId: null }, { id: 'a', parentId: 'main' }, { id: 'b', parentId: 'main' }]]) {
    const { slots, L } = floor(team);
    assert.ok(L.meet && L.wallL < L.xL && L.meet.x1 === L.wallL && L.meet.x0 === L.room.x0);
    assert.equal(L.meet.seats.length, MEET_SEATS);
    for (const s of L.meet.seats) {
      assert.ok(s.x > L.meet.x0 && s.x < L.meet.x1, 'a seat outside the room');
      assert.equal(s.az, L.zF); // every seat is reached from the door on the front aisle
      assert.ok(s.via && s.via.length);
    }
    for (const [, s] of slots) assert.ok(s.x > L.wallL, 'a desk inside the meeting room');
    assert.ok(L.spots['meet-board'].x > L.meet.x0 && L.spots['meet-board'].x < L.meet.x1);
    assert.ok(L.chess && L.chess.x > L.xL && L.chess.x < L.room.x1 && L.chess.seats.length === 2);
    assert.ok(Math.abs(L.chess.seats[0].z - L.chess.seats[1].z) > 1); // the two stools face each other across the board
  }
});
