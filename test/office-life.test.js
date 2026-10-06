// The living office's rules (renderer/office-life.js): where a state sends its person, and how it walks there.
const test = require('node:test');
const assert = require('node:assert/strict');

const load = async () => ({ ...(await import('../renderer/office-life.js')), ...(await import('../renderer/office.js')) });
const agent = (id, parentId, kind, more) => ({ id, parentId, kind, active: !['waiting', 'done', 'error', 'idle'].includes(kind), asking: kind === 'needs-you', idle: false, name: id, ...more });

// Runs the office for `seconds` at 20 steps a second; returns the people and every position visited.
function run(m, list, seconds, people = new Map(), t0 = 0, trail = []) {
  const slots = m.deskSlots(typeof list === 'function' ? list(0) : list);
  const L = m.layout(slots);
  for (let i = 1; i <= seconds * 20; i++) {
    m.tick(people, typeof list === 'function' ? list(t0 + i / 20) : list, slots, L, 0.05, t0 + i / 20);
    for (const p of people.values()) trail.push({ id: p.id, x: p.x, z: p.z, at: p.at });
  }
  return { people, slots, L, trail };
}

test('every state has a place, and each person ends up at it', async () => {
  const m = await load();
  const kinds = ['thinking', 'reading', 'searching', 'fixing', 'developing', 'running', 'testing', 'git', 'planning', 'delegating', 'talking', 'connector', 'needs-you', 'waiting', 'done', 'error'];
  for (const k of kinds) assert.ok(m.PLACE_OF[k], `no place for ${k}`);
  const list = [agent('main', null, 'delegating'), ...kinds.filter((k) => k !== 'delegating').map((k, i) => agent(`a${i}`, 'main', k)), agent('made-up', 'main', 'some-new-state')];
  const { people, slots, L } = run(m, list, 40);
  for (const a of list) {
    const p = people.get(a.id);
    assert.notEqual(p.at, 'walking', `${a.kind} is still walking`);
    const place = m.PLACE_OF[a.kind] || 'desk';
    const home = slots.get(a.id);
    if (place === 'desk') assert.ok(Math.hypot(p.x - home.x, p.z - home.z) < 0.5, `${a.kind} left its desk`);
    else if (L.spots[place]) assert.ok(Math.hypot(p.x - L.spots[place].x, p.z - L.spots[place].z) < 2.2, `${a.kind} is not at the ${place}`);
  }
  assert.equal(people.get('main').at, 'child');
  assert.equal(people.get('made-up').pose, 'sit-type');
  assert.equal(people.get('a11').pose, 'wave'); // needs-you
});

test('an agent that was never called sleeps at its desk and wakes when it runs', async () => {
  const m = await load();
  const defs = [{ type: 'api', badge: 'api', body: '#111', color: '#888' }];
  const idle = m.seat([agent('main', null, 'fixing', { type: 'main' })], defs);
  const a = run(m, idle, 3);
  const sleeper = a.people.get('desk:api');
  assert.equal(sleeper.pose, 'sleep');
  assert.equal(sleeper.say, 'z z z');
  assert.ok(a.trail.filter((p) => p.id === 'desk:api').every((p) => p.at !== 'walking'));
  const busy = m.seat([agent('main', null, 'delegating', { type: 'main' }), agent('x1', 'main', 'fixing', { type: 'api' })], defs);
  const b = run(m, busy, 3, a.people, 3);
  assert.equal(b.people.has('desk:api'), false);
  assert.equal(b.people.get('x1').pose, 'sit-type');
  assert.deepEqual(b.slots.get('x1'), a.slots.get('desk:api')); // the same desk
});

test('nobody walks through a desk', async () => {
  const m = await load();
  const kinds = ['reading', 'searching', 'running', 'planning', 'waiting', 'delegating', 'waiting', 'reading', 'testing', 'planning'];
  const flat = [agent('main', null, 'delegating'), ...kinds.map((k, i) => agent(`a${i}`, 'main', k))];
  const deep = [agent('main', null, 'delegating'), agent('b', 'main', 'delegating'), agent('c', 'main', 'reading'), agent('d', 'b', 'running'), agent('e', 'b', 'waiting'), agent('f', 'd', 'planning')];
  for (const list of [flat, deep]) {
    const { slots, trail } = run(m, list, 40);
    for (const p of trail) {
      if (p.at !== 'walking') continue;
      for (const [id, s] of slots) {
        // The desk top; a person may cross its own chair, which is behind this box.
        const inside = Math.abs(p.x - s.x) < 0.8 && p.z > s.z + 0.3 && p.z < s.z + 1.15;
        assert.ok(!inside, `${p.id} walked through ${id}'s desk at ${p.x.toFixed(2)}, ${p.z.toFixed(2)}`);
      }
    }
  }
});

test('one-second states do not make a person leave its desk', async () => {
  const m = await load();
  const flip = (t) => [agent('main', null, Math.floor(t) % 2 ? 'reading' : 'running')];
  const { trail } = run(m, flip, 12);
  assert.ok(trail.every((p) => p.at !== 'walking'));
});

test('a finished subagent reports to its parent once, then sleeps', async () => {
  const m = await load();
  const working = [agent('main', null, 'fixing'), agent('s', 'main', 'fixing')];
  const a = run(m, working, 2);
  const done = [agent('main', null, 'fixing'), agent('s', 'main', 'done')];
  const b = run(m, done, 30, a.people, 2);
  assert.ok(b.trail.some((p) => p.id === 's' && p.at === 'parent'));
  assert.equal(b.people.get('s').pose, 'sleep');
  // One that was already finished when the office opened stays where it is.
  const c = run(m, done, 10);
  assert.ok(c.trail.every((p) => p.at !== 'walking' && p.at !== 'parent'));
});

test('two or more waiting agents stand together and take turns talking', async () => {
  const m = await load();
  const { people } = run(m, [agent('main', null, 'waiting'), agent('a', 'main', 'waiting'), agent('b', 'main', 'fixing')], 30);
  const [x, y] = [people.get('main'), people.get('a')];
  assert.equal(x.pose, 'talk');
  assert.ok(Math.hypot(x.x - y.x, x.z - y.z) < 1.5 && Math.hypot(x.x - y.x, x.z - y.z) > 0.5);
  assert.notEqual(x.say === '…', y.say === '…');
});
