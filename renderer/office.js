// The Agents view as a 3D office: a desk per agent (the lead in its own glass-walled room), a blocky
// person with its own look and personality who works and walks according to the agent's real state
// and has free time while not called, and an HTML label over its head. app.js loads this ES module
// with import() the first time the Agents view shows a session, and hands it plain data (see update()).
// The furniture and the people are built in office-room.js; what the people do is office-life.js.
import * as THREE from '../node_modules/three/build/three.module.js';
import { layout, tick, personaFor, pick } from './office-life.js';
import { makeRoom, makeDesk, makeCeoDesk, makePerson, applyPose, LOOKS, CEO_LOOK } from './office-room.js';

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

// Agent types whose runs share one desk and one person, however many run at once.
export const MERGED = new Set(['Explore']);
const urgency = (a) => (a.asking ? 3 : a.active ? 2 : a.dim ? 0 : 1);
function mergeRuns(type, runs, parentId) {
  let top = runs[0];
  for (const r of runs) if (urgency(r) >= urgency(top)) top = r; // ties: the newest run
  return { ...top, id: `desk:${type}`, parentId, runs: runs.length, name: runs.length > 1 ? `${type} ×${runs.length}` : top.name };
}

// Every defined agent keeps a desk: a running agent of that type sits at it, otherwise the desk's
// owner has free time (idle). list = the session's agents (each with `type`), defs = [{ type,
// badge, body, color }]. Order is the lead, then one seat per definition, then agents of any other
// type, so a desk does not move when its agent starts or finishes. A MERGED type's runs sit as one
// agent, `desk:<type>`, showing the run that most needs attention.
export function seat(list, defs) {
  const main = list.filter((a) => a.id === 'main');
  const rest = list.filter((a) => a.id !== 'main');
  const lead = main.length ? 'main' : null;
  const types = new Set(defs.map((d) => d.type));
  const merged = new Map(); // a merged run's id → its shared desk's id
  for (const a of rest) if (MERGED.has(a.type)) merged.set(a.id, `desk:${a.type}`);
  const out = [...main];
  const place = (type, live) => { if (MERGED.has(type)) out.push(mergeRuns(type, live, lead)); else out.push(...live); };
  for (const d of defs) {
    const live = rest.filter((a) => a.type === d.type);
    if (live.length) place(d.type, live);
    else out.push({ id: `desk:${d.type}`, parentId: lead, type: d.type, kind: 'idle', idle: true, badge: d.badge, name: '', state: 'Idle', detail: '', elapsed: '', color: d.color, body: d.body, active: false, dim: true, asking: false, hint: '', open: null });
  }
  const others = rest.filter((a) => !types.has(a.type));
  for (const a of others) if (!MERGED.has(a.type)) out.push(a);
  for (const type of new Set(others.filter((a) => MERGED.has(a.type)).map((a) => a.type))) place(type, others.filter((a) => a.type === type));
  return merged.size ? out.map((a) => (merged.has(a.parentId) ? { ...a, parentId: merged.get(a.parentId) } : a)) : out;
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
  host.replaceChildren(canvas, labels);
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

  // One agent: its desk (fixed), its person (walks), a ring for "needs you", and its label.
  // look: 'ceo' or an index into LOOKS.
  const RING = new THREE.RingGeometry(0.42, 0.56, 32);
  const lookOf = (look) => (look === 'ceo' ? CEO_LOOK : LOOKS[look]);
  function dress(s, look) {
    if (s.rig) { scene.remove(s.rig.group); s.rig.group.remove(s.ring); s.rig.shirt.dispose(); }
    s.rig = makePerson(lookOf(look), s.id);
    s.rig.group.userData.id = s.id;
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

    const label = document.createElement('div');
    label.className = 'olabel';
    const part = (tag, cls, parent) => { const n = document.createElement(tag); n.className = cls; (parent || label).append(n); return n; };
    const say = part('span', 'say');
    const st = part('span', 'st');
    const dt = part('span', 'dt');
    const who = part('span', 'who');
    const L = { say, st, dt, badge: part('b', 'badge', who), name: part('span', 'nm', who), elapsed: part('span', 'el', who), hint: part('span', 'hint') };
    labels.append(label);
    const s = { id, desk, rig: null, ring, ringMat, label, L, a: {}, open: null, type: null, look: null };
    dress(s, look);
    label.addEventListener('click', () => { if (s.open) s.open(); });
    return s;
  }

  function dropStation(s) {
    scene.remove(s.desk.group, s.rig.group);
    s.label.remove();
    s.desk.glow.dispose();
    s.rig.shirt.dispose();
    s.ringMat.dispose();
  }

  const stations = new Map();
  const people = new Map(); // office-life.js keeps each person's position and goal here
  const text = (n, v) => { v = v == null ? '' : String(v); if (n.textContent !== v) n.textContent = v; };
  let list = [];
  let slots = new Map();
  let plan = layout(slots);
  let layoutSig = null;

  // live: [{ id, parentId, type, kind, badge, name, state, detail, elapsed, color, body, active, dim, asking, hint, open }]
  // kind = the state's key (where the person goes), state = its label, color = the state's colour,
  // body = the agent type's (the shirt); open = what a click does (or null).
  // defs = the defined agent types, each of which keeps a desk even while nothing runs (see seat()).
  // Looks and personalities follow the type's place in defs, so no two defined agents share one.
  function update(live, defs = []) {
    const order = new Map(defs.map((d, i) => [d.type, i]));
    list = seat(live, defs).map((a) => {
      const persona = personaFor(a.type || a.id, order.get(a.type), a.id === 'main');
      // A free desk's label says whose desk it is: the personality, since nothing runs there.
      return { ...a, persona, detail: a.idle && !a.detail ? `${persona.name} · ${persona.blurb}` : a.detail };
    });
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
        s.label.style.setProperty('--body', a.body);
      }
      if (s.a.color !== a.color) {
        const c = hex(a.color);
        s.desk.glow.color.set(c);
        s.desk.glow.emissive.set(c);
        s.ringMat.color.set(c);
        s.label.style.setProperty('--accent', a.color);
      }
      s.desk.glow.emissiveIntensity = a.idle ? 0.08 : 0.9; // a free desk's screen is off
      s.open = a.open || null;
      text(s.L.st, a.state);
      text(s.L.dt, a.detail);
      s.L.dt.title = a.detail || '';
      text(s.L.badge, a.badge);
      text(s.L.name, a.name);
      text(s.L.elapsed, a.elapsed);
      text(s.L.hint, a.hint);
      s.label.classList.toggle('ask', !!a.asking);
      s.label.classList.toggle('actionable', !!a.open);
      s.label.classList.toggle('dim', !!a.dim);
      s.a = a;
    }
    const sig = list.map((a) => `${a.id}>${a.parentId}`).join('|');
    if (sig !== layoutSig) { layoutSig = sig; relayout(); }
  }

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
    if (!cam.touched) fit();
  }

  // ───── Camera: drag turns, Shift+drag (or right / middle drag) moves, wheel zooms ─────
  const cam = { theta: THETA, phi: PHI, radius: 9, target: new THREE.Vector3(0, 0.9, 0), touched: false };
  function fit() {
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
    if (e.target.closest('.olabel')) return;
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
      const k = cam.radius * 0.0016;
      cam.target.x += (-Math.cos(cam.theta) * dx - Math.sin(cam.theta) * dy) * k;
      cam.target.z += (Math.sin(cam.theta) * dx - Math.cos(cam.theta) * dy) * k;
    } else {
      cam.theta -= dx * 0.006;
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
    if (s && s.open) s.open();
  };
  const onWheel = (e) => {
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
    if (!MOVE_KEYS.has(k)) return;
    if (e.type === 'keyup') { keys.delete(k); return; }
    if (e.ctrlKey || e.altKey || e.metaKey || typing(document.activeElement) || !host.isConnected || !host.clientWidth) return;
    keys.add(k);
    e.preventDefault();
  };
  const onBlur = () => keys.clear();
  function steer(dt) {
    if (!keys.size) return;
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

  // ───── Frame loop ─────
  let size = '';
  let frames = 0;
  let raf = 0;
  let last = 0;
  const v = new THREE.Vector3();
  function frame(ms) {
    raf = requestAnimationFrame(frame);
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
    placeCamera();
    camera.updateMatrixWorld();
    tick(people, list, slots, plan, dt, t);
    room.animate(t);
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
      text(s.L.say, p.say);
      // The label sits over the person's head; one behind the camera is hidden, and one far away
      // is drawn smaller, so a big team's labels do not bury the back rows.
      g.updateMatrixWorld(true);
      s.rig.head.getWorldPosition(v);
      v.y += 0.5;
      const far = clamp(11 / camera.position.distanceTo(v), 0.6, 1);
      v.project(camera);
      const on = v.z < 1 && Math.abs(v.x) < 1.3 && Math.abs(v.y) < 1.3;
      s.label.hidden = !on;
      if (on) {
        s.label.style.transform = `translate(-50%, -100%) translate(${((v.x + 1) / 2 * w).toFixed(1)}px, ${((1 - v.y) / 2 * h).toFixed(1)}px) scale(${far.toFixed(3)})`;
        s.label.style.zIndex = String(Math.round((1 - v.z) * 100000));
      }
    }
    renderer.render(scene, camera);
    frames++;
  }
  raf = requestAnimationFrame(frame);

  return {
    update,
    zoom,
    fit,
    // For the headless check (window.__cas.office()).
    state: () => ({
      desks: stations.size, labels: labels.childElementCount, frames, size,
      agents: [...stations.values()].map((s) => {
        const p = people.get(s.id) || {};
        const d = s.desk.group.position;
        return { id: s.id, type: s.type, look: s.look, persona: s.a.persona && s.a.persona.name, name: s.a.name, x: d.x, z: d.z, state: s.a.state, at: p.at, pose: p.pose, say: p.say, px: p.x, pz: p.z };
      }),
      spots: plan.spots,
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
}
