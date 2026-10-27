// What the people in the 3D office do. Pure data in, data out — no Three.js and no DOM — so the
// rules can be tested with node (test/office-life.test.js). office.js draws what tick() decides.
//
// A working person's place follows the agent's real state: a glance at the office tells what each
// agent is doing. A person whose agent is not called (an idle desk, a subagent that has finished and
// reported, the lead waiting on you) has free time instead, and spends it the way its personality
// likes: a nap, the phone, the coffee corner, the lounge sofa, the window, the plant, a game of
// chess. Free time only uses places no working state uses, so the office still reads at a glance.
//
// Two things happen to the whole office at once: while the session is in plan mode everybody meets
// in the glass meeting room left of the floor (env.meeting), and now and then two people with free
// time have a bit of drama — an argument, a scuffle, a prank, a dance (env.drama). Both, and the
// chess game (env.game), live in `env`, which tick() owns and changes in place like `people`.
import { start as chessStart, moves as chessMoves, apply as chessApply, castleAfter, choose as chessChoose, status as chessStatus, inCheck, think, TIERS, TIER_ORDER, THINK_SLICE, pauseFor } from './chess.js';

export const SPEED = 1.7;      // walking, metres per second
export const SETTLE = 1.5;     // a state must hold this long before its person leaves for another place
export const DWELL = 4;        // and a person who arrived somewhere stays at least this long
export const REPORT = 3;       // how long a finished subagent stands at its parent's desk
export const AISLE = 1.5;      // the free strip behind a desk row is this far behind the desks
export const IDLE_BLOCK = 30;  // a person with free time picks something new to do about this often
export const CEO_W = 5.2;      // the lead's own room, right of the open floor
export const MEET_W = 5.6;     // the meeting room, left of the open floor
export const TURN = 3.5;       // in a group chat at the coffee, the sofa or the meeting table, each line lasts this long
export const MEET_BEAT = 8;    // in a meeting, each person changes what it does about this often
export const MEET_SEATS = 10;  // chairs around the meeting table; the rest stand along the glass
export const DRAMA_EVERY = 75; // a chance of drama between two people with free time this often
export const CHESS_MOVE = 4;   // seconds between moves when two agents play
export const CHESS_REPLY = 1.5; // and how long an agent thinks before answering your move
export const CHESS_OVER = 10;  // a finished game stays on the board this long
export const CHESS_PLY = 200;  // a game longer than this is a draw
export const CHESS_NODES = 1500; // how much of its search an agent playing you does per tick (a few ms)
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
  'meet-board': 'point', chess: 'sit-chess',
};
const HOME = new Set(['desk', 'sleep', 'phone', 'lean']); // all of these are the person's own chair
const ROOM = new Set(['ceo-glass', 'ceo-call', 'ceo-sofa', 'meet', 'meet-board', 'chess', 'drama']); // spots with their own walkway: no sideways offset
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
const mix = (seed, k) => rand((seed ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0); // the k-th steady 0…1 of a seed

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
  { name: 'Gamer', blurb: 'one more level, or a game of chess', speed: 1.0, tempo: 1.4, idle: { phone: 4, chess: 4, lounge: 2, sleep: 1 }, quips: ['one more level', 'gg', 'lag!'] },
  { name: 'Daydreamer', blurb: 'stares out of the window', speed: 0.85, tempo: 0.85, stay: 1.4, idle: { window: 5, lounge: 2, sleep: 1, chess: 1 }, quips: ['nice clouds', 'what if…', 'hmm…'] },
  { name: 'Workaholic', blurb: 'checks messages even on a break', speed: 1.2, tempo: 1.35, stay: 0.7, idle: { phone: 4, stretch: 1, coffee: 2, chess: 1 }, quips: ['any tickets for me?', 'checking mail', 'I can take that'] },
  { name: 'Chill', blurb: 'lives on the lounge sofa', speed: 0.9, tempo: 0.9, idle: { lounge: 5, coffee: 2, sleep: 2, chess: 2 }, quips: ['all good', 'no rush', 'vibes'] },
  { name: 'Bookworm', blurb: 'reads on the sofa', speed: 0.95, tempo: 1.0, book: true, idle: { lounge: 5, window: 2, sleep: 1, chess: 2 }, quips: ['great chapter', 'shh, reading', 'one more page'] },
  { name: 'Neat freak', blurb: 'tidies and waters everything', speed: 1.1, tempo: 1.2, idle: { plant: 2, stretch: 2, window: 2, coffee: 1 }, quips: ['who left this mug?', 'tidy desk, tidy mind', 'labels!'] },
  { name: 'Night owl', blurb: 'sleepy by day, coffee to survive', speed: 0.95, tempo: 1.0, idle: { sleep: 4, coffee: 3, phone: 1 }, quips: ['too early for this', 'coffee first', 'I work best at 3am'] },
];
export const CEO = { name: 'CEO', blurb: 'watches the team from the corner office', speed: 1, tempo: 1, idle: { 'ceo-glass': 3, 'ceo-call': 3, lean: 2, 'ceo-sofa': 2, coffee: 1 }, quips: ['great work, team', 'let me call the client', 'ship it', 'big picture…'] };
const QUIET = { name: '', speed: 1, tempo: 1, idle: { sleep: 1 }, quips: [] }; // an agent office.js gave no personality
const personaOf = (a) => a.persona || (a.id === 'main' ? CEO : QUIET);

// ───── Chess ranks ─────
// Every agent type starts at a steady tier (Rookie … Master, chess.js TIERS), one up for a persona
// that loves chess, and moves with its results against you: three wins in a row bump it up a tier,
// three losses in a row drop it. record[type] = { w, l, streak } is kept by the app (localStorage).
export const RANKS = TIER_ORDER.map((key) => ({ key, name: TIERS[key].name, rating: TIERS[key].rating }));
export function rankFor(type, order, record, persona) {
  if (!type || type === 'main') return null;
  const r = (record && record[type]) || { w: 0, l: 0, streak: 0 };
  let i = pick(type, order, RANKS.length);
  if (persona && (persona.idle.chess || 0) >= 4) i += 1;
  i += r.streak >= 3 ? Math.floor(r.streak / 3) : r.streak <= -3 ? Math.ceil(r.streak / 3) : 0;
  i = clamp(i, 0, RANKS.length - 1);
  const base = RANKS[i].rating;
  return { tier: RANKS[i].key, name: RANKS[i].name, rating: clamp(base + 25 * (r.w - r.l), base - 140, base + 140), wins: r.w, losses: r.l, streak: r.streak };
}
// ─────────────────────────────────────────────────────────

export function personaFor(type, order, lead) {
  return lead ? CEO : PERSONAS[pick(type, order, PERSONAS.length)];
}

// What a person with free time does at time t. Each person switches at its own moments (its id
// shifts the clock), so the office never changes all at once.
export function idleActivity(id, persona, t) {
  const seed = seedOf(id);
  const block = Math.floor(t / (IDLE_BLOCK * (persona.stay || 1)) + (seed % 997) / 997);
  const w = Object.entries(persona.idle);
  let r = mix(seed, block) * w.reduce((n, [, k]) => n + k, 0);
  for (const [what, k] of w) if ((r -= k) < 0) return what;
  return w[w.length - 1][0];
}

// ───── The meeting ─────
// What a person does at the meeting table during the current beat: mostly listens, sometimes takes
// notes, nods, thinks, sneaks a look at the phone, whispers to a neighbour, or gets up to present.
const BEATS = { sit: 4, 'sit-note': 3, 'sit-nod': 2, 'sit-think': 2, 'phone-sneak': 1, whisper: 1, present: 1 };
export function meetBeat(id, t) {
  const seed = seedOf(id) ^ 0x6d656574;
  const block = Math.floor(t / MEET_BEAT + (seed % 997) / 997);
  const w = Object.entries(BEATS);
  let r = mix(seed, block) * w.reduce((n, [, k]) => n + k, 0);
  for (const [what, k] of w) if ((r -= k) < 0) return what;
  return 'sit';
}
const MEET_LINES = ['step 3 is mine', 'who owns the gateway?', 'needs a test', 'ship it', 'one more thing…', 'out of scope', 'agreed', 'can we split that?'];
const WHISPERS = ['psst…', 'is this on?', 'lunch after?', 'he said that last time'];
// ─────────────────────────────────────────────────────────

// The floor plan around the desks: slots = Map(id → { x, z }) from deskSlots(). People walk on the
// row aisles (lines of constant z) and on the two side corridors xL / xR; the amenities stand along
// the walls outside that ring. A spot is where a person stands (x, z, facing h) plus the point on
// the walkways it is reached from (ax, az, and whether that point is on an aisle 'h' or a corridor 'v'),
// and, for a spot inside a room, `via`: the points walked after the room's door to reach it.
// ceo: the lead gets its own glass-walled room right of the floor, its door on the front aisle (zF).
// The meeting room is always there, left of the floor behind a glass wall at L.wallL, its door on zF too.
export function layout(slots, ceo = false) {
  const ps = [...slots.values()];
  const x0 = Math.min(0, ...ps.map((p) => p.x));
  const x1 = Math.max(0, ...ps.map((p) => p.x));
  const z0 = Math.min(0, ...ps.map((p) => p.z));
  const z1 = Math.max(0, ...ps.map((p) => p.z));
  const L = { xL: x0 - 2, xR: x1 + 2, zB: z0 - AISLE, zF: z1 + 2.2 };
  L.aisles = [...new Set([...ps.map((p) => p.z - AISLE), L.zB, L.zF])];
  const px = L.xR + 2.4; // the glass wall between the floor and the lead's room
  L.wallL = L.xL - 1.6;  // the glass wall between the floor and the meeting room
  L.room = { x0: L.wallL - MEET_W, x1: ceo ? px + CEO_W : px, z0: L.zB - 1.6, z1: L.zF + 3.2 };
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

  // The chess table: right of the lounge sofa, two stools facing each other across it (seat 0 on the
  // front side, which is yours when you play), reached round its right end.
  const cx = sofa + 3.8;
  const cz = L.zF + 1.0;
  const chessDoor = { ax: cx + 0.75, az: L.zF, on: 'h' };
  L.chess = {
    x: cx, z: cz,
    seats: [
      { x: cx, z: cz + 0.6, h: Math.PI, ...chessDoor, via: [{ x: cx + 0.75, z: cz + 0.6 }] },
      { x: cx, z: cz - 0.6, h: 0, ...chessDoor, via: [{ x: cx + 0.75, z: cz - 0.6 }] },
    ],
    watch: { x: cx + 0.85, z: cz, h: -Math.PI / 2, ...chessDoor },
  };
  L.spots.chess = L.chess.seats[0];

  // The meeting room: a long table along z in the middle, the head seat at the back, a whiteboard on
  // the back wall. Everything is reached from the door through the strip in front of the table (fz).
  const mx = L.wallL - MEET_W / 2;
  const mz = (L.room.z0 + L.room.z1) / 2 - 0.6;
  const fz = mz + 1.6 + 0.9;
  const door = { ax: L.wallL - 0.55, az: L.zF, on: 'h' };
  const at = (x, z, h, via) => ({ x, z, h, ...door, via: [{ x: door.ax, z: fz }, ...via] });
  const seats = [at(mx, mz - 2.15, 0, [{ x: mx - 0.95, z: fz }, { x: mx - 0.95, z: mz - 2.15 }])]; // the head of the table
  for (let i = 0; i < 4; i++) {
    const z = mz - 1.2 + i * 0.8;
    seats.push(at(mx + 0.95, z, -Math.PI / 2, [{ x: mx + 0.95, z: fz }]));
  }
  for (let i = 0; i < 4; i++) {
    const z = mz - 1.2 + i * 0.8;
    seats.push(at(mx - 0.95, z, Math.PI / 2, [{ x: mx - 0.95, z: fz }]));
  }
  seats.push(at(mx, mz + 2.15, Math.PI, [{ x: mx, z: fz }])); // the foot of the table
  L.meet = {
    x0: L.room.x0, x1: L.wallL, door: L.zF, table: { x: mx, z: mz, w: 1.2, d: 3.2 }, fz, seats,
    // Whoever has no chair stands along the glass, facing the table.
    stand: (i) => at(L.wallL - 0.55, fz + 0.7 + (i % 5) * 0.6, -Math.PI / 2, []),
  };
  L.spots['meet-board'] = at(mx, L.room.z0 + 0.75, Math.PI, [{ x: mx + 0.95, z: fz }, { x: mx + 0.95, z: L.room.z0 + 0.75 }]);
  L.spots.meet = seats[0];

  L.ceo = null;
  if (ceo) {
    const chair = px + 2.6;
    const cdoor = { ax: px + 0.55, az: L.zF, on: 'h' };
    L.ceo = {
      x0: px, x1: px + CEO_W, door: L.zF,
      // The lead's slot: its desk faces the camera, its door is on the front aisle, a visitor stands beside it.
      slot: { x: chair, z: L.zF + SEAT, ...cdoor, visit: { x: chair - 0.95, z: L.zF + 0.05, h: Math.PI / 2 } },
    };
    L.spots['ceo-glass'] = { x: px + 0.6, z: L.zF - 1.7, h: -Math.PI / 2, ...cdoor };
    L.spots['ceo-call'] = { x: px + 4.0, z: L.zF - 1.4, h: Math.PI * 0.8, ...cdoor };
    L.spots['ceo-sofa'] = { x: px + 3.4, z: L.room.z0 + 0.65, h: 0, ...cdoor };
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

const inDrama = (env, id) => !!env.drama && (env.drama.a === id || env.drama.b === id);
const playing = (env, id) => !!env.game && (env.game.white === id || env.game.black === id);

// Where an agent's state sends its person: a place key, a free-time activity, 'parent', 'peer'
// (over to the teammate its fresh message is for, talkTo, whatever it does meanwhile), 'meet' /
// 'meet-board' while the session plans, 'drama' while it is in one, 'chess' while it plays.
function wantOf(a, p, list, slots, t, env, people) {
  if (a.talkTo && a.talkTo !== a.id && slots.has(a.talkTo) && !a.idle) return 'peer';
  if (env.meeting && !a.idle) return env.presenter === a.id ? 'meet-board' : 'meet';
  if (inDrama(env, a.id)) {
    const d = env.drama;
    const ph = d.phases[d.phase];
    if (ph.home) return 'desk';
    if (d.kind === 'prank' && a.id === d.b) return p.want === 'drama' ? 'desk' : p.want; // the victim stays put
    return 'drama';
  }
  if (restingOf(a, p, slots)) {
    if (playing(env, a.id)) return 'chess';
    if (env.wantPlayer === a.id) return 'chess';
    const what = idleActivity(a.id, personaOf(a), t);
    if (what === 'chess' || what.startsWith('ceo-') && a.id !== 'main') {
      // Chess needs a free stool: two can play, a third watches from the side.
      const there = [...people.values()].filter((q) => q.id !== a.id && (q.goal === 'chess')).length;
      if (what === 'chess' && there < 3 && a.id !== 'main') return 'chess';
      if (what !== 'chess') return 'sleep';
      return 'lounge';
    }
    // Someone sitting alone at the chess table draws an opponent now and then.
    const lone = [...people.values()].filter((q) => q.id !== a.id && q.goal === 'chess');
    if (lone.length === 1 && a.id !== 'main' && !['sleep', 'phone', 'lean'].includes(what) && mix(seedOf(a.id) ^ 0xc4e55, Math.floor(t / IDLE_BLOCK)) < 0.5) return 'chess';
    return what;
  }
  if (a.kind === 'done' && a.id !== 'main') return 'parent';
  const place = PLACE_OF[a.kind] || 'desk';
  if (place === 'child') return list.some((c) => c.parentId === a.id && !c.idle) ? 'child' : 'desk';
  return place;
}

// A sticky chair at a table with n seats: the lowest free one (the lead takes the head of the meeting
// table), kept until the person leaves. Returns the index, n or more meaning "no chair, stand".
function seatAt(key, p, people, n, head) {
  if (p.seatKey === key && p.seat != null) return p.seat;
  const taken = new Set([...people.values()].filter((q) => q !== p && q.seatKey === key && q.seat != null).map((q) => q.seat));
  let i = head ? 0 : 1;
  if (!head && !taken.has(0) && key === 'chess') i = 0;
  while (taken.has(i)) i++;
  if (head && taken.has(0)) { i = 1; while (taken.has(i)) i++; }
  p.seatKey = key;
  p.seat = i;
  return i;
}

// The spot a goal means for one person right now. n people share the place; this one is number i.
function spotFor(p, a, list, slots, L, i, n, env, people) {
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
  if (p.goal === 'meet') {
    const k = seatAt('meet', p, people, L.meet.seats.length, a.id === 'main');
    return k < L.meet.seats.length ? L.meet.seats[k] : L.meet.stand(k - L.meet.seats.length);
  }
  if (p.goal === 'chess') {
    // Your opponent takes the far stool; the near one stays free for you.
    if (env.game && env.game.human && env.game.black === a.id) { p.seatKey = 'chess'; p.seat = 1; return L.chess.seats[1]; }
    if (env.game && env.game.human && env.wantPlayer === a.id) { p.seatKey = 'chess'; p.seat = 1; return L.chess.seats[1]; }
    const k = seatAt('chess', p, people, 2, false);
    if (env.game && env.game.human && k === 0) { p.seat = 2; return L.chess.watch; }
    return k < 2 ? L.chess.seats[k] : L.chess.watch;
  }
  if (p.goal === 'drama') return env.drama && inDrama(env, a.id) ? dramaSpot(env.drama, a.id, slots, L) : null; // its drama ended: home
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
  if (ROOM.has(p.goal)) return s;
  const o = SIDE[i % SIDE.length];
  return s.on === 'h'
    ? { ...s, x: s.x + o, ax: clamp(s.ax + o, L.xL, L.xR) }
    : { ...s, z: s.z + o, az: clamp(s.az + o, L.zB, L.zF) };
}

function poseOf(p, a, n, i, persona, env, t) {
  if (p.goal === 'sleep') return 'sleep';
  if (p.goal === 'phone') return 'phone';
  if (p.goal === 'lean') return 'sit-back';
  if (p.goal === 'desk') return DESK_POSE[a.kind] || (a.active ? 'sit-type' : 'sit');
  if (p.goal === 'front') return a.asking ? 'wave' : 'talk';
  if (p.goal === 'coffee') return n > 1 ? 'talk' : 'drink';
  if (p.goal === 'lounge') return i < 3 ? (persona.book ? 'sofa-read' : 'sofa') : 'call';
  if (p.goal === 'ceo-sofa' && persona.book) return 'sofa-read';
  if (p.goal === 'meet') {
    if (a.asking) return 'wave';
    if (p.seat >= MEET_SEATS) return 'stand';
    const beat = meetBeat(a.id, t);
    return beat === 'present' ? 'sit' : beat;
  }
  if (p.goal === 'chess') {
    if (p.seat >= 2) return 'stand';
    const g = env.game;
    if (g && g.last && g.last.by === a.id && t - g.last.t < 1) return 'reach';
    return 'sit-chess';
  }
  if (p.goal === 'drama') {
    const d = env.drama;
    const ph = d.phases[d.phase];
    if (!d.both) return 'stand';
    return ph.pose || 'stand';
  }
  return SPOT_POSE[p.goal] || 'stand';
}

// A group chat: one of them talks at a time, each a line of its own personality, in turns.
// ids: the group in speaking order; i: this person's place in it; lines: what this one can say.
function turnLine(n, i, t, lines, id) {
  const turn = Math.floor(t / TURN);
  if (turn % n !== i) return '';
  return lines.length ? lines[(Math.floor(turn / n) + seedOf(id)) % lines.length] : '…';
}

function sayOf(p, a, list, i, n, t, spot, persona, env, people) {
  if (p.goal === 'sleep') return 'z z z';
  if (p.goal === 'parent') return '✓ done';
  if (p.goal === 'peer') return (a.msg && a.msg.text) || '…';
  if (p.goal === 'child') return (list.find((c) => c.id === spot.other) || {}).name || '…';
  if ((p.goal === 'coffee' || p.goal === 'lounge') && n > 1) return turnLine(n, i, t, persona.quips, a.id);
  if (p.goal === 'meet' || p.goal === 'meet-board') {
    if (a.asking) return '';
    const beat = p.goal === 'meet' ? meetBeat(a.id, t) : 'present';
    if (beat === 'whisper') return WHISPERS[(seedOf(a.id) + Math.floor(t / MEET_BEAT)) % WHISPERS.length];
    if (beat === 'phone-sneak') return '';
    // Around the table, in seat order; the lead opens the meeting.
    const group = [...people.values()].filter((q) => q.goal === 'meet' || q.goal === 'meet-board').sort((x, y) => (x.seat || 0) - (y.seat || 0));
    const k = group.findIndex((q) => q.id === p.id);
    if (k < 0) return '';
    if (a.id === 'main' && env.opened == null) env.opened = t; // the lead opens the meeting once it sits down
    if (a.id === 'main' && t - env.opened < TURN) return 'ok team, the plan…';
    if (p.goal === 'meet-board') return turnLine(1, 0, t, ['so, step by step…', 'here is the flow', 'questions?'], a.id);
    return turnLine(group.length, k, t, [...persona.quips, ...MEET_LINES], a.id);
  }
  if (p.goal === 'chess') return chessLine(env.game, a.id, t, p);
  if (p.goal === 'drama') return env.drama ? dramaLine(env.drama, a.id, t) : '';
  if (p.rest && persona.quips.length) { // free time: a quip for a few seconds every so often
    const k = (t + (seedOf(a.id) % 17)) / 13;
    return k % 1 < 0.27 ? persona.quips[Math.floor(k) % persona.quips.length] : '';
  }
  if (p.goal === 'front' && !a.asking) return '…';
  return '';
}

// ───── Drama ─────
// Now and then two people with free time, each at its own chair, have a moment: an argument that may
// turn into a cartoon scuffle, a prank, or a dance. Everything is a list of phases; the ones marked
// `home` send both back to their desks (storming off, then calming down before making up).
const GROUPS = new Set(['coffee', 'lounge', 'chess', 'meet', 'meet-board', 'drama']); // a chat or a game: not interrupted by drama
const DRAMAS = {
  argue: [
    { name: 'argue', dur: 6, pose: 'argue', say: [['that was MY desk', 'was not!'], ['!!', 'so what?!'], ['take it back', 'never']] },
    { name: 'scuffle', dur: 5, pose: 'fight', fx: 'dust', say: [['#@!', '!!'], ['ow', 'hey!']] },
    { name: 'storm', dur: 6, home: true, fast: true },
    { name: 'wait', dur: 14, home: true },
    { name: 'makeup', dur: 4, pose: 'highfive', say: [['ok, sorry', 'coffee?'], ['my bad', 'all good']] },
  ],
  prank: [
    { name: 'sneak', dur: 4, pose: 'tap', say: [['hehe', '']] },
    { name: 'caught', dur: 4, pose: 'tap', fxB: 'stars', say: [['hehe', '?!'], ['gotcha', 'who did this?!']] },
  ],
  dance: [
    { name: 'dance', dur: 12, pose: 'dance', say: [['🎵', '♪'], ['♪ ♪', '🎵']] },
  ],
};

function dramaStart(list, people, slots, L, t, env) {
  const block = Math.floor(t / DRAMA_EVERY);
  if (env.drama || block < 1 || env.dramaBlock === block || env.meeting) return;
  const seed = 0xd7a7a ^ block;
  if (mix(seed, 0) > 0.75) { env.dramaBlock = block; return; } // not this time
  // Two with free time who are not walking, in a chat or in a game; keep trying through the block.
  const at = new Map();
  for (const p of people.values()) at.set(p.at, (at.get(p.at) || 0) + 1);
  const free = list.filter((a) => {
    const p = people.get(a.id);
    return p && p.rest && !p.path && p.at !== 'walking' && !(GROUPS.has(p.at) && (at.get(p.at) > 1 || p.at === 'chess')) && a.id !== 'main' && !playing(env, a.id);
  });
  if (free.length < 2) return;
  env.dramaBlock = block;
  const a = free[Math.floor(mix(seed, 1) * free.length)];
  const rest = free.filter((x) => x !== a);
  const b = rest[Math.floor(mix(seed, 2) * rest.length)];
  const r = mix(seed, 3);
  let kind = r < 0.45 ? 'argue' : r < 0.75 ? 'prank' : 'dance';
  let phases = DRAMAS[kind];
  if (kind === 'argue' && mix(seed, 4) < 0.5) phases = phases.filter((ph) => ph.name !== 'scuffle');
  // Where they meet: the aisle nearest the two, between their desks.
  const ha = slots.get(a.id);
  const hb = slots.get(b.id);
  const z = L.aisles.reduce((best, z) => (Math.abs(z - (ha.z + hb.z) / 2 - AISLE / 2) < Math.abs(best - (ha.z + hb.z) / 2 - AISLE / 2) ? z : best), L.aisles[0]);
  const x = clamp((ha.x + hb.x) / 2, L.xL + 0.6, L.xR - 0.6);
  env.drama = { a: a.id, b: b.id, kind, phases, phase: 0, t0: t, since: t, both: false, at: { x, z } };
}

function dramaSpot(d, id, slots, L) {
  const me = id === d.a;
  if (d.kind === 'prank') {
    const o = slots.get(d.b);
    return { x: o.x - 0.75, z: o.z - 0.95, h: Math.atan2(0.75, 0.9), ax: o.x - 0.75, az: o.z - AISLE, on: 'h' };
  }
  if (d.kind === 'dance') {
    const s = L.spots.lounge;
    const x = s.x + 1.9 + (me ? 0 : 0.7);
    return { x, z: s.z - 0.1, h: me ? -Math.PI / 2 : Math.PI / 2, ax: x, az: s.az, on: 'h' };
  }
  const x = d.at.x + (me ? -0.45 : 0.45);
  return { x, z: d.at.z, h: me ? Math.PI / 2 : -Math.PI / 2, ax: x, az: d.at.z, on: 'h' };
}

function dramaLine(d, id, t) {
  const ph = d.phases[d.phase];
  if (!ph.say || !d.both) return '';
  const k = Math.floor((t - d.since) / 2.5) % ph.say.length;
  return ph.say[k][id === d.a ? 0 : 1];
}

// Moves the drama along: a phase's clock starts once both are in place (or at once when it sends them
// home); the drama ends after its last phase, or as soon as either person is called back to work.
function dramaTick(list, people, slots, t, env) {
  const d = env.drama;
  if (!d) return;
  const pa = people.get(d.a);
  const pb = people.get(d.b);
  const aa = list.find((x) => x.id === d.a);
  const ab = list.find((x) => x.id === d.b);
  const end = () => { if (pa) pa.fx = ''; if (pb) pb.fx = ''; env.drama = null; };
  if (!pa || !pb || !aa || !ab || !pa.rest || !pb.rest || env.meeting) return end();
  const ph = d.phases[d.phase];
  const here = (p) => p.at === 'drama';
  const inPlace = ph.home ? pa.at !== 'walking' && pb.at !== 'walking' : d.kind === 'prank' ? here(pa) : here(pa) && here(pb);
  if (!d.both && inPlace) { d.both = true; d.since = t; }
  if (ph.fast) { pa.boost = t + 6; pb.boost = t + 6; }
  pa.fx = d.both && ph.fx ? ph.fx : '';
  pb.fx = d.both && (ph.fx || ph.fxB) ? (ph.fx || ph.fxB) : '';
  if (ph.home && !d.both) { d.both = true; d.since = t; }
  if (d.both && t - d.since >= ph.dur) {
    d.phase++;
    d.both = false;
    d.since = t;
    if (d.phase >= d.phases.length) end();
  }
}
// ─────────────────────────────────────────────────────────

// ───── Chess ─────
// Two people with free time at the chess table play a real game, one move every CHESS_MOVE seconds,
// from the pure rules in chess.js (a greedy, slightly random player). You can take the near stool
// yourself (office.js: play()): then white is yours, and the agent answers after CHESS_REPLY.
function newGame(white, black, t, human, tier) {
  return { white, black, human: !!human, tier: tier || null, board: chessStart(), castle: 'KQkq', side: 'w', ply: 0, nextAt: t + CHESS_MOVE, last: null, status: 'play', overAt: null, since: t, thinker: null, reported: false };
}
// The tier an agent plays you at: office.js keeps env.tiers (id → tier key) from the ranks.
const tierOf = (env, id) => (env.tiers && env.tiers[id] && TIERS[env.tiers[id]] ? env.tiers[id] : 'club');

// Starts a game against you: the agent you chose (opponent), or else whoever with free time likes
// chess most, is called to the far stool (env.wantPlayer until it sits). Returns false when that
// agent is busy, or nobody is free.
export function playChess(people, list, env, t, opponent) {
  const seated = [...people.values()].find((p) => p.goal === 'chess' && p.seat === 1 && p.at === 'chess');
  const free = list.filter((a) => { const p = people.get(a.id); return p && p.rest && a.id !== 'main'; });
  let pickOne = null;
  if (opponent) pickOne = free.some((a) => a.id === opponent) ? people.get(opponent) : null;
  else pickOne = (seated && free.some((a) => a.id === seated.id) && seated) || (free.length ? people.get(free.sort((a, b) => ((personaOf(b).idle.chess || 0) - (personaOf(a).idle.chess || 0)))[0].id) : null);
  if (!pickOne) return false;
  for (const p of people.values()) if (p.seatKey === 'chess') { p.seatKey = null; p.seat = null; }
  env.game = newGame('you', pickOne.id, t, true, tierOf(env, pickOne.id));
  env.game.nextAt = Infinity;
  env.wantPlayer = pickOne.id;
  pickOne.seatKey = 'chess';
  pickOne.seat = 1;
  return true;
}

// Your move, as square indexes (see chess.js). Returns true when it was legal and played. The agent
// answers after its tier's pause (at least CHESS_REPLY), thinking meanwhile (thinkTick).
// `promo` ('Q', 'R', 'B' or 'N') is what a pawn reaching the last rank becomes; left out, a queen.
export function humanMove(env, from, to, t, promo) {
  const g = env.game;
  if (!g || !g.human || g.side !== 'w' || g.status !== 'play') return false;
  const want = promo ? String(promo).toUpperCase() : null;
  const mv = chessMoves(g.board, 'w', g.castle).find((m) => m.from === from && m.to === to && (!want || !m.promo || m.promo === want));
  if (!mv) return false;
  playMove(g, mv, 'you', t);
  g.nextAt = t + Math.max(CHESS_REPLY, pauseFor(TIERS[g.tier] || TIERS.club, mix(0x9a05e, g.ply)));
  return true;
}

export function resignChess(env) {
  if (env.game && env.game.human && env.game.status === 'play' && env.game.ply > 0) env.result = { agent: env.game.black, outcome: 'loss', resigned: true };
  env.game = null;
  env.wantPlayer = null;
}

function playMove(g, mv, by, t, blunder) {
  const taken = g.board[mv.to] !== '.';
  g.castle = castleAfter(g.castle, g.board, mv);
  g.board = chessApply(g.board, mv);
  g.ply++;
  g.side = g.side === 'w' ? 'b' : 'w';
  g.status = g.ply >= CHESS_PLY ? 'draw' : chessStatus(g.board, g.side, g.castle);
  g.last = { from: mv.from, to: mv.to, by, t, taken, check: inCheck(g.board, g.side), blunder: !!blunder };
  g.thinker = null;
  if (g.status !== 'play') g.overAt = t;
}

// The agent playing you searches a slice per tick (CHESS_NODES, or env.thinkBudget), so a deep
// search never stalls a frame; the move also waits for its tier's pause, so a Rookie still "thinks".
function thinkTick(g, t, env) {
  if (g.status !== 'play' || g.side !== 'b') return;
  const tier = TIERS[g.tier] || TIERS.club;
  if (g.thinker && (g.thinker.ply !== g.ply || g.thinker.black !== g.black)) g.thinker = null;
  if (!g.thinker) g.thinker = { gen: think(g.board, 'b', g.castle, tier, mix(0xc4e55 ^ seedOf(g.black), g.ply)), ply: g.ply, black: g.black, result: null, done: false, steps: 0 };
  const th = g.thinker;
  const budget = env.thinkBudget == null ? CHESS_NODES : env.thinkBudget;
  for (let n = 0; !th.done && n <= budget / THINK_SLICE; n++) {
    const r = th.gen.next();
    th.steps++;
    if (r.done) { th.done = true; th.result = r.value; }
  }
  if (!th.done || t < g.nextAt) return;
  if (!th.result) { g.status = 'stale'; g.overAt = t; return; }
  playMove(g, th.result.move, g.black, t, th.result.blunder);
}

// Once per game against you: how it ended, from your side, for the app to keep the record.
function reportResult(g, env) {
  if (!g.human || g.status === 'play' || g.reported) return;
  g.reported = true;
  env.result = { agent: g.black, outcome: g.status === 'mate' ? (g.side === 'b' ? 'win' : 'loss') : 'draw' };
}

function chessTick(people, list, t, env) {
  const seats = [...people.values()].filter((p) => p.goal === 'chess' && p.at === 'chess' && p.seat < 2);
  const at = (k) => seats.find((p) => p.seat === k);
  const g = env.game;
  if (g && g.human) {
    const black = at(1);
    if (env.wantPlayer && black && black.id === env.wantPlayer) env.wantPlayer = null;
    const ab = list.find((a) => a.id === g.black);
    const pb = people.get(g.black);
    if (!ab || !pb || !pb.rest) {
      // Called back to work: the seat is handed to the next person with free time, or the game ends.
      if (pb) { pb.seatKey = null; pb.seat = null; }
      const next = list.find((a) => { const p = people.get(a.id); return p && p.rest && a.id !== 'main' && a.id !== g.black; });
      if (!next) { env.game = null; env.wantPlayer = null; return; }
      g.black = next.id;
      g.tier = tierOf(env, next.id);
      g.thinker = null;
      env.wantPlayer = next.id;
      const pn = people.get(next.id);
      pn.seatKey = 'chess';
      pn.seat = 1;
      return;
    }
    if (black) thinkTick(g, t, env);
    reportResult(g, env);
    return;
  }
  if (!g) {
    const w = at(0);
    const b = at(1);
    if (w && b) env.game = newGame(w.id, b.id, t);
    return;
  }
  const pw = people.get(g.white);
  const pb = people.get(g.black);
  if (!pw || !pb || pw.at !== 'chess' || pb.at !== 'chess' || pw.seat > 1 || pb.seat > 1) { env.game = null; return; }
  if (g.status !== 'play') {
    if (t - g.overAt >= CHESS_OVER) env.game = newGame(g.black, g.white, t); // a rematch, colours swapped
    return;
  }
  if (t < g.nextAt) return;
  const mover = g.side === 'w' ? g.white : g.black;
  const mv = chessChoose(g.board, g.side, mix(seedOf(mover), g.ply), g.castle);
  if (!mv) { g.status = 'stale'; g.overAt = t; return; }
  playMove(g, mv, mover, t);
  g.nextAt = t + CHESS_MOVE;
}

function chessLine(g, id, t, p) {
  if (!g) return p.seat >= 2 ? '' : turnLine(2, p.seat || 0, t, ['white or black?', 'rematch?', 'your move'], id);
  if (p.seat >= 2) return Math.floor(t / 7) % 3 === 0 ? 'ooh' : '';
  const me = g.white === id ? 'w' : g.black === id ? 'b' : null;
  if (!me) return '';
  if (g.status === 'mate') return g.side === me ? (g.human ? 'gg, well played' : 'gg') : 'checkmate!';
  if (g.status === 'stale' || g.status === 'draw') return me === 'w' ? 'draw' : 'rematch?';
  const l = g.last;
  if (l && t - l.t < 2.2) {
    if (l.by === id) return l.blunder ? 'oops' : l.check ? 'check!' : g.human && me === 'b' ? 'your move' : '';
    return l.taken ? 'ouch' : '';
  }
  if (g.human && me === 'b' && g.side === 'b') return g.tier === 'master' && Math.floor(t * 2) % 4 === 0 ? '…' : 'hmm…';
  if (g.human && me === 'b' && g.side === 'w' && t - g.since > 3) return 'your move';
  return '';
}
// ─────────────────────────────────────────────────────────

// Who presents at the meeting whiteboard: the lowest seat whose beat says so.
function presenterOf(people, t) {
  let best = null;
  for (const p of people.values()) {
    if (p.goal !== 'meet' && p.goal !== 'meet-board') continue;
    if (meetBeat(p.id, t) !== 'present' || p.seat == null || p.seat >= MEET_SEATS) continue;
    if (!best || p.seat < best.seat) best = p;
  }
  return best ? best.id : null;
}

// One step of everybody. people: Map(id → person), kept between calls and changed in place.
// list: the agents ({ id, parentId, kind, active, asking, idle, name, persona? }), slots/L: the floor
// plan, dt: seconds since the last call, t: seconds on any steady clock. env: { meeting } from the
// caller, plus drama and game, which tick() owns.
// A person: { x, z, h (facing, 0 = +z), pose, say, to (whom it is saying it to, an id, or ''),
// at ('walking' or the goal it stands at), fx ('' | 'dust' | 'stars'), seat (its chair at a table) }.
export function tick(people, list, slots, L, dt, t, env = {}) {
  if (env.meeting && env.meetSince == null) env.meetSince = t;
  if (!env.meeting) { env.meetSince = null; env.opened = null; }
  env.presenter = env.meeting ? presenterOf(people, t) : null;
  const here = new Set();
  for (const a of list) {
    if (!slots.has(a.id)) continue;
    here.add(a.id);
    let p = people.get(a.id);
    if (!p) {
      const home = slots.get(a.id);
      // Seated at its desk; an agent that was already finished when first seen does not report again.
      p = { id: a.id, x: home.x, z: home.z - SEAT, h: 0, pose: 'sit', say: '', at: 'desk', goal: 'desk', want: 'desk', since: -1e9, arrived: -1e9, path: null, from: null, reported: a.kind === 'done', fx: '', seat: null, seatKey: null, boost: 0 };
      people.set(a.id, p);
    }
    if (a.kind !== 'done') p.reported = false;
    if (p.goal === 'parent' && !p.path && t - p.arrived >= REPORT) p.reported = true;
    p.rest = restingOf(a, p, slots);
    const want = wantOf(a, p, list, slots, t, env, people);
    if (want !== p.want) { p.want = want; p.since = t; }
    const home = HOME.has(p.goal);
    const urgent = (p.want === 'meet' || p.want === 'drama' || p.want === 'chess' && env.wantPlayer === a.id) && p.goal !== p.want; // a meeting, a row or your game: no dawdling
    const settled = (home && HOME.has(p.want)) || t - p.since >= SETTLE || urgent;
    if (!p.path && p.want !== p.goal && settled && (home || urgent || t - p.arrived >= DWELL)) { p.goal = p.want; p.moved = true; }
    if (p.goal !== 'meet' && p.goal !== 'meet-board' && p.seatKey === 'meet') { p.seatKey = null; p.seat = null; }
    if (p.goal !== 'chess' && p.seatKey === 'chess') { p.seatKey = null; p.seat = null; }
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
    let spot = spotFor(p, a, list, slots, L, i, group.length, env, people);
    if (!spot) { p.goal = 'desk'; p.want = 'desk'; p.moved = true; spot = spotFor(p, a, list, slots, L, 0, 1, env, people); } // its subagent left
    const slot = slots.get(a.id);
    const homeSpot = { x: slot.x, z: slot.z - SEAT, ...anchorOf(slot) };
    if (p.moved) {
      p.moved = false;
      const from = p.from || homeSpot;
      const same = HOME.has(p.goal) && (!p.from || HOME.has(p.from.key)); // desk ↔ sleep ↔ phone: nobody gets up
      // Leaving a room: back out the way it came in (its via points, reversed) before the walkways.
      const out = p.from && p.from.via ? [...p.from.via].reverse() : [];
      p.path = same ? null : [...out, ...(dist(from, spot) < 1.5 && !out.length && !spot.via ? [] : route(from, spot, L)), ...(spot.via || []), { x: spot.x, z: spot.z }];
    }
    let to = p.path ? p.path[0] : spot;
    if (!p.path && HOME.has(p.goal)) { p.x = spot.x; p.z = spot.z; } // its desk moved with the layout: so does it
    for (let left = SPEED * (persona.speed || 1) * (p.boost > t ? 1.6 : 1) * dt; ;) {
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
    p.pose = poseOf(p, a, group.length, i, persona, env, t);
    p.say = sayOf(p, a, list, i, group.length, t, spot, persona, env, people);
    p.to = p.say && spot.other && TALKS.has(p.goal) ? spot.other : '';
    if (p.goal === 'peer') heard.set(spot.other, a.id);
  }
  // Whoever a visitor came to talk to answers it, unless it is asleep or busy saying something else.
  for (const [id, from] of heard) {
    const q = people.get(id);
    if (q && q.at !== 'walking' && !q.say) { q.say = '…'; q.to = from; }
  }
  dramaStart(list, people, slots, L, t, env);
  dramaTick(list, people, slots, t, env);
  chessTick(people, list, t, env);
}
const TALKS = new Set(['child', 'parent', 'peer']); // goals where the person speaks to one other agent
