// What the people in the 3D office do. Pure data in, data out — no Three.js and no DOM — so the
// rules can be tested with node (test/office-life.test.js). office.js draws what tick() decides.
//
// A person's place follows the agent's real state: a glance at the office tells what each agent is
// doing. Nobody strolls at random.

export const SPEED = 1.7;  // walking, metres per second
export const SETTLE = 1.5; // a state must hold this long before its person leaves for another place
export const DWELL = 4;    // and a person who arrived somewhere stays at least this long
export const REPORT = 3;   // how long a finished subagent stands at its parent's desk
export const AISLE = 1.5;  // the free strip behind a desk row is this far behind the desks
const SEAT = 0.05;         // the chair, behind the desk's own origin

// State key (config.json "states") → where its person goes. Anything else stays at the desk.
export const PLACE_OF = {
  thinking: 'desk', fixing: 'desk', developing: 'desk', git: 'desk', done: 'desk', error: 'desk',
  reading: 'shelf', searching: 'files', running: 'rack', testing: 'rack', connector: 'rack',
  planning: 'board', delegating: 'child', talking: 'front', 'needs-you': 'front', waiting: 'coffee',
};
const DESK_POSE = { thinking: 'sit-think', error: 'slump', done: 'sit-back' };
const SPOT_POSE = { shelf: 'read', files: 'tap', rack: 'tap', board: 'write', child: 'talk', parent: 'talk' };
const HOME = new Set(['desk', 'sleep']); // both are the person's own chair
const SIDE = [0, 0.8, -0.8, 1.6, -1.6];  // where the 2nd, 3rd… person at the same place stands

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

// The floor plan around the desks: slots = Map(id → { x, z }) from deskSlots(). People walk on the
// row aisles (lines of constant z) and on the two side corridors xL / xR; the amenities stand along
// the walls outside that ring. A spot is where a person stands (x, z, facing h) plus the point on
// the walkways it is reached from (ax, az, and whether that point is on an aisle 'h' or a corridor 'v').
export function layout(slots) {
  const ps = [...slots.values()];
  const x0 = Math.min(0, ...ps.map((p) => p.x));
  const x1 = Math.max(0, ...ps.map((p) => p.x));
  const z0 = Math.min(0, ...ps.map((p) => p.z));
  const z1 = Math.max(0, ...ps.map((p) => p.z));
  const L = { xL: x0 - 2, xR: x1 + 2, zB: z0 - AISLE, zF: z1 + 2.2 };
  L.aisles = [...new Set([...ps.map((p) => p.z - AISLE), L.zB, L.zF])];
  L.room = { x0: L.xL - 1.6, x1: L.xR + 2.4, z0: L.zB - 1.6, z1: L.zF + 1.2 };
  const xc = (L.xL + L.xR) / 2;
  const w = L.xR - L.xL;
  const zc = (L.zB + L.zF) / 2;
  L.spots = {
    board: { x: xc - w / 4, z: L.zB - 0.75, h: Math.PI, ax: xc - w / 4, az: L.zB, on: 'h' },
    shelf: { x: xc + w / 4 + 0.2, z: L.zB - 0.7, h: Math.PI, ax: xc + w / 4 + 0.2, az: L.zB, on: 'h' },
    files: { x: L.xL - 0.5, z: L.zB + 0.3, h: -Math.PI / 2, ax: L.xL, az: L.zB + 0.3, on: 'v' },
    rack: { x: L.xL - 0.5, z: L.zF - 0.9, h: -Math.PI / 2, ax: L.xL, az: L.zF - 0.9, on: 'v' },
    coffee: { x: L.xR + 0.5, z: zc, h: Math.PI / 2, ax: L.xR, az: zc, on: 'v' },
  };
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

// Where an agent's state sends its person: a place key, 'sleep' (own desk, asleep), or 'parent'.
function wantOf(a, p, list, slots) {
  if (a.idle) return 'sleep';
  if (a.kind === 'done' && a.id !== 'main') return p.reported || !slots.has(a.parentId) ? 'sleep' : 'parent';
  const place = PLACE_OF[a.kind] || 'desk';
  if (place === 'child') return list.some((c) => c.parentId === a.id && !c.idle) ? 'child' : 'desk';
  return place;
}

// The spot a goal means for one person right now. n people share the place; this one is number i.
function spotFor(p, a, list, slots, L, i, n) {
  const home = slots.get(a.id);
  const door = { ax: home.x, az: home.z - AISLE, on: 'h' };
  if (HOME.has(p.goal)) return { x: home.x, z: home.z - SEAT, h: 0, ...door };
  if (p.goal === 'front') return { x: home.x, z: home.z - 0.8, h: 0, ...door };
  if (p.goal === 'child' || p.goal === 'parent') {
    const kids = list.filter((c) => c.parentId === a.id && !c.idle);
    const other = p.goal === 'parent' ? a.parentId : (kids.filter((c) => c.active).pop() || kids.pop() || {}).id;
    const o = slots.get(other);
    if (!o) return null;
    const side = p.goal === 'parent' ? -0.75 : 0.75;
    return { x: o.x + side, z: o.z - 0.95, h: Math.atan2(-side, 0.9), ax: o.x + side, az: o.z - AISLE, on: 'h', other };
  }
  const s = L.spots[p.goal];
  if (!s) return null;
  if (p.goal === 'coffee') {
    if (n < 2) return s;
    const t = (2 * Math.PI * i) / n; // two or more stand in a circle, facing in
    return { ...s, x: s.x + 0.6 * Math.sin(t), z: s.z + 0.6 * Math.cos(t), h: t + Math.PI };
  }
  const o = SIDE[i % SIDE.length];
  return s.on === 'h'
    ? { ...s, x: s.x + o, ax: clamp(s.ax + o, L.xL, L.xR) }
    : { ...s, z: s.z + o, az: clamp(s.az + o, L.zB, L.zF) };
}

function poseOf(p, a, n) {
  if (p.goal === 'sleep') return 'sleep';
  if (p.goal === 'desk') return DESK_POSE[a.kind] || (a.active ? 'sit-type' : 'sit');
  if (p.goal === 'front') return a.asking ? 'wave' : 'talk';
  if (p.goal === 'coffee') return n > 1 ? 'talk' : 'drink';
  return SPOT_POSE[p.goal] || 'stand';
}

function sayOf(p, a, list, i, n, t, spot) {
  if (p.goal === 'sleep') return 'z z z';
  if (p.goal === 'parent') return '✓ done';
  if (p.goal === 'child') return (list.find((c) => c.id === spot.other) || {}).name || '…';
  if (p.goal === 'coffee' && n > 1) return Math.floor(t / 2) % n === i ? '…' : ''; // they take turns
  if (p.goal === 'front' && !a.asking) return '…';
  return '';
}

// One step of everybody. people: Map(id → person), kept between calls and changed in place.
// list: the agents ({ id, parentId, kind, active, asking, idle, name }), slots/L: the floor plan,
// dt: seconds since the last call, t: seconds on any steady clock.
// A person: { x, z, h (facing, 0 = +z), pose, say, at ('walking' or the goal it stands at) }.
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
    const want = wantOf(a, p, list, slots);
    if (want !== p.want) { p.want = want; p.since = t; }
    const home = HOME.has(p.goal);
    const settled = (home && HOME.has(p.want)) || t - p.since >= SETTLE;
    if (!p.path && p.want !== p.goal && settled && (home || t - p.arrived >= DWELL)) { p.goal = p.want; p.moved = true; }
  }
  for (const id of [...people.keys()]) if (!here.has(id)) people.delete(id);

  const crowd = new Map(); // goal → the ids sharing that place, in seating order
  for (const p of people.values()) if (L.spots[p.goal]) crowd.set(p.goal, [...(crowd.get(p.goal) || []), p.id]);

  for (const a of list) {
    const p = people.get(a.id);
    if (!p) continue;
    const group = crowd.get(p.goal) || [p.id];
    const i = group.indexOf(p.id);
    let spot = spotFor(p, a, list, slots, L, i, group.length);
    if (!spot) { p.goal = 'desk'; p.want = 'desk'; p.moved = true; spot = spotFor(p, a, list, slots, L, 0, 1); } // its subagent left
    const homeSpot = { x: slots.get(a.id).x, z: slots.get(a.id).z - SEAT, ax: slots.get(a.id).x, az: slots.get(a.id).z - AISLE, on: 'h' };
    if (p.moved) {
      p.moved = false;
      const from = p.from || homeSpot;
      const same = HOME.has(p.goal) && (!p.from || HOME.has(p.from.key)); // desk ↔ sleep: nobody gets up
      p.path = same ? null : [...(dist(from, spot) < 1.5 ? [] : route(from, spot, L)), { x: spot.x, z: spot.z }];
    }
    let to = p.path ? p.path[0] : spot;
    if (!p.path && HOME.has(p.goal)) { p.x = spot.x; p.z = spot.z; } // its desk moved with the layout: so does it
    for (let left = SPEED * dt; ;) {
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
    if (dist(p, to) > 0.02) { p.pose = 'walk'; p.say = ''; p.at = 'walking'; continue; }
    if (p.path) { p.path = null; p.arrived = t; }
    p.from = { ...spot, key: p.goal };
    p.at = p.goal;
    p.h = spot.h;
    p.pose = poseOf(p, a, group.length);
    p.say = sayOf(p, a, list, i, group.length, t, spot);
  }
}
