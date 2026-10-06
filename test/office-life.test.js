// The living office's rules (renderer/office-life.js): where a state sends its person, and how it walks there.
const test = require('node:test');
const assert = require('node:assert/strict');

const load = async () => ({ ...(await import('../renderer/office-life.js')), ...(await import('../renderer/office.js')) });
const agent = (id, parentId, kind, more) => ({ id, parentId, kind, active: !['waiting', 'done', 'error', 'idle'].includes(kind), asking: kind === 'needs-you', idle: false, name: id, ...more });

// Runs the office for `seconds` at 20 steps a second; returns the people and every position visited.
function run(m, list, seconds, people = new Map(), t0 = 0, trail = []) {
  const { slots, L } = m.floor(typeof list === 'function' ? list(0) : list);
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
  assert.equal(b.people.has('x1'), false); // the run sits at its type's desk, as the same person
  assert.equal(b.people.get('desk:api').pose, 'sit-type');
  assert.deepEqual(b.slots.get('desk:api'), a.slots.get('desk:api')); // the same desk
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
  const { people } = run(m, [agent('main', null, 'fixing'), agent('a', 'main', 'waiting'), agent('b', 'main', 'waiting'), agent('c', 'main', 'fixing')], 30);
  const [x, y] = [people.get('a'), people.get('b')];
  assert.equal(x.pose, 'talk');
  assert.ok(Math.hypot(x.x - y.x, x.z - y.z) < 1.5 && Math.hypot(x.x - y.x, x.z - y.z) > 0.5);
  assert.notEqual(x.say === '…', y.say === '…');
});

// Walls the people must respect: every desk top, the lead's wider desk, and the lead's glass wall (open at its door).
function assertClear(slots, L, trail) {
  for (const p of trail) {
    if (p.at !== 'walking') continue;
    for (const [id, s] of slots) {
      const half = id === 'main' ? 1.1 : 0.8;
      const inside = Math.abs(p.x - s.x) < half && p.z > s.z + 0.35 && p.z < s.z + 1.2;
      assert.ok(!inside, `${p.id} walked through ${id}'s desk at ${p.x.toFixed(2)}, ${p.z.toFixed(2)}`);
    }
  }
  if (!L.ceo) return;
  const last = new Map();
  for (const p of trail) {
    const q = last.get(p.id);
    if (q && (q.x - L.ceo.x0) * (p.x - L.ceo.x0) < 0) assert.ok(Math.abs(p.z - L.ceo.door) < 0.5, `${p.id} walked through the glass at z ${p.z.toFixed(2)}`);
    last.set(p.id, p);
  }
}
const idleDesk = (id, persona) => ({ ...agent(id, 'main', 'idle', { idle: true }), persona });

test('agents that are not called do more than sleep, each in its own way', async () => {
  const m = await load();
  const sleepy = m.PERSONAS.find((p) => p.name === 'Sleepy');
  const gym = m.PERSONAS.find((p) => p.name === 'Gym buff');
  const mix = (persona, id) => {
    const n = new Map();
    for (let t = 0; t < 3000; t += 10) { const w = m.idleActivity(id, persona, t); n.set(w, (n.get(w) || 0) + 1); }
    return n;
  };
  assert.equal(m.idleActivity('desk:api', gym, 123), m.idleActivity('desk:api', gym, 123)); // steady
  assert.ok(mix(gym, 'desk:api').size >= 3);
  assert.ok((mix(sleepy, 'desk:db').get('sleep') || 0) > (mix(gym, 'desk:db').get('sleep') || 0));
  assert.ok((mix(gym, 'desk:db').get('stretch') || 0) > 0);
  // In the office: an idle desk visits several places over five minutes, and a sleepy one sleeps.
  const list = [agent('main', null, 'fixing'), idleDesk('desk:x', m.PERSONAS[0]), idleDesk('desk:y', sleepy), idleDesk('desk:z', gym)];
  const { slots, L, trail } = run(m, list, 300);
  const where = (id) => new Set(trail.filter((p) => p.id === id && p.at !== 'walking').map((p) => p.at));
  assert.ok(where('desk:x').size >= 2, `desk:x only did ${[...where('desk:x')]}`);
  assert.ok(where('desk:y').has('sleep'));
  for (const id of ['desk:x', 'desk:y', 'desk:z']) {
    for (const w of where(id)) assert.ok(!['shelf', 'board', 'files', 'rack'].includes(w), `free time used the ${w}`);
  }
  assertClear(slots, L, trail);
});

test('quips are said only in free time', async () => {
  const m = await load();
  const persona = m.PERSONAS[0];
  const idleList = [agent('main', null, 'fixing'), idleDesk('desk:x', persona)];
  const busyList = [agent('main', null, 'fixing'), { ...agent('x', 'main', 'fixing'), persona }];
  const idle = run(m, idleList, 1);
  const busy = run(m, busyList, 1);
  let heard = false;
  for (let t = 1; t < 200; t += 0.25) {
    m.tick(idle.people, idleList, idle.slots, idle.L, 0.25, t);
    m.tick(busy.people, busyList, busy.slots, busy.L, 0.25, t);
    if (persona.quips.includes(idle.people.get('desk:x').say)) heard = true;
    assert.ok(!persona.quips.includes(busy.people.get('x').say));
  }
  assert.ok(heard);
});

test('the lead walks out of its room through the door, and back', async () => {
  const m = await load();
  const team = (t) => [agent('main', null, t < 20 ? 'delegating' : 'fixing'), agent('a', 'main', 'fixing'), agent('b', 'main', 'reading'), agent('c', 'a', 'fixing')];
  const { people, slots, L, trail } = run(m, team, 60);
  assert.ok(trail.some((p) => p.id === 'main' && p.at === 'child'));
  const lead = people.get('main');
  assert.equal(lead.at, 'desk');
  assert.ok(Math.abs(lead.x - slots.get('main').x) < 0.3);
  assertClear(slots, L, trail);
  // A subagent of the lead reports at the lead's desk, inside its room.
  const rep = run(m, (t) => [agent('main', null, 'fixing'), agent('s', 'main', t < 2 ? 'fixing' : 'done')], 30);
  const at = rep.trail.find((p) => p.id === 's' && p.at === 'parent');
  assert.ok(at && at.x > rep.L.ceo.x0, 'it did not report inside the room of the lead');
  assertClear(rep.slots, rep.L, rep.trail);
});

test('the lead waiting on you spends the time in its own room', async () => {
  const m = await load();
  const { slots, L, trail } = run(m, [agent('main', null, 'waiting'), agent('a', 'main', 'fixing')], 400);
  const at = new Set(trail.filter((p) => p.id === 'main' && p.at !== 'walking').map((p) => p.at));
  assert.ok([...at].some((w) => w.startsWith('ceo-')), `lead only did ${[...at]}`);
  assert.ok(!at.has('sleep'));
  assertClear(slots, L, trail);
});

test('a message sends its sender to the receiver, saying it, and the receiver answers', async () => {
  const m = await load();
  const msg = { to: 'b', text: 'schema is ready', ts: 0 };
  const team = (t) => [agent('main', null, 'fixing'), agent('a', 'main', 'fixing', t < 25 ? { msg, talkTo: 'b' } : {}), agent('b', 'main', 'fixing')];
  const { people, slots, L, trail } = run(m, team, 20);
  const a = people.get('a');
  assert.equal(a.at, 'peer');
  assert.equal(a.pose, 'talk');
  assert.equal(a.say, 'schema is ready');
  assert.equal(a.to, 'b');
  assert.ok(Math.hypot(a.x - slots.get('b').x, a.z - slots.get('b').z) < 1.5, 'it did not walk over to b');
  assert.equal(people.get('b').say, '…');
  assert.equal(people.get('b').to, 'a');
  assertClear(slots, L, trail);
  // When the message is old, the sender goes back to its own desk.
  const back = run(m, team, 20, people, 20);
  assert.equal(back.people.get('a').at, 'desk');
  assert.equal(back.people.get('a').say, '');
});

test('a group at the coffee chats: one speaker at a time, each with its own lines', async () => {
  const m = await load();
  const [p1, p2] = [m.PERSONAS[0], m.PERSONAS[2]];
  const list = [agent('main', null, 'fixing'), agent('a', 'main', 'waiting', { persona: p1 }), agent('b', 'main', 'waiting', { persona: p2 })];
  const { people, slots, L } = run(m, list, 30);
  const speakers = new Set();
  for (let t = 30; t < 60; t += 0.5) {
    m.tick(people, list, slots, L, 0.5, t);
    const [x, y] = [people.get('a'), people.get('b')];
    assert.ok(!(x.say && y.say), `both talk at ${t}`);
    if (x.say) { assert.ok(p1.quips.includes(x.say)); speakers.add('a'); }
    if (y.say) { assert.ok(p2.quips.includes(y.say)); speakers.add('b'); }
  }
  assert.equal(speakers.size, 2);
});
