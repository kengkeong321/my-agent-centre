// What the people in the 3D office do. Pure data in, data out — no Three.js and no DOM — so the
// rules can be tested with node (test/office-life.test.js). office.js draws what tick() decides.
//
// A working person's place follows the agent's real state: a glance at the office tells what each
// agent is doing. A person whose agent is not called (an idle desk, a subagent that has finished and
// reported, the lead waiting on you) has free time instead, and spends it the way its personality
// likes: a nap, the phone, the coffee corner, the lounge sofa, the window, the plant. Free time only
// uses places no working state uses, so the office still reads at a glance.

export const SPEED = 1.7;      // walking, metres per second
export const SETTLE = 1.5;     // a state must hold this long before its person leaves for another place
export const DWELL = 4;        // and a person who arrived somewhere stays at least this long
export const REPORT = 3;       // how long a finished subagent stands at its parent's desk
export const AISLE = 1.5;      // the free strip behind a desk row is this far behind the desks
export const IDLE_BLOCK = 30;  // a person with free time picks something new to do about this often
export const CEO_W = 5.2;      // the lead's own room, right of the open floor
export const TURN = 3.5;       // in a group chat at the coffee or the sofa, each line lasts this long
const SEAT = 0.05;             // the chair, behind the desk's own origin

// State key (config.json "states") → where its person goes. Anything else stays at the desk.
export const PLACE_OF = {
  thinking: 'desk', fixing: 'desk', developing: 'desk', git: 'desk', done: 'desk', error: 'desk',
  reading: 'shelf', searching: 'files', running: 'rack', testing: 'rack', connector: 'rack',
  planning: 'board', delegating: 'child', talking: 'front', 'needs-you': 'front', waiting: 'coffee',
};
const DESK_POSE = { thinking: 'sit-think', error: 'slump', done: 'sit-back' };
const SPOT_POSE = {
  shelf: 'read', files: 'tap', rack: 'tap', board: 'write', child: 'talk', parent: 'talk', peer: 'talk',
  window: 'gaze', plant: 'water', stretch: 'stretch', 'ceo-glass': 'gaze', 'ceo-call': 'call', 'ceo-sofa': 'sofa',
};
const HOME = new Set(['desk', 'sleep', 'phone', 'lean']); // all of these are the person's own chair
const SIDE = [0, 0.8, -0.8, 1.6, -1.6];  // where the 2nd, 3rd… person at the same place stands

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

// A steady number from a string (FNV-1a), and a steady 0…1 from a number.
export function seedOf(s) {
  let h = 2166136261;
  for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function rand(n) {
  n = Math.imul(n ^ (n >>> 15), 0x2c1b3c6d) >>> 0;
  n = Math.imul(n ^ (n >>> 12), 0x297a2d39) >>> 0;
  return ((n ^ (n >>> 15)) >>> 0) / 4294967296;
}

// Which of n hand-made entries an agent type gets. order = the type's place among the defined agents,
// so defined agents never share one; any other type falls back to a hash of its name.
export function pick(type, order, n) {
  return order != null && order >= 0 ? order % n : seedOf(type) % n;
}

// ───── Personalities ─────
// idle: free-time activities and their weights. speed: walking pace. tempo: how fast its gestures run
// (typing, fidgeting). stay: how long it sticks with one activity. quips: said now and then in free time.
export const PERSONAS = [
  { name: 'Coffee addict', blurb: 'never far from the coffee machine', speed: 1.15, tempo: 1.25, idle: { coffee: 6, phone: 1, window: 1, sleep: 1 }, quips: ['one more cup…', 'is this pot fresh?', 'decaf is a lie'] },
  { name: 'Sleepy', blurb: 'naps whenever nobody calls', speed: 0.8, tempo: 0.8, stay: 1.6, idle: { sleep: 7, lounge: 2, phone: 1 }, quips: ['five more minutes…', '*yawn*', 'wake me if it breaks'] },
  { name: 'Social butterfly', blurb: 'always chatting with someone', speed: 1.1, tempo: 1.1, idle: { coffee: 4, lounge: 4, phone: 1 }, quips: ['did you hear?', 'lunch later?', 'ha, nice one'] },
  { name: 'Gym buff', blurb: 'stretches every chance it gets', speed: 1.25, tempo: 1.1, idle: { stretch: 5, plant: 1, window: 1, coffee: 1 }, quips: ['stretch break!', 'posture check', 'ten more reps'] },
  { name: 'Gardener', blurb: 'looks after the office plants', speed: 0.95, tempo: 0.9, idle: { plant: 5, window: 2, coffee: 1 }, quips: ['you need water, buddy', 'a new leaf!', 'more sun over here'] },
  { name: 'Gamer', blurb: 'one more level on the phone', speed: 1.0, tempo: 1.4, idle: { phone: 5, lounge: 3, sleep: 1 }, quips: ['one more level', 'gg', 'lag!'] },
  { name: 'Daydreamer', blurb: 'stares out of the window', speed: 0.85, tempo: 0.85, stay: 1.4, idle: { window: 5, lounge: 2, sleep: 1 }, quips: ['nice clouds', 'what if…', 'hmm…'] },
  { name: 'Workaholic', blurb: 'checks messages even on a break', speed: 1.2, tempo: 1.35, stay: 0.7, idle: { phone: 4, stretch: 1, coffee: 2 }, quips: ['any tickets for me?', 'checking mail', 'I can take that'] },
  { name: 'Chill', blurb: 'lives on the lounge sofa', speed: 0.9, tempo: 0.9, idle: { lounge: 5, coffee: 2, sleep: 2 }, quips: ['all good', 'no rush', 'vibes'] },
  { name: 'Bookworm', blurb: 'reads on the sofa', speed: 0.95, tempo: 1.0, book: true, idle: { lounge: 5, window: 2, sleep: 1 }, quips: ['great chapter', 'shh, reading', 'one more page'] },
  { name: 'Neat freak', blurb: 'tidies and waters everything', speed: 1.1, tempo: 1.2, idle: { plant: 2, stretch: 2, window: 2, coffee: 1 }, quips: ['who left this mug?', 'tidy desk, tidy mind', 'labels!'] },
  { name: 'Night owl', blurb: 'sleepy by day, coffee to survive', speed: 0.95, tempo: 1.0, idle: { sleep: 4, coffee: 3, phone: 1 }, quips: ['too early for this', 'coffee first', 'I work best at 3am'] },
];
export const CEO = { name: 'CEO', blurb: 'watches the team from the corner office', speed: 1, tempo: 1, idle: { 'ceo-glass': 3, 'ceo-call': 3, lean: 2, 'ceo-sofa': 2, coffee: 1 }, quips: ['great work, team', 'let me call the client', 'ship it', 'big picture…'] };
const QUIET = { name: '', speed: 1, tempo: 1, idle: { sleep: 1 }, quips: [] }; // an agent office.js gave no personality
const personaOf = (a) => a.persona || (a.id === 'main' ? CEO : QUIET);

export function personaFor(type, order, lead) {
  return lead ? CEO : PERSONAS[pick(type, order, PERSONAS.length)];
}

// What a person with free time does at time t. Each person switches at its own moments (its id
// shifts the clock), so the office never changes all at once.
export function idleActivity(id, persona, t) {
  const seed = seedOf(id);
  const block = Math.floor(t / (IDLE_BLOCK * (persona.stay || 1)) + (seed % 997) / 997);
  const w = Object.entries(persona.idle);
  let r = rand((seed ^ Math.imul(block + 1, 0x9e3779b1)) >>> 0) * w.reduce((n, [, k]) => n + k, 0);
  for (const [what, k] of w) if ((r -= k) < 0) return what;
  return w[w.length - 1][0];
}
// ─────────────────────────────────────────────────────────

// The floor plan around the desks: slots = Map(id → { x, z }) from deskSlots(). People walk on the
// row aisles (lines of constant z) and on the two side corridors xL / xR; the amenities stand along
// the walls outside that ring. A spot is where a person stands (x, z, facing h) plus the point on
// the walkways it is reached from (ax, az, and whether that point is on an aisle 'h' or a corridor 'v').
// ceo: the lead gets its own glass-walled room right of the floor, its door on the front aisle (zF).
export function layout(slots, ceo = false) {
  const ps = [...slots.values()];
  const x0 = Math.min(0, ...ps.map((p) => p.x));
  const x1 = Math.max(0, ...ps.map((p) => p.x));
  const z0 = Math.min(0, ...ps.map((p) => p.z));
  const z1 = Math.max(0, ...ps.map((p) => p.z));
  const L = { xL: x0 - 2, xR: x1 + 2, zB: z0 - AISLE, zF: z1 + 2.2 };
  L.aisles = [...new Set([...ps.map((p) => p.z - AISLE), L.zB, L.zF])];
  const px = L.xR + 2.4; // the glass wall between the floor and the lead's room
  L.room = { x0: L.xL - 1.6, x1: ceo ? px + CEO_W : px, z0: L.zB - 1.6, z1: L.zF + 3.2 };
  const xc = (L.xL + L.xR) / 2;
  const w = L.xR - L.xL;
  const zc = (L.zB + L.zF) / 2;
  const sofa = L.xL + 1.5;
  L.spots = {
    board: { x: xc - w / 4, z: L.zB - 0.75, h: Math.PI, ax: xc - w / 4, az: L.zB, on: 'h' },
    shelf: { x: xc + w / 4 + 0.2, z: L.zB - 0.7, h: Math.PI, ax: xc + w / 4 + 0.2, az: L.zB, on: 'h' },
    files: { x: L.xL - 0.5, z: L.zB + 0.3, h: -Math.PI / 2, ax: L.xL, az: L.zB + 0.3, on: 'v' },
    rack: { x: L.xL - 0.5, z: L.zF - 0.9, h: -Math.PI / 2, ax: L.xL, az: L.zF - 0.9, on: 'v' },
    coffee: { x: L.xR + 0.5, z: zc - 0.4, h: Math.PI / 2, ax: L.xR, az: zc - 0.4, on: 'v' },
    // Free time only: the back-right window, the back-left plant, the lounge sofa in front.
    window: { x: L.xR + 0.9, z: L.zB - 0.9, h: Math.PI, ax: L.xR, az: L.zB, on: 'h' },
    plant: { x: L.xL - 0.6, z: L.zB - 0.9, h: Math.atan2(-0.5, -0.2), ax: L.xL, az: L.zB, on: 'h' },
    lounge: { x: sofa, z: L.zF + 1.0, h: Math.PI, ax: sofa, az: L.zF, on: 'h' },
  };
  L.lounge = { x: sofa, z: L.zF + 1.0 };
  L.ceo = null;
  if (ceo) {
    const chair = px + 2.6;
    const door = { ax: px + 0.55, az: L.zF, on: 'h' };
    L.ceo = {
      x0: px, x1: px + CEO_W, door: L.zF,
      // The lead's slot: its desk faces the camera, its door is on the front aisle, a visitor stands beside it.
      slot: { x: chair, z: L.zF + SEAT, ...door, visit: { x: chair - 0.95, z: L.zF + 0.05, h: Math.PI / 2 } },
    };
    L.spots['ceo-glass'] = { x: px + 0.6, z: L.zF - 1.7, h: -Math.PI / 2, ...door };
    L.spots['ceo-call'] = { x: px + 4.0, z: L.zF - 1.4, h: Math.PI * 0.8, ...door };
    L.spots['ceo-sofa'] = { x: px + 3.4, z: L.room.z0 + 0.65, h: 0, ...door };
  }
  return L;
}

// Walkway points from spot a to spot b: along a's line, across on a corridor or an aisle, along b's.
export function route(a, b, L) {
  const A = { x: a.ax, z: a.az };
  const B = { x: b.ax, z: b.az };
  const len = (pts) => pts.reduce((n, p, i) => n + (i ? dist(pts[i - 1], p) : 0), 0);
  const best = (ways) => ways.map((mid) => [A, ...mid, B]).sort((p, q) => len(p) - len(q))[0];
  if (a.on === 'h' && b.on === 'h') return A.z === B.z ? [A, B] : best([L.xL, L.xR].map((x) => [{ x, z: A.z }, { x, z: B.z }]));
  if (a.on === 'v' && b.on === 'v') return A.x === B.x ? [A, B] : best(L.aisles.map((z) => [{ x: A.x, z }, { x: B.x, z }]));
  return a.on === 'v' ? [A, { x: A.x, z: B.z }, B] : [A, { x: B.x, z: A.z }, B];
}

// The walkway point a desk is reached from: the aisle behind it, unless its slot names its own (the lead's door).
const anchorOf = (s) => (s.ax != null ? { ax: s.ax, az: s.az, on: s.on } : { ax: s.x, az: s.z - AISLE, on: 'h' });

// True while an agent is not being called: an idle desk, a finished subagent that has reported, the lead waiting.
function restingOf(a, p, slots) {
  if (a.idle) return true;
  if (a.id === 'main') return a.kind === 'waiting';
  return a.kind === 'done' && (p.reported || !slots.has(a.parentId));
}

// Where an agent's state sends its person: a place key, a free-time activity, 'parent', or 'peer'
// (over to the teammate its fresh message is for, talkTo, whatever it does meanwhile).
function wantOf(a, p, list, slots, t) {
  if (a.talkTo && a.talkTo !== a.id && slots.has(a.talkTo) && !a.idle) return 'peer';
  if (restingOf(a, p, slots)) {
    const what = idleActivity(a.id, personaOf(a), t);
    return a.id !== 'main' && what.startsWith('ceo-') ? 'sleep' : what;
  }
  if (a.kind === 'done' && a.id !== 'main') return 'parent';
  const place = PLACE_OF[a.kind] || 'desk';
  if (place === 'child') return list.some((c) => c.parentId === a.id && !c.idle) ? 'child' : 'desk';
  return place;
}

// The spot a goal means for one person right now. n people share the place; this one is number i.
function spotFor(p, a, list, slots, L, i, n) {
  const home = slots.get(a.id);
  const door = anchorOf(home);
  if (HOME.has(p.goal)) return { x: home.x, z: home.z - SEAT, h: 0, ...door };
  if (p.goal === 'front') return { x: home.x, z: home.z - 0.8, h: 0, ...door };
  if (p.goal === 'stretch') return { x: home.x + 0.45, z: home.z - 0.75, h: 0, ...door };
  if (p.goal === 'child' || p.goal === 'parent' || p.goal === 'peer') {
    const kids = list.filter((c) => c.parentId === a.id && !c.idle);
    const other = p.goal === 'parent' ? a.parentId : p.goal === 'peer' ? a.talkTo : (kids.filter((c) => c.active).pop() || kids.pop() || {}).id;
    const o = slots.get(other);
    if (!o) return null;
    if (o.visit) return { ...o.visit, ...anchorOf(o), other };
    const side = p.goal === 'child' ? 0.75 : -0.75;
    return { x: o.x + side, z: o.z - 0.95, h: Math.atan2(-side, 0.9), ax: o.x + side, az: o.z - AISLE, on: 'h', other };
  }
  const s = L.spots[p.goal];
  if (!s) return null;
  if (p.goal === 'coffee') {
    if (n < 2) return s;
    const t = (2 * Math.PI * i) / n; // two or more stand in a circle, facing in
    return { ...s, x: s.x + 0.6 * Math.sin(t), z: s.z + 0.6 * Math.cos(t), h: t + Math.PI };
  }
  if (p.goal === 'lounge') {
    if (i < 3) return { ...s, x: s.x + (i - 1) * 0.62, ax: s.ax + (i - 1) * 0.62 }; // three on the sofa
    const x = s.x + 1.55 + (i - 3) * 0.6; // the rest stand at its end
    return { ...s, x, z: s.z - 0.1, h: -Math.PI / 2, ax: x };
  }
  if (p.goal.startsWith('ceo-')) return s;
  const o = SIDE[i % SIDE.length];
  return s.on === 'h'
    ? { ...s, x: s.x + o, ax: clamp(s.ax + o, L.xL, L.xR) }
    : { ...s, z: s.z + o, az: clamp(s.az + o, L.zB, L.zF) };
}

function poseOf(p, a, n, i, persona) {
  if (p.goal === 'sleep') return 'sleep';
  if (p.goal === 'phone') return 'phone';
  if (p.goal === 'lean') return 'sit-back';
  if (p.goal === 'desk') return DESK_POSE[a.kind] || (a.active ? 'sit-type' : 'sit');
  if (p.goal === 'front') return a.asking ? 'wave' : 'talk';
  if (p.goal === 'coffee') return n > 1 ? 'talk' : 'drink';
  if (p.goal === 'lounge') return i < 3 ? (persona.book ? 'sofa-read' : 'sofa') : 'call';
  if (p.goal === 'ceo-sofa' && persona.book) return 'sofa-read';
  return SPOT_POSE[p.goal] || 'stand';
}

function sayOf(p, a, list, i, n, t, spot, persona) {
  if (p.goal === 'sleep') return 'z z z';
  if (p.goal === 'parent') return '✓ done';
  if (p.goal === 'peer') return (a.msg && a.msg.text) || '…';
  if (p.goal === 'child') return (list.find((c) => c.id === spot.other) || {}).name || '…';
  if ((p.goal === 'coffee' || p.goal === 'lounge') && n > 1) {
    // A group chat: one of them talks at a time, each a line of its own personality, in turns.
    const turn = Math.floor(t / TURN);
    if (turn % n !== i) return '';
    const q = persona.quips;
    return q.length ? q[(Math.floor(turn / n) + seedOf(a.id)) % q.length] : '…';
  }
  if (p.rest && persona.quips.length) { // free time: a quip for a few seconds every so often
    const k = (t + (seedOf(a.id) % 17)) / 13;
    return k % 1 < 0.27 ? persona.quips[Math.floor(k) % persona.quips.length] : '';
  }
  if (p.goal === 'front' && !a.asking) return '…';
  return '';
}

// One step of everybody. people: Map(id → person), kept between calls and changed in place.
// list: the agents ({ id, parentId, kind, active, asking, idle, name, persona? }), slots/L: the floor
// plan, dt: seconds since the last call, t: seconds on any steady clock.
// A person: { x, z, h (facing, 0 = +z), pose, say, to (whom it is saying it to, an id, or ''),
// at ('walking' or the goal it stands at) }.
export function tick(people, list, slots, L, dt, t) {
  const here = new Set();
  for (const a of list) {
    if (!slots.has(a.id)) continue;
    here.add(a.id);
    let p = people.get(a.id);
    if (!p) {
      const home = slots.get(a.id);
      // Seated at its desk; an agent that was already finished when first seen does not report again.
      p = { id: a.id, x: home.x, z: home.z - SEAT, h: 0, pose: 'sit', say: '', at: 'desk', goal: 'desk', want: 'desk', since: -1e9, arrived: -1e9, path: null, from: null, reported: a.kind === 'done' };
      people.set(a.id, p);
    }
    if (a.kind !== 'done') p.reported = false;
    if (p.goal === 'parent' && !p.path && t - p.arrived >= REPORT) p.reported = true;
    p.rest = restingOf(a, p, slots);
    const want = wantOf(a, p, list, slots, t);
    if (want !== p.want) { p.want = want; p.since = t; }
    const home = HOME.has(p.goal);
    const settled = (home && HOME.has(p.want)) || t - p.since >= SETTLE;
    if (!p.path && p.want !== p.goal && settled && (home || t - p.arrived >= DWELL)) { p.goal = p.want; p.moved = true; }
  }
  for (const id of [...people.keys()]) if (!here.has(id)) people.delete(id);

  const crowd = new Map(); // goal → the ids sharing that place, in seating order
  for (const p of people.values()) if (L.spots[p.goal]) crowd.set(p.goal, [...(crowd.get(p.goal) || []), p.id]);

  const heard = new Map(); // an agent being visited with a message → who came to say it
  for (const a of list) {
    const p = people.get(a.id);
    if (!p) continue;
    const persona = personaOf(a);
    const group = crowd.get(p.goal) || [p.id];
    const i = group.indexOf(p.id);
    let spot = spotFor(p, a, list, slots, L, i, group.length);
    if (!spot) { p.goal = 'desk'; p.want = 'desk'; p.moved = true; spot = spotFor(p, a, list, slots, L, 0, 1); } // its subagent left
    const slot = slots.get(a.id);
    const homeSpot = { x: slot.x, z: slot.z - SEAT, ...anchorOf(slot) };
    if (p.moved) {
      p.moved = false;
      const from = p.from || homeSpot;
      const same = HOME.has(p.goal) && (!p.from || HOME.has(p.from.key)); // desk ↔ sleep ↔ phone: nobody gets up
      p.path = same ? null : [...(dist(from, spot) < 1.5 ? [] : route(from, spot, L)), { x: spot.x, z: spot.z }];
    }
    let to = p.path ? p.path[0] : spot;
    if (!p.path && HOME.has(p.goal)) { p.x = spot.x; p.z = spot.z; } // its desk moved with the layout: so does it
    for (let left = SPEED * (persona.speed || 1) * dt; ;) {
      const d = dist(p, to);
      if (d <= 0.02) { // on this corner: turn to the next one, or it has arrived
        if (!p.path || p.path.length < 2) break;
        p.path.shift();
        to = p.path[0];
        continue;
      }
      if (left <= 0) break;
      const go = Math.min(left, d);
      p.h = Math.atan2(to.x - p.x, to.z - p.z);
      p.x += ((to.x - p.x) / d) * go;
      p.z += ((to.z - p.z) / d) * go;
      left -= go;
    }
    if (dist(p, to) > 0.02) { p.pose = 'walk'; p.say = ''; p.to = ''; p.at = 'walking'; continue; }
    if (p.path) { p.path = null; p.arrived = t; }
    p.from = { ...spot, key: p.goal };
    p.at = p.goal;
    p.h = spot.h;
    p.pose = poseOf(p, a, group.length, i, persona);
    p.say = sayOf(p, a, list, i, group.length, t, spot, persona);
    p.to = p.say && spot.other && TALKS.has(p.goal) ? spot.other : '';
    if (p.goal === 'peer') heard.set(spot.other, a.id);
  }
  // Whoever a visitor came to talk to answers it, unless it is asleep or busy saying something else.
  for (const [id, from] of heard) {
    const q = people.get(id);
    if (q && q.at !== 'walking' && !q.say) { q.say = '…'; q.to = from; }
  }
}
const TALKS = new Set(['child', 'parent', 'peer']); // goals where the person speaks to one other agent
