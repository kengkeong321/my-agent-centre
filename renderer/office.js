// The Agents view as a 3D office: a desk per agent, a blocky person who works, walks and sleeps
// according to the agent's real state, and an HTML label over its head. app.js loads this ES module
// with import() the first time the Agents view shows a session, and hands it plain data (see update()).
// The furniture and the people are built in office-room.js; what the people do is office-life.js.
import * as THREE from '../node_modules/three/build/three.module.js';
import { layout, tick } from './office-life.js';
import { makeRoom, makeDesk, makePerson, applyPose } from './office-room.js';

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

// Every defined agent keeps a desk: a running agent of that type sits at it, otherwise the desk's
// owner is asleep on it (idle). list = the session's agents (each with `type`), defs = [{ type,
// badge, body, color }]. Order is the lead, then one seat per definition, then agents of any other
// type, so a desk does not move when its agent starts or finishes.
export function seat(list, defs) {
  const main = list.filter((a) => a.id === 'main');
  const rest = list.filter((a) => a.id !== 'main');
  const types = new Set(defs.map((d) => d.type));
  const out = [...main];
  for (const d of defs) {
    const live = rest.filter((a) => a.type === d.type);
    if (live.length) out.push(...live);
    else out.push({ id: `desk:${d.type}`, parentId: main.length ? 'main' : null, type: d.type, kind: 'idle', idle: true, badge: d.badge, name: '', state: 'Idle', detail: '', elapsed: '', color: d.color, body: d.body, active: false, dim: true, asking: false, hint: '', open: null });
  }
  out.push(...rest.filter((a) => !types.has(a.type)));
  return out;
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
  const RING = new THREE.RingGeometry(0.42, 0.56, 32);
  function makeStation(id) {
    const desk = makeDesk();
    const rig = makePerson(id);
    rig.group.userData.id = id;
    const ringMat = new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0, depthWrite: false });
    const ring = new THREE.Mesh(RING, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.03;
    rig.group.add(ring);
    scene.add(desk.group, rig.group);

    const label = document.createElement('div');
    label.className = 'olabel';
    const part = (tag, cls, parent) => { const n = document.createElement(tag); n.className = cls; (parent || label).append(n); return n; };
    const say = part('span', 'say');
    const st = part('span', 'st');
    const dt = part('span', 'dt');
    const who = part('span', 'who');
    const L = { say, st, dt, badge: part('b', 'badge', who), name: part('span', 'nm', who), elapsed: part('span', 'el', who), hint: part('span', 'hint') };
    labels.append(label);
    const s = { id, desk, rig, ring, ringMat, label, L, a: {}, open: null };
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
  function update(live, defs = []) {
    list = seat(live, defs);
    const seen = new Set(list.map((a) => a.id));
    for (const [id, s] of stations) if (!seen.has(id)) { dropStation(s); stations.delete(id); }
    for (const a of list) {
      const s = stations.get(a.id) || makeStation(a.id);
      stations.set(a.id, s);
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
      s.desk.glow.emissiveIntensity = a.idle ? 0.08 : 0.9; // a sleeper's screen is off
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
    slots = deskSlots(list);
    plan = layout(slots);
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
      applyPose(s.rig, p.pose, t, dt);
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
        return { id: s.id, x: d.x, z: d.z, state: s.a.state, at: p.at, pose: p.pose, say: p.say, px: p.x, pz: p.z };
      }),
      spots: plan.spots,
      camera: { theta: cam.theta, phi: cam.phi, radius: cam.radius },
    }),
    dispose() {
      cancelAnimationFrame(raf);
      for (const [type, fn] of [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp], ['wheel', onWheel], ['contextmenu', onMenu]]) host.removeEventListener(type, fn);
      for (const s of stations.values()) dropStation(s);
      stations.clear();
      people.clear();
      renderer.dispose();
      host.replaceChildren();
    },
  };
}
