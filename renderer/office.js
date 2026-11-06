// The Agents view as a 3D office: a desk per agent (the lead in its own glass-walled room), a blocky
// person with its own look and personality who works and walks according to the agent's real state
// and has free time while not called, and an HTML label over its head. app.js loads this ES module
// with import() the first time the Agents view shows a session, and hands it plain data (see update()).
// The furniture and the people are built in office-room.js; what the people do is office-life.js.
import * as THREE from '../node_modules/three/build/three.module.js';
import { layout, tick, personaFor, pick, playChess, humanMove, resignChess, rankFor } from './office-life.js';
import { makeRoom, makeDesk, makeCeoDesk, makePerson, applyPose, LOOKS, CEO_LOOK } from './office-room.js';
import { makeBatcher } from './office-batch.js';
import { start as chessStart, moves as chessMoves, sqName, diffBoards, PROMOS } from './chess.js';

const GAP_X = 3.2; // desk to desk, side by side
const GAP_Z = 3.8; // row to row, front to back
const WRAP = 4;    // desks per row when a parent's team wraps

// Where each desk goes: [{ id, parentId }] → Map(id → { x, z }). Roots sit in the front row (z = 0),
// each level of subagents one row further back, children centred behind their parent.
export function deskSlots(agents) {
  const ids = new Set(agents.map((a) => a.id));
  const kids = new Map();
  const roots = [];
  for (const a of agents) {
    const p = a.parentId != null && a.parentId !== a.id && ids.has(a.parentId) ? a.parentId : null;
    if (p == null) roots.push(a.id);
    else kids.set(p, [...(kids.get(p) || []), a.id]);
  }
  const out = new Map();
  let next = 0;
  const place = (id, depth) => {
    const slot = { x: 0, z: 0 - depth * GAP_Z };
    out.set(id, slot);
    const ks = (kids.get(id) || []).filter((k) => !out.has(k));
    if (ks.length > WRAP && ks.every((k) => !kids.has(k))) {
      // A wide team wraps into rows of four behind its parent instead of one long row.
      // ponytail: only when no child has children of its own; a mixed team stays in one row.
      ks.forEach((k, i) => out.set(k, { x: (next + (i % WRAP)) * GAP_X, z: 0 - (depth + 1 + Math.floor(i / WRAP)) * GAP_Z }));
      slot.x = (next + (WRAP - 1) / 2) * GAP_X;
      next += WRAP;
      return slot.x;
    }
    const xs = ks.map((k) => place(k, depth + 1));
    slot.x = xs.length ? (xs[0] + xs[xs.length - 1]) / 2 : next++ * GAP_X;
    return slot.x;
  };
  for (const id of roots) place(id, 0);
  for (const a of agents) if (!out.has(a.id)) place(a.id, 0); // parents that point at each other: seat them in front
  const xs = [...out.values()].map((s) => s.x);
  const mid = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : 0;
  for (const s of out.values()) s.x -= mid;
  return out;
}

// The open floor and the lead's room: slots = Map(id → desk), L = layout(). deskSlots() lays the team
// out as if the lead sat in front (so a wide team still wraps into rows of four), then the lead's desk
// moves to the chair in its own room, with its own door and a spot for visitors.
export function floor(list) {
  const slots = deskSlots(list);
  const lead = slots.delete('main');
  const front = slots.size ? Math.max(...[...slots.values()].map((s) => s.z)) : 0;
  for (const s of slots.values()) s.z -= front; // the lead's empty front row closes up
  const L = layout(slots, lead);
  if (lead) slots.set('main', L.ceo.slot);
  return { slots, L };
}

// Every agent type but the lead keeps one desk and one person, however many of its runs are going:
// the runs share it, and its badge counts them ("API ×2").
export const merges = (type) => !!type && type !== 'main';
const urgency = (a) => (a.asking ? 3 : a.active ? 2 : a.dim ? 0 : 1);
function mergeRuns(type, runs, parentId) {
  let top = runs[0];
  for (const r of runs) if (urgency(r) >= urgency(top)) top = r; // ties: the newest run
  const role = top.badge || type;
  const msg = runs.map((r) => r.msg).filter(Boolean).sort((a, b) => (a.ts || 0) - (b.ts || 0)).pop() || null;
  return {
    ...top, id: `desk:${type}`, parentId, role, msg, n: runs.length,
    badge: runs.length > 1 ? `${role} ×${runs.length}` : role,
    runs: runs.map((r) => ({ id: r.id, name: r.name || '', state: r.state || '', detail: r.detail || '', elapsed: r.elapsed || '', prompt: r.prompt || '', asking: !!r.asking })),
  };
}

// Every defined agent keeps a desk: a running agent of that type sits at it, otherwise the desk's
// owner has free time (idle). list = the session's agents (each with `type`), defs = [{ type,
// badge, body, color }]. Order is the lead, then one seat per definition, then agents of any other
// type, so a desk does not move when its agent starts or finishes. A type's runs sit as one agent,
// `desk:<type>`, showing the run that most needs attention.
export function seat(list, defs) {
  const main = list.filter((a) => a.id === 'main');
  const rest = list.filter((a) => a.id !== 'main');
  const lead = main.length ? 'main' : null;
  const types = new Set(defs.map((d) => d.type));
  const merged = new Map(); // a merged run's id → its shared desk's id
  for (const a of rest) if (merges(a.type)) merged.set(a.id, `desk:${a.type}`);
  const out = [...main];
  const place = (type, live) => { if (merges(type)) out.push(mergeRuns(type, live, lead)); else out.push(...live); };
  for (const d of defs) {
    const live = rest.filter((a) => a.type === d.type);
    if (live.length) place(d.type, live);
    else out.push({ id: `desk:${d.type}`, parentId: lead, type: d.type, kind: 'idle', idle: true, badge: d.badge, role: d.badge, name: '', state: 'Idle', detail: '', elapsed: '', prompt: '', msg: null, color: d.color, body: d.body, active: false, dim: true, asking: false, hint: '', open: null });
  }
  const others = rest.filter((a) => !types.has(a.type));
  for (const a of others) if (!merges(a.type)) out.push(a);
  for (const type of new Set(others.filter((a) => merges(a.type)).map((a) => a.type))) place(type, others.filter((a) => a.type === type));
  return merged.size ? out.map((a) => (merged.has(a.parentId) ? { ...a, parentId: merged.get(a.parentId) } : a)) : out;
}

// Who a message is for: SendMessage's `to` (an agent's name, its type, or the lead) → that agent's id
// on the floor, or null when nobody there matches. from = the sender's id; nobody talks to itself.
const LEAD_NAMES = new Set(['main', 'lead', 'team-lead', 'team lead', 'main agent']);
export function talkTarget(list, from, to) {
  const k = String(to || '').trim().toLowerCase();
  if (!k) return null;
  const is = (v) => v != null && v !== '' && String(v).toLowerCase() === k;
  const hit = LEAD_NAMES.has(k)
    ? list.find((a) => a.id === 'main')
    : list.find((a) => a.id !== 'main' && ([a.id, a.type, a.role || a.badge, a.name].some(is) || (a.runs || []).some((r) => is(r.id) || is(r.name))));
  return hit && hit.id !== from ? hit.id : null;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const THETA = 0.8;  // default camera angle around the office: from the front right, so monitors do not hide people
const PHI = 0.86;   // and down from straight above

// host: an empty, positioned element. Returns the view; update() is cheap to call every second.
export function mount(host) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  const canvas = renderer.domElement;
  const labels = document.createElement('div');
  labels.className = 'olabels';
  const pop = document.createElement('div'); // the card a click on an agent opens (see openPop())
  pop.className = 'opop';
  pop.hidden = true;
  const hud = document.createElement('div'); // what the followed agent is doing (see follow())
  hud.className = 'ohud';
  hud.hidden = true;
  const boardEl = document.createElement('div'); // the 2D chess board while you play (see chessPanel())
  boardEl.className = 'ochess';
  boardEl.hidden = true;
  host.replaceChildren(canvas, labels, pop, hud, boardEl);
  host.tabIndex = -1; // a click on the office takes the keyboard from the chat box, so W A S D steer

  // Any CSS colour (the app's hsl(…) hashes included) as #rrggbb, which is all THREE.Color parses.
  const ctx = document.createElement('canvas').getContext('2d');
  const hex = (css) => { ctx.fillStyle = '#888888'; ctx.fillStyle = String(css || ''); return ctx.fillStyle; };

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 400);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8478, 1.15));
  const sun = new THREE.DirectionalLight(0xfff4e0, 1.7);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  scene.add(sun, sun.target);
  const room = makeRoom(scene);
  const batch = makeBatcher(scene); // the furniture as one mesh per material (office-batch.js)

  // One agent: its desk (fixed), its person (walks), a ring for "needs you", and its label.
  // look: 'ceo' or an index into LOOKS.
  const RING = new THREE.RingGeometry(0.42, 0.56, 32);
  const lookOf = (look) => (look === 'ceo' ? CEO_LOOK : LOOKS[look]);
  function dress(s, look) {
    if (s.rig) { scene.remove(s.rig.group); s.rig.group.remove(s.ring); s.rig.shirt.dispose(); }
    s.rig = makePerson(lookOf(look), s.id);
    s.rig.group.userData.id = s.id;
    s.rig.group.userData.dynamic = true; // walks: never batched
    s.rig.group.add(s.ring);
    scene.add(s.rig.group);
    s.look = look;
    s.a = {}; // the new shirt needs its colour
  }
  function makeStation(id, look) {
    const desk = id === 'main' ? makeCeoDesk() : makeDesk();
    const ringMat = new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0, depthWrite: false });
    const ring = new THREE.Mesh(RING, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.03;
    scene.add(desk.group);

    // Over the head: a chat bubble (what the person says, its tail pointing down at it), then the tag
    // with only the agent's role and status. The rest is in the pop-up a click opens.
    const tag = document.createElement('div');
    tag.className = 'otag';
    const part = (el, cls, parent) => { const n = document.createElement(el); n.className = cls; parent.append(n); return n; };
    const bubble = part('div', 'obubble', tag);
    bubble.hidden = true;
    const label = part('div', 'olabel', tag);
    const L = { bubble, to: part('span', 'to', bubble), tx: part('span', 'tx', bubble), badge: part('b', 'badge', label), st: part('span', 'st', label) };
    labels.append(tag);
    const s = { id, desk, rig: null, ring, ringMat, tag, label, L, said: '', a: {}, type: null, look: null };
    dress(s, look);
    label.addEventListener('click', () => openPop(s));
    return s;
  }

  function dropStation(s) {
    if (popS === s) closePop();
    if (cam.follow === s) follow(null);
    scene.remove(s.desk.group, s.rig.group);
    s.tag.remove();
    s.desk.glow.dispose();
    s.rig.shirt.dispose();
    s.ringMat.dispose();
    batch.mark();
  }

  const stations = new Map();
  const people = new Map(); // office-life.js keeps each person's position and goal here
  const env = { meeting: false, drama: null, game: null, tiers: {} }; // and the office-wide goings-on (meeting, drama, chess)
  let onGameOverFn = null;
  const text = (n, v) => { v = v == null ? '' : String(v); if (n.textContent !== v) n.textContent = v; };
  let list = [];
  let slots = new Map();
  let plan = layout(slots);
  let layoutSig = null;
  let rosterSig = null;
  let onRosterFn = null;

  // live: [{ id, parentId, type, kind, badge, name, state, detail, elapsed, color, body, active, dim, asking, hint, open, prompt, msg }]
  // kind = the state's key (where the person goes), state = its label, color = the state's colour,
  // body = the agent type's (the shirt); open = the pop-up's "Open session" action (or null);
  // prompt = what the agent was asked; msg = { to, text } while a message to a teammate is fresh.
  // defs = the defined agent types, each of which keeps a desk even while nothing runs (see seat()).
  // Looks and personalities follow the type's place in defs, so no two defined agents share one.
  // opts.meeting: the session is in plan mode, so everybody meets in the meeting room.
  // opts.record: chess results by agent type ({ w, l, streak }), which set each agent's rank.
  function update(live, defs = [], opts = {}) {
    env.meeting = !!opts.meeting;
    const order = new Map(defs.map((d, i) => [d.type, i]));
    env.tiers = {};
    const all = seat(live, defs).map((a) => {
      const persona = personaFor(a.type || a.id, order.get(a.type), a.id === 'main');
      const rank = rankFor(a.id === 'main' ? null : a.type || a.id, order.get(a.type), opts.record, persona);
      if (rank) env.tiers[a.id] = rank.tier;
      // A free desk's pop-up says whose desk it is: the personality, since nothing runs there.
      return { ...a, persona, rank, detail: a.idle && !a.detail ? `${persona.name} · ${persona.blurb}` : a.detail };
    });
    // A fresh message sends its sender over to the receiver (office-life.js, talkTo).
    list = all.map((a) => (a.msg ? { ...a, talkTo: talkTarget(all, a.id, a.msg.to) } : a));
    const seen = new Set(list.map((a) => a.id));
    // An agent that starts or finishes swaps its id (desk:api ↔ the run's id) but stays the same person:
    // the station and the person move over to the new id instead of being rebuilt where they stand.
    const gone = [...stations].filter(([id]) => !seen.has(id));
    for (const a of list) {
      if (stations.has(a.id) || a.id === 'main') continue;
      const k = gone.findIndex(([, s]) => s.type && s.type === a.type);
      if (k < 0) continue;
      const [old, s] = gone.splice(k, 1)[0];
      stations.delete(old);
      s.id = a.id;
      s.rig.group.userData.id = a.id;
      stations.set(a.id, s);
      const p = people.get(old);
      if (p) { people.delete(old); p.id = a.id; people.set(a.id, p); }
    }
    for (const [id, s] of gone) { dropStation(s); stations.delete(id); }
    for (const a of list) {
      const look = a.id === 'main' ? 'ceo' : pick(a.type || a.id, order.get(a.type), LOOKS.length);
      let s = stations.get(a.id);
      if (!s) { s = makeStation(a.id, look); stations.set(a.id, s); }
      else if (s.look !== look) dress(s, look);
      s.type = a.type || null;
      if (s.a.body !== a.body) {
        s.rig.shirt.color.set(hex(a.body));
        s.tag.style.setProperty('--body', a.body);
      }
      if (s.a.color !== a.color) {
        const c = hex(a.color);
        s.desk.glow.color.set(c);
        s.desk.glow.emissive.set(c);
        s.ringMat.color.set(c);
        s.tag.style.setProperty('--accent', a.color);
      }
      s.desk.glow.emissiveIntensity = a.idle ? 0.08 : 0.9; // a free desk's screen is off
      text(s.L.st, a.state);
      text(s.L.badge, a.badge);
      s.label.title = a.hint || 'Click for details';
      s.label.classList.toggle('ask', !!a.asking);
      s.label.classList.toggle('dim', !!a.dim);
      s.a = a;
    }
    const sig = list.map((a) => `${a.id}>${a.parentId}`).join('|');
    if (sig !== layoutSig) { layoutSig = sig; relayout(); }
    if (popS) { if (stations.get(popS.id) === popS) fillPop(); else closePop(); }
    if (cam.follow && stations.get(cam.follow.id) !== cam.follow) follow(null); // whoever the camera followed is gone
    const rs = list.map((a) => `${a.id}|${a.badge}|${a.name}`).join('\n');
    if (rs !== rosterSig) { rosterSig = rs; if (onRosterFn) onRosterFn(roster()); }
  }
  // Who is on the floor, for the POV menu: the lead first, then the desks in order. rank: its chess
  // rank; free: it has free time right now, so it can be challenged.
  const roster = () => list.map((a) => ({ id: a.id, badge: a.badge, name: a.name, state: a.state, idle: !!a.idle, rank: a.rank || null, free: !!(people.get(a.id) || {}).rest }));

  // ───── Pop-up: a click on a person or its tag shows what it was asked and what it is doing ─────
  // One card at a time, anchored next to that person (the frame loop moves it). Esc, ×, or a click on
  // the empty floor closes it. A merged desk lists each of its runs with its own prompt.
  let popS = null;
  const P = {};
  const add = (el, cls, parent, txt) => { const n = document.createElement(el); n.className = cls; if (txt) n.textContent = txt; parent.append(n); return n; };
  function buildPop() {
    const head = add('div', 'ph', pop);
    P.badge = add('b', 'badge', head);
    P.st = add('span', 'st', head);
    add('span', 'grow', head);
    const x = add('button', 'px', head, '×');
    x.title = 'Close (Esc)';
    x.setAttribute('aria-label', 'Close');
    x.addEventListener('click', closePop);
    P.name = add('div', 'pn', pop);
    P.detail = add('div', 'pd', pop);
    P.meta = add('div', 'pm', pop);
    P.promptH = add('div', 'pl', pop, 'Prompt');
    P.prompt = add('pre', 'pp', pop);
    P.runs = add('div', 'pr', pop);
    const acts = add('div', 'pacts', pop);
    P.act = add('button', 'btn sm pa', acts, 'Open session');
    P.act.addEventListener('click', () => { if (popS && popS.a.open) popS.a.open(); });
    P.play = add('button', 'btn sm pa', acts, 'Challenge to chess');
    P.play.addEventListener('click', () => { if (popS) { const id = popS.id; closePop(); api.chess.play(id); } });
  }
  function fillPop() {
    const a = popS.a;
    pop.style.setProperty('--accent', a.color || '');
    pop.style.setProperty('--body', a.body || '');
    text(P.badge, a.badge);
    text(P.st, a.state);
    text(P.name, a.idle ? '' : a.name);
    text(P.detail, a.detail);
    const persona = a.persona && a.persona.name && !a.idle ? `${a.persona.name} · ${a.persona.blurb}` : '';
    const rank = a.rank ? `Chess: ${rankLabel(a.rank)}` : '';
    const elapsed = a.since ? fmtDur(Date.now() - a.since) : a.elapsed; // live while the card is open (refreshPop)
    text(P.meta, [elapsed && `for ${elapsed}`, persona, rank].filter(Boolean).join('  ·  '));
    const runs = a.runs && a.runs.length > 1 ? a.runs : null;
    P.promptH.hidden = !!runs;
    P.prompt.hidden = !!runs;
    text(P.prompt, a.prompt || (a.idle ? 'Not called in this session yet.' : 'No prompt recorded for this agent.'));
    P.prompt.classList.toggle('none', !a.prompt);
    const sig = runs ? runs.map((r) => `${r.id}|${r.name}|${r.state}|${r.detail}|${r.prompt.length}`).join('|') : '';
    if (sig !== P.runsSig) {
      P.runsSig = sig;
      const openIds = new Set([...P.runs.querySelectorAll('details[open]')].map((d) => d.dataset.id));
      P.runs.replaceChildren();
      if (runs) {
        add('div', 'pl', P.runs, `${runs.length} runs`);
        for (const r of runs) {
          const d = add('details', r.asking ? 'run ask' : 'run', P.runs);
          d.dataset.id = r.id;
          if (openIds.has(r.id) || (!openIds.size && r.asking)) d.open = true;
          const sum = add('summary', '', d);
          add('b', '', sum, r.name || r.id);
          add('span', 'rs', sum, r.state);
          if (r.detail) add('div', 'pd', d, r.detail);
          add('pre', r.prompt ? 'pp' : 'pp none', d, r.prompt || 'No prompt recorded for this run.');
        }
      }
    }
    P.act.hidden = !a.open;
    const p = people.get(popS.id);
    P.play.hidden = !a.rank || !p || !p.rest || !!(env.game && env.game.human && env.game.black === popS.id);
  }
  // 12s, 3m 4s, 1h 2m — as app.js shows how long an agent has been in its state.
  function fmtDur(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    if (m < 60) return `${m}m ${sec % 60}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }
  // "Club 1420 · W2 L1"
  const rankLabel = (r) => `${r.name} ${r.rating}${r.wins || r.losses ? ` · W${r.wins} L${r.losses}` : ''}`;
  function openPop(s) {
    if (popS === s) { closePop(); return; }
    if (!P.badge) buildPop();
    popS = s;
    P.runsSig = null;
    fillPop();
    pop.hidden = false;
    P.prompt.scrollTop = 0;
  }
  function closePop() {
    popS = null;
    pop.hidden = true;
  }
  // ─────────────────────────────────────────────────────────

  // The room follows the team: desks to their slots, walls and furniture around them.
  const view = { cx: 0, cz: 0, w: 8, d: 8 };
  function relayout() {
    ({ slots, L: plan } = floor(list));
    for (const [id, p] of slots) stations.get(id).desk.group.position.set(p.x, 0, p.z);
    room.resize(plan);
    const r = plan.room;
    Object.assign(view, { cx: (r.x0 + r.x1) / 2, cz: (r.z0 + r.z1) / 2, w: r.x1 - r.x0, d: r.z1 - r.z0 });
    const reach = Math.max(view.w, view.d) / 2 + 2;
    sun.target.position.set(view.cx, 0, view.cz);
    sun.position.set(view.cx + 7, 14, view.cz + 9);
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 1, far: 60 });
    sun.shadow.camera.updateProjectionMatrix();
    batch.mark();
    if (!cam.touched) fit();
  }

  // ───── Camera: drag turns, Shift+drag (or right / middle drag) moves, wheel zooms ─────
  // follow: the station the camera rides behind (its POV), orbit: how far a drag turned it round that
  // person. focus: 'chess' while the camera looks down at the chess table.
  const cam = { theta: THETA, phi: PHI, radius: 9, target: new THREE.Vector3(0, 0.9, 0), touched: false, follow: null, orbit: 0, focus: null };
  let onFollowFn = null;
  function follow(id) {
    const s = id ? stations.get(id) || null : null;
    cam.follow = s;
    cam.orbit = 0;
    cam.focus = null;
    if (s) { cam.phi = 1.15; cam.radius = 3; cam.touched = true; }
    hud.hidden = !s;
    if (onFollowFn) onFollowFn(s ? s.id : null);
  }
  // Looks down at the chess table from the near (your) side.
  function focus(what) {
    if (what !== 'chess' || !plan.chess) { follow(null); return; }
    follow(null);
    cam.focus = 'chess';
    cam.target.set(plan.chess.x, 0.55, plan.chess.z);
    cam.theta = 0;
    cam.phi = 0.55;
    cam.radius = 2.6;
    cam.touched = true;
  }
  function fit() {
    cam.follow = null;
    cam.orbit = 0;
    cam.focus = null;
    hud.hidden = true;
    if (onFollowFn) onFollowFn(null);
    cam.theta = THETA;
    cam.phi = PHI;
    cam.target.set(view.cx, 0.9, view.cz);
    const aspect = host.clientWidth && host.clientHeight ? host.clientWidth / host.clientHeight : 1.4;
    // Far enough that the room's footprint, seen from this angle, fits both ways (plus the wall height).
    const c = Math.abs(Math.cos(THETA));
    const s = Math.abs(Math.sin(THETA));
    const across = view.w * c + view.d * s;
    const up = (view.w * s + view.d * c) * Math.cos(PHI) + 2.6 * Math.sin(PHI);
    const k = 2 * Math.tan((camera.fov * Math.PI) / 360);
    cam.radius = clamp(Math.max(across / (k * aspect), up / k) * 1.12, 6, 160);
    cam.touched = false;
  }
  function zoom(dir) {
    if (dir === 'reset') { fit(); return; }
    cam.radius = clamp(cam.radius * (dir === 'in' ? 0.85 : 1 / 0.85), 3, 160);
    cam.touched = true;
  }
  function placeCamera() {
    const s = Math.sin(cam.phi);
    camera.position.set(cam.target.x + cam.radius * s * Math.sin(cam.theta), cam.target.y + cam.radius * Math.cos(cam.phi), cam.target.z + cam.radius * s * Math.cos(cam.theta));
    camera.lookAt(cam.target);
  }

  const ray = new THREE.Raycaster();
  function agentAt(e) {
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    for (const hit of ray.intersectObjects([...stations.values()].map((s) => s.rig.group), true)) {
      for (let o = hit.object; o; o = o.parent) if (o.userData.id != null) return stations.get(o.userData.id) || null;
    }
    return null;
  }

  let drag = null;
  const onDown = (e) => {
    if (e.target.closest('.olabel, .opop')) return;
    if (document.activeElement !== host) host.focus({ preventScroll: true });
    if (e.button === 1) e.preventDefault();
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, pan: e.button !== 0 || e.shiftKey, moved: false };
  };
  const onMove = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.abs(dx) + Math.abs(dy) < 4) return;
      drag.moved = true;
      try { host.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      host.classList.add('panning');
    }
    drag.x = e.clientX;
    drag.y = e.clientY;
    cam.touched = true;
    if (drag.pan) {
      if (cam.follow) follow(null); // moving the camera by hand lets go of the person it followed
      cam.focus = null;
      const k = cam.radius * 0.0016;
      cam.target.x += (-Math.cos(cam.theta) * dx - Math.sin(cam.theta) * dy) * k;
      cam.target.z += (Math.sin(cam.theta) * dx - Math.cos(cam.theta) * dy) * k;
    } else {
      if (cam.follow) cam.orbit -= dx * 0.006; // turning while following looks round that person
      else cam.theta -= dx * 0.006;
      cam.phi = clamp(cam.phi - dy * 0.005, 0.2, 1.48);
    }
  };
  const onUp = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    host.classList.remove('panning');
    if (d.moved || e.type !== 'pointerup' || e.button !== 0) return;
    const s = agentAt(e); // a press that did not move is a click on whoever is under it
    if (s) { openPop(s); return; }
    const sq = squareAt(e);
    if (sq != null) { if (env.game && env.game.human) pickSquare(sq); else focus('chess'); return; }
    closePop();
  };
  // The chess square under the pointer (a tile or a piece), or null.
  function squareAt(e) {
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    const hit = ray.intersectObject(room.chess.group, true)[0];
    if (!hit) return null;
    for (let o = hit.object; o; o = o.parent) if (o.userData.sq != null && o.userData.sq >= 0) return o.userData.sq;
    return -1; // the table itself
  }
  const onWheel = (e) => {
    if (e.target.closest('.opop')) return; // the pop-up's prompt scrolls
    e.preventDefault();
    cam.radius = clamp(cam.radius * Math.exp(e.deltaY * (e.deltaMode === 1 ? 16 : 1) * 0.0012), 3, 160);
    cam.touched = true;
  };
  const onMenu = (e) => e.preventDefault();

  // W/S move forward and back along the view, A/D sideways, Q/E turn; Shift goes faster. Held keys
  // move the camera smoothly in the frame loop. Keys typed into a text box never move it.
  const keys = new Set();
  let fast = false;
  const MOVE_KEYS = new Set(['w', 'a', 's', 'd', 'q', 'e']);
  const typing = (n) => !!n && (n.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName) || !!(n.closest && n.closest('.monaco-editor')));
  const onKey = (e) => {
    fast = e.shiftKey;
    const k = String(e.key || '').toLowerCase();
    if (k === 'escape' && e.type === 'keydown' && host.isConnected && host.clientWidth && !typing(document.activeElement)) {
      if (popS) { closePop(); return; }
      if (cam.follow || cam.focus) { fit(); return; }
    }
    if (!MOVE_KEYS.has(k)) return;
    if (e.type === 'keyup') { keys.delete(k); return; }
    if (e.ctrlKey || e.altKey || e.metaKey || typing(document.activeElement) || !host.isConnected || !host.clientWidth) return;
    keys.add(k);
    e.preventDefault();
  };
  const onBlur = () => keys.clear();
  function steer(dt) {
    if (!keys.size) return;
    if (cam.follow) follow(null); // walking the camera by hand lets go of the person it followed
    cam.focus = null;
    const on = (k) => (keys.has(k) ? 1 : 0);
    const f = on('w') - on('s');
    const r = on('d') - on('a');
    const k = (fast ? 2.5 : 1) * dt;
    const step = Math.max(3, cam.radius * 0.45) * k;
    // The camera sits at target + radius·(sin θ, cos θ): forward on the floor is −(sin θ, cos θ), right is (cos θ, −sin θ).
    const s = Math.sin(cam.theta);
    const c = Math.cos(cam.theta);
    cam.target.x = clamp(cam.target.x + (-s * f + c * r) * step, view.cx - view.w / 2 - 4, view.cx + view.w / 2 + 4);
    cam.target.z = clamp(cam.target.z + (-c * f - s * r) * step, view.cz - view.d / 2 - 4, view.cz + view.d / 2 + 4);
    cam.theta -= (on('e') - on('q')) * 1.4 * k;
    cam.touched = true;
  }
  window.addEventListener('keydown', onKey);
  window.addEventListener('keyup', onKey);
  window.addEventListener('blur', onBlur);
  host.addEventListener('pointerdown', onDown);
  host.addEventListener('pointermove', onMove);
  host.addEventListener('pointerup', onUp);
  host.addEventListener('pointercancel', onUp);
  host.addEventListener('wheel', onWheel, { passive: false });
  host.addEventListener('contextmenu', onMenu);

  // ───── Chess against an agent ─────
  // play() calls an agent with free time to the far stool; you are white. Moves come from a click on
  // a piece then a square, on the 2D board in the corner or on the table itself. The opponent is
  // chess.js's player, run right here: no Claude call is ever made for it.
  // The panel: the agent's bar on top, the board, your bar below; the bar whose turn it is glows.
  // Squares hold no text (their size never depends on the position), and the pieces sit on their own
  // layer, each placed by a transform, so a move slides instead of jumping (diffBoards in chess.js).
  const B = { from: null, sig: '', cells: [], pieces: new Map(), shown: '', layer: null, top: null, me: null };
  // Solid glyphs for both colours (the white ones are filled white by CSS). U+FE0E keeps the pawn text, not emoji.
  const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟︎' };
  function bar(cls, name) {
    const b = add('div', `cbar ${cls}`, boardEl);
    const r = { el: b, dot: add('span', 'cdot', b), name: add('span', 'cname', b, name), sub: add('span', 'csub', b) };
    add('span', 'grow', b);
    r.state = add('span', 'cstate', b);
    return r;
  }
  function buildBoard() {
    B.top = bar('them', '');
    const bd = add('div', 'cbd', boardEl);
    const grid = add('div', 'cg', bd);
    for (let i = 0; i < 64; i++) {
      const c = add('button', ((i % 8) + Math.floor(i / 8)) % 2 ? 'cq dark' : 'cq', grid);
      c.title = sqName(i);
      c.setAttribute('aria-label', sqName(i));
      if (i % 8 === 0) add('span', 'crk', c, String(8 - Math.floor(i / 8)));
      if (i >= 56) add('span', 'cfl', c, 'abcdefgh'[i % 8]);
      c.addEventListener('click', () => pickSquare(i));
      B.cells.push(c);
    }
    B.layer = add('div', 'cp', bd);
    // Promotion picker: a pawn reaching the last rank asks what it becomes (any piece but the king).
    // A click outside the four choices cancels the move.
    B.pick = add('div', 'cpromo', bd);
    B.pick.hidden = true;
    B.pick.addEventListener('click', (e) => { if (e.target === B.pick) closePromo(); });
    const row = add('div', 'cprow', B.pick);
    for (const p of PROMOS) {
      const b = add('button', 'cpbtn', row, GLYPH[p.toLowerCase()]);
      b.title = { Q: 'Queen', R: 'Rook', B: 'Bishop', N: 'Knight' }[p];
      b.setAttribute('aria-label', b.title);
      b.addEventListener('click', () => {
        const pr = B.promo;
        closePromo();
        if (pr) humanMove(env, pr.from, pr.to, last, p);
      });
    }
    B.me = bar('me', 'You');
    B.quit = add('button', 'btn sm', B.me.el, 'Resign');
    B.quit.addEventListener('click', () => { api.chess.resign(); if (onFollowFn) onFollowFn(cam.follow ? cam.follow.id : null); });
  }
  const placeAt = (el, sq) => { el.style.transform = `translate(${(sq % 8) * 100}%, ${Math.floor(sq / 8) * 100}%)`; };
  function makePiece(ch, sq, fadeIn) {
    const el = add('span', `cpc ${ch === ch.toUpperCase() ? 'w' : 'b'}${fadeIn ? ' in' : ''}`, B.layer, GLYPH[ch.toLowerCase()]);
    placeAt(el, sq);
    if (fadeIn) requestAnimationFrame(() => el.classList.remove('in'));
    B.pieces.set(sq, el);
    return el;
  }
  // Brings the pieces layer to `board`: one move slides (and fades out what it took); anything
  // bigger (a new game) is drawn as it stands.
  function renderPieces(board, hint) {
    if (board === B.shown) return;
    const d = B.shown ? diffBoards(B.shown, board, hint) : null;
    B.shown = board;
    if (!d) {
      B.layer.replaceChildren();
      B.pieces.clear();
      for (let i = 0; i < 64; i++) if (board[i] !== '.') makePiece(board[i], i, false);
      return;
    }
    for (const sq of d.gone) {
      const el = B.pieces.get(sq);
      B.pieces.delete(sq);
      if (el) { el.classList.add('out'); setTimeout(() => el.remove(), 260); }
    }
    const moving = d.moves.map((m) => ({ m, el: B.pieces.get(m.from) }));
    for (const { m } of moving) B.pieces.delete(m.from);
    for (const { m, el } of moving) {
      if (!el) { makePiece(m.ch, m.to, true); continue; }
      el.classList.add('moving');
      placeAt(el, m.to);
      if (m.promo) el.textContent = GLYPH[m.ch.toLowerCase()];
      el.addEventListener('transitionend', () => el.classList.remove('moving'), { once: true });
      B.pieces.set(m.to, el);
    }
    for (const b of d.born) makePiece(b.ch, b.sq, true);
  }
  function legalFrom(sq) {
    const g = env.game;
    if (!g || !g.human || g.side !== 'w' || g.status !== 'play') return [];
    return chessMoves(g.board, 'w', g.castle).filter((m) => m.from === sq).map((m) => m.to);
  }
  function closePromo() {
    B.promo = null;
    B.from = null;
    if (B.pick) B.pick.hidden = true;
    B.sig = '';
  }
  function pickSquare(sq) {
    const g = env.game;
    if (!g || !g.human || sq < 0) return;
    if (B.promo) { closePromo(); return; }
    const promotes = B.from != null && g.side === 'w' && g.status === 'play'
      && chessMoves(g.board, 'w', g.castle).some((m) => m.from === B.from && m.to === sq && m.promo);
    if (promotes) { B.promo = { from: B.from, to: sq }; B.pick.hidden = false; B.sig = ''; return; }
    if (B.from != null && humanMove(env, B.from, sq, last)) { B.from = null; }
    else if (g.board[sq] !== '.' && g.board[sq] === g.board[sq].toUpperCase() && legalFrom(sq).length) B.from = sq;
    else B.from = null;
    B.sig = '';
  }
  function chessPanel() {
    const g = env.game;
    const show = !!(g && g.human);
    if (boardEl.hidden === show) boardEl.hidden = !show;
    if (!show) { if (B.promo) closePromo(); if (B.sig) { B.sig = ''; B.shown = ''; room.chess.highlight([]); } return; }
    if (!B.head) { buildBoard(); B.head = true; }
    if (B.promo && (g.side !== 'w' || g.status !== 'play')) closePromo();
    renderPieces(g.board, g.last);
    const sig = `${g.board}|${B.from}|${g.side}|${g.status}|${g.black}|${env.wantPlayer || ''}|${B.over || ''}`;
    if (sig === B.sig) return;
    B.sig = sig;
    const targets = B.from != null ? new Set(legalFrom(B.from)) : new Set();
    const lastMv = g.last ? new Set([g.last.from, g.last.to]) : new Set();
    const checked = g.status === 'play' && g.last && g.last.check ? g.board.indexOf(g.side === 'w' ? 'K' : 'k') : -1;
    B.cells.forEach((c, i) => {
      c.classList.toggle('sel', i === B.from);
      c.classList.toggle('mv', targets.has(i) && g.board[i] === '.');
      c.classList.toggle('cap', targets.has(i) && g.board[i] !== '.');
      c.classList.toggle('last', lastMv.has(i));
      c.classList.toggle('chk', i === checked);
    });
    room.chess.highlight(B.from != null ? [B.from, ...targets] : []);
    // The bars: whose turn it is, or how the game ended.
    const vs = stations.get(g.black);
    const who = vs ? vs.a.badge || vs.a.name || 'Agent' : 'Agent';
    const rank = vs && vs.a.rank;
    const playing = g.status === 'play';
    const theirs = playing && g.side === 'b';
    const mine = playing && g.side === 'w';
    B.top.el.style.setProperty('--pc', (vs && vs.a.color) || '');
    text(B.top.name, who);
    text(B.top.sub, rank ? `${rank.name} ${rank.rating}` : '');
    B.top.el.classList.toggle('on', theirs);
    B.me.el.classList.toggle('on', mine);
    boardEl.classList.toggle('over', !playing);
    const result = g.status === 'mate' ? (g.side === 'w' ? `Checkmate — ${who} wins` : 'Checkmate — you win!') : g.status === 'stale' ? 'Stalemate' : g.status === 'draw' ? 'Draw' : '';
    text(B.top.state, !playing ? B.over || result : env.wantPlayer ? 'Coming over…' : theirs ? 'Thinking…' : '');
    text(B.me.state, mine ? (checked >= 0 ? 'Check · your turn' : 'Your turn') : '');
    text(B.quit, playing ? 'Resign' : 'Close');
  }
  // ─────────────────────────────────────────────────────────

  // ───── Frame loop ─────
  let size = '';
  let frames = 0;
  let raf = 0;
  let last = 0;
  let drawn = -Infinity;
  // 30 frames a second is plenty for people walking about, and halves the GPU work of a 60 Hz display
  // (more on 120/144 Hz). dt is measured from the last drawn frame, so the motion keeps its speed.
  const FRAME_MS = 1000 / 30;
  const v = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  let hudSig = '';
  function frame(ms) {
    raf = requestAnimationFrame(frame);
    if (ms - drawn < FRAME_MS - 1) return;
    drawn = ms;
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!host.isConnected || !w || !h) return;
    if (size !== `${w}x${h}`) {
      size = `${w}x${h}`;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    const t = ms / 1000;
    const dt = clamp(t - last, 0, 0.1); // a window that was hidden does not make people jump
    last = t;
    steer(dt);
    if (cam.follow) {
      // Over the shoulder of the followed person: behind where it faces (its rig already turned that
      // way last frame), looking a little ahead of it. A drag turns round it (cam.orbit).
      const f = cam.follow;
      const p = people.get(f.id);
      if (p) {
        const g = f.rig.group;
        cam.theta = g.rotation.y + Math.PI + cam.orbit;
        v2.set(p.x + Math.sin(p.h) * 0.9, 1.1, p.z + Math.cos(p.h) * 0.9);
        cam.target.lerp(v2, 1 - Math.exp(-dt * 6));
        cam.touched = true;
      }
    }
    placeCamera();
    camera.updateMatrixWorld();
    tick(people, list, slots, plan, dt, t, env);
    room.animate(t);
    room.chess.set(env.game ? env.game.board : chessStart(), t, env.game && env.game.last);
    if (env.result) { const r = env.result; env.result = null; if (onGameOverFn) onGameOverFn({ ...r, type: (stations.get(r.agent) || { type: null }).type, badge: ((stations.get(r.agent) || {}).a || {}).badge || '' }); }
    chessPanel();
    // Drama effects: the dust cloud between two who scuffle, stars round a pranked head.
    const d = env.drama;
    const dust = d && [d.a, d.b].map((id) => people.get(id)).filter((p) => p && p.fx === 'dust');
    room.fx.dust(dust && dust.length ? (dust[0].x + dust[dust.length - 1].x) / 2 : 0, dust && dust.length ? (dust[0].z + dust[dust.length - 1].z) / 2 : 0, dust && dust.length, t);
    const starred = d && [d.a, d.b].map((id) => stations.get(id)).find((s) => s && (people.get(s.id) || {}).fx === 'stars');
    if (starred) { starred.rig.group.updateMatrixWorld(true); starred.rig.head.getWorldPosition(v2); v2.y += 0.25; }
    room.fx.stars(v2, !!starred, t);
    if (cam.follow) {
      const p = people.get(cam.follow.id) || {};
      const a = cam.follow.a;
      const sig = `${a.badge}|${a.state}|${p.at}|${p.pose}|${p.say}`;
      if (sig !== hudSig) {
        hudSig = sig;
        const thinking = env.game && env.game.human && env.game.black === cam.follow.id && env.game.side === 'b' && env.game.status === 'play';
        const doing = thinking ? `thinking (${(a.rank || {}).name || 'chess'})` : p.at === 'walking' ? 'walking' : p.at === 'desk' ? (p.pose || '').replace('sit-', '') : (p.at || '').replace('-', ' ');
        hud.replaceChildren(...[['b', 'badge', a.badge], ['span', 'st', a.state], ['span', 'do', doing], ['span', 'say', p.say ? `“${p.say}”` : '']].map(([el, cls, txt]) => { const n = document.createElement(el); n.className = cls; n.textContent = txt || ''; return n; }));
        hud.style.setProperty('--body', a.body || '');
        hud.style.setProperty('--accent', a.color || '');
      }
    }
    for (const s of stations.values()) {
      const p = people.get(s.id);
      if (!p) continue;
      const g = s.rig.group;
      g.position.set(p.x, 0, p.z);
      // Turn the short way round towards where the person faces.
      const turn = Math.atan2(Math.sin(p.h - g.rotation.y), Math.cos(p.h - g.rotation.y));
      g.rotation.y += turn * (1 - Math.exp(-dt * 12));
      applyPose(s.rig, p.pose, t * ((s.a.persona && s.a.persona.tempo) || 1), dt); // its personality sets the tempo
      const pulse = s.a.asking ? 0.5 + 0.5 * Math.sin(t * 5) : 0;
      s.ringMat.opacity = s.a.asking ? 0.35 + 0.5 * pulse : 0;
      s.ring.scale.setScalar(1 + 0.25 * pulse);
      // The chat bubble: what the person says now, with whom it is talking to when it is a conversation.
      const say = p.say || '';
      if (s.said !== say) {
        s.said = say;
        text(s.L.tx, say);
        s.L.bubble.hidden = !say;
        if (say) { s.L.bubble.classList.remove('pop'); void s.L.bubble.offsetWidth; s.L.bubble.classList.add('pop'); } // a new line pops in
      }
      const peer = say && p.to ? stations.get(p.to) : null;
      text(s.L.to, peer ? `→ ${peer.a.role || peer.a.badge || ''}` : '');
      // The tag sits over the person's head; one behind the camera is hidden, and one far away
      // is drawn smaller, so a big team's tags do not bury the back rows.
      g.updateMatrixWorld(true);
      s.rig.head.getWorldPosition(v);
      v.y += 0.5;
      const far = clamp(11 / camera.position.distanceTo(v), 0.6, 1);
      v.project(camera);
      const on = v.z < 1 && Math.abs(v.x) < 1.3 && Math.abs(v.y) < 1.3 && s !== cam.follow; // the followed person's own tag would block its view
      s.tag.hidden = !on;
      if (on) {
        const sx = (v.x + 1) / 2 * w;
        const sy = (1 - v.y) / 2 * h;
        s.tag.style.transform = `translate(-50%, -100%) translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) scale(${far.toFixed(3)})`;
        s.tag.style.zIndex = String(Math.round((1 - v.z) * 100000));
        if (s === popS) {
          // The pop-up stands beside the person (left of it when there is no room on the right), inside the office.
          const pw = pop.offsetWidth;
          const ph = pop.offsetHeight;
          let x = sx + 26;
          if (x + pw > w - 8) x = sx - 26 - pw;
          const y = clamp(sy - 24, 8, Math.max(8, h - ph - 8));
          pop.style.transform = `translate(${clamp(x, 8, Math.max(8, w - pw - 8)).toFixed(1)}px, ${y.toFixed(1)}px)`;
        }
      }
    }
    batch.sync();
    renderer.render(scene, camera);
    frames++;
  }
  raf = requestAnimationFrame(frame);

  const api = {
    // The open card's "for 3m 4s", once a second from app.js's tick (update() is not called then).
    refreshPop: () => { if (popS && !pop.hidden) fillPop(); },
    update,
    zoom,
    fit,
    follow,
    focus,
    roster,
    onRoster: (fn) => { onRosterFn = fn; },
    onFollow: (fn) => { onFollowFn = fn; },
    // Chess against an agent (see chessPanel()). play() returns false when nobody has free time.
    chess: {
      // play(id): challenge that agent (it must have free time); play(): whoever is free and likes chess.
      play: (id) => { const ok = playChess(people, list, env, last, id || null); if (ok) { closePromo(); B.over = ''; focus('chess'); } return ok; },
      move: (from, to, promo) => humanMove(env, from, to, last, promo),
      resign: () => { resignChess(env); boardEl.hidden = true; room.chess.highlight([]); },
      playing: () => !!(env.game && env.game.human),
      // A line the panel shows instead of its status for a while (the app says what the result did to the rank).
      note: (s) => { B.over = s || ''; B.sig = ''; if (s) setTimeout(() => { if (B.over === s) { B.over = ''; B.sig = ''; } }, 6000); },
    },
    onGameOver: (fn) => { onGameOverFn = fn; },
    // For the headless check (window.__cas.office()).
    state: () => ({
      desks: stations.size, labels: labels.childElementCount, frames, size, chessMoving: room.chess.moving(), batch: batch.stats(), calls: renderer.info.render.calls, triangles: renderer.info.render.triangles,
      shadowCasters: (() => { let n = 0; scene.traverse((o) => { if (o.isMesh && o.castShadow) n++; }); return n; })(),
      agents: [...stations.values()].map((s) => {
        const p = people.get(s.id) || {};
        const d = s.desk.group.position;
        return { id: s.id, type: s.type, look: s.look, persona: s.a.persona && s.a.persona.name, name: s.a.name, badge: s.a.badge, n: s.a.n || 1, x: d.x, z: d.z, state: s.a.state, at: p.at, pose: p.pose, say: p.say, to: p.to || '', talkTo: s.a.talkTo || null, prompt: (s.a.prompt || '').length, px: p.x, pz: p.z, fx: p.fx || '', seat: p.seat == null ? null : p.seat };
      }),
      pop: popS ? popS.id : null,
      spots: plan.spots,
      meeting: env.meeting,
      drama: env.drama ? { a: env.drama.a, b: env.drama.b, kind: env.drama.kind, phase: env.drama.phases[env.drama.phase].name } : null,
      game: env.game ? { white: env.game.white, black: env.game.black, human: env.game.human, tier: env.game.tier, ply: env.game.ply, side: env.game.side, status: env.game.status, board: env.game.board, thinking: !!(env.game.thinker && !env.game.thinker.done), steps: env.game.thinker ? env.game.thinker.steps : 0 } : null,
      ranks: Object.fromEntries(list.filter((a) => a.rank).map((a) => [a.id, { tier: a.rank.tier, rating: a.rank.rating }])),
      follow: cam.follow ? cam.follow.id : null,
      focus: cam.focus,
      camera: { theta: cam.theta, phi: cam.phi, radius: cam.radius, target: { x: cam.target.x, z: cam.target.z } },
    }),
    dispose() {
      cancelAnimationFrame(raf);
      for (const [type, fn] of [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp], ['wheel', onWheel], ['contextmenu', onMenu]]) host.removeEventListener(type, fn);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', onBlur);
      for (const s of stations.values()) dropStation(s);
      stations.clear();
      people.clear();
      renderer.dispose();
      host.replaceChildren();
    },
  };
  return api;
}
