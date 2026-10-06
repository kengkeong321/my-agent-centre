// The Agents view as a 3D office: one desk per agent, a box robot behind it, and an HTML label over
// its head. This ES module is the only code that touches Three.js; app.js loads it with import() the
// first time the Agents view shows a session, and hands it plain data (see update()).
import * as THREE from '../node_modules/three/build/three.module.js';

const GAP_X = 3.2; // desk to desk, side by side
const GAP_Z = 3.8; // row to row, front to back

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
    const xs = (kids.get(id) || []).filter((k) => !out.has(k)).map((k) => place(k, depth + 1));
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

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const THETA = 0.55; // default camera angle around the office
const PHI = 1.02;   // and down from straight above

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
  const token = (name, dflt) => hex(getComputedStyle(host).getPropertyValue(name).trim() || dflt);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 400);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x30343c, 1.5));
  const sun = new THREE.DirectionalLight(0xffffff, 1.9);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  scene.add(sun, sun.target);

  const BOX = new THREE.BoxGeometry(1, 1, 1);
  const mat = (color, more) => new THREE.MeshStandardMaterial({ color, roughness: 0.75, ...more });
  const M = {
    floor: mat(token('--surface-2', '#2a2d2e')),
    wall: mat(token('--surface-3', '#313131')),
    desk: mat('#8a6a4a'),
    dark: mat('#14171d', { roughness: 0.4 }),
    chair: mat('#3d4450'),
  };
  const box = (parent, m, w, h, d, x, y, z) => {
    const b = new THREE.Mesh(BOX, m);
    b.scale.set(w, h, d);
    b.position.set(x, y, z);
    b.castShadow = true;
    b.receiveShadow = true;
    parent.add(b);
    return b;
  };

  const floor = box(scene, M.floor, 1, 0.1, 1, 0, -0.05, 0);
  floor.castShadow = false;
  const backWall = box(scene, M.wall, 1, 1.7, 0.16, 0, 0.85, 0);
  const sideWall = box(scene, M.wall, 0.16, 1.7, 1, 0, 0.85, 0);
  const links = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: token('--faint', '#6e6e6e') }));
  scene.add(links);

  // One desk: the robot faces +z, its laptop and desk are in front of it. Everything that shows the
  // agent's state (floor pad, laptop, eyes, antenna tip, chest light) shares the `glow` material.
  const PAD = new THREE.CircleGeometry(1.4, 40);
  const TIP = new THREE.SphereGeometry(0.06, 12, 8);
  function makeStation(id) {
    const g = new THREE.Group();
    g.userData.id = id;
    const body = mat('#888888', { transparent: true });
    const glow = new THREE.MeshStandardMaterial({ color: '#ffffff', emissive: '#ffffff', emissiveIntensity: 0.9, roughness: 0.4 });
    const padMat = new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.22, depthWrite: false });
    const pad = new THREE.Mesh(PAD, padMat);
    pad.rotation.x = -Math.PI / 2;
    pad.position.set(0, 0.012, 0.3);
    g.add(pad);

    box(g, M.desk, 1.7, 0.07, 0.8, 0, 0.75, 0.75);
    box(g, M.desk, 0.06, 0.72, 0.74, -0.8, 0.36, 0.75);
    box(g, M.desk, 0.06, 0.72, 0.74, 0.8, 0.36, 0.75);
    box(g, M.dark, 0.5, 0.03, 0.34, 0, 0.8, 0.7);                 // laptop base
    const lid = new THREE.Group();
    lid.position.set(0, 0.81, 0.87);
    lid.rotation.x = 0.28;
    g.add(lid);
    box(lid, M.dark, 0.5, 0.33, 0.025, 0, 0.165, 0);
    box(lid, glow, 0.44, 0.27, 0.01, 0, 0.165, -0.016);           // screen, towards the robot
    box(lid, glow, 0.1, 0.1, 0.01, 0, 0.17, 0.016);               // light on the back of the lid

    box(g, M.chair, 0.5, 0.06, 0.5, 0, 0.5, -0.05);
    box(g, M.chair, 0.08, 0.5, 0.08, 0, 0.25, -0.05);
    box(g, M.chair, 0.5, 0.62, 0.06, 0, 0.84, -0.32);

    const bot = new THREE.Group();
    bot.position.z = -0.05;
    g.add(bot);
    box(bot, body, 0.46, 0.5, 0.3, 0, 0.8, 0);
    box(bot, glow, 0.16, 0.1, 0.02, 0, 0.86, 0.155);
    const head = new THREE.Group();
    head.position.y = 1.1;
    bot.add(head);
    box(head, body, 0.52, 0.4, 0.4, 0, 0.2, 0);
    box(head, M.dark, 0.4, 0.24, 0.02, 0, 0.2, 0.2);
    box(head, glow, 0.08, 0.08, 0.02, -0.1, 0.22, 0.215);
    box(head, glow, 0.08, 0.08, 0.02, 0.1, 0.22, 0.215);
    box(head, body, 0.03, 0.16, 0.03, 0, 0.48, 0);
    const tip = new THREE.Mesh(TIP, glow);
    tip.position.y = 0.6;
    head.add(tip);
    const arms = [-1, 1].map((side) => {
      const arm = new THREE.Group();
      arm.position.set(side * 0.31, 1.0, 0.04);
      box(arm, body, 0.12, 0.4, 0.12, 0, -0.2, 0);
      bot.add(arm);
      return arm;
    });

    const label = document.createElement('div');
    label.className = 'olabel';
    const part = (tag, cls, parent) => { const n = document.createElement(tag); n.className = cls; (parent || label).append(n); return n; };
    const st = part('span', 'st');
    const dt = part('span', 'dt');
    const who = part('span', 'who');
    const L = { st, dt, badge: part('b', 'badge', who), name: part('span', 'nm', who), elapsed: part('span', 'el', who), act: part('span', 'hint') };
    labels.append(label);
    const s = { id, g, body, glow, padMat, pad, bot, head, arms, label, L, a: {}, phase: Math.random() * 6.28, open: null };
    label.addEventListener('click', () => { if (s.open) s.open(); });
    scene.add(g);
    return s;
  }

  function dropStation(s) {
    scene.remove(s.g);
    s.label.remove();
    s.body.dispose();
    s.glow.dispose();
    s.padMat.dispose();
  }

  const stations = new Map();
  const text = (n, v) => { v = v == null ? '' : String(v); if (n.textContent !== v) n.textContent = v; };
  let layoutSig = null;

  // list: [{ id, parentId, badge, name, state, detail, elapsed, color, body, active, dim, asking, hint, open }]
  // color = the state's colour, body = the agent type's; open = what a click does (or null).
  function update(list) {
    const seen = new Set(list.map((a) => a.id));
    for (const [id, s] of stations) if (!seen.has(id)) { dropStation(s); stations.delete(id); }
    for (const a of list) {
      const s = stations.get(a.id) || makeStation(a.id);
      stations.set(a.id, s);
      if (s.a.body !== a.body) s.body.color.set(hex(a.body));
      if (s.a.color !== a.color) {
        const c = hex(a.color);
        s.glow.color.set(c);
        s.glow.emissive.set(c);
        s.padMat.color.set(c);
        s.label.style.setProperty('--accent', a.color);
      }
      if (s.a.body !== a.body) s.label.style.setProperty('--body', a.body);
      s.body.opacity = a.dim ? 0.5 : 1;
      s.open = a.open || null;
      text(s.L.st, a.state);
      text(s.L.dt, a.detail);
      s.L.dt.title = a.detail || '';
      text(s.L.badge, a.badge);
      text(s.L.name, a.name);
      text(s.L.elapsed, a.elapsed);
      text(s.L.act, a.hint);
      s.label.classList.toggle('ask', !!a.asking);
      s.label.classList.toggle('actionable', !!a.open);
      s.label.classList.toggle('dim', !!a.dim);
      s.a = a;
    }
    const sig = list.map((a) => `${a.id}>${a.parentId}`).join('|');
    if (sig !== layoutSig) { layoutSig = sig; relayout(list); }
  }

  // The room follows the team: desks to their slots, floor and walls around them, lines parent → child.
  const room = { cx: 0, cz: 0, w: 6, d: 6 };
  function relayout(list) {
    const slots = deskSlots(list);
    const pts = [];
    let x0 = 0, x1 = 0, z0 = 0, z1 = 0;
    for (const [id, p] of slots) {
      stations.get(id).g.position.set(p.x, 0, p.z);
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); z0 = Math.min(z0, p.z); z1 = Math.max(z1, p.z);
    }
    for (const a of list) {
      const p = slots.get(a.id);
      const q = a.parentId != null && a.parentId !== a.id ? slots.get(a.parentId) : null;
      if (p && q) pts.push(q.x, 0.02, q.z + 0.3, p.x, 0.02, p.z + 0.3);
    }
    links.geometry.dispose();
    links.geometry = new THREE.BufferGeometry();
    links.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    room.cx = (x0 + x1) / 2;
    room.cz = (z0 + z1) / 2 + 0.3;
    room.w = x1 - x0 + 4.4;
    room.d = z1 - z0 + 4.4;
    floor.scale.set(room.w, 0.1, room.d);
    floor.position.set(room.cx, -0.05, room.cz);
    backWall.scale.x = room.w;
    backWall.position.set(room.cx, 0.85, room.cz - room.d / 2);
    sideWall.scale.z = room.d;
    sideWall.position.set(room.cx - room.w / 2, 0.85, room.cz);
    const r = Math.max(room.w, room.d) / 2 + 2;
    sun.target.position.set(room.cx, 0, room.cz);
    sun.position.set(room.cx + 7, 14, room.cz + 9);
    Object.assign(sun.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 1, far: 60 });
    sun.shadow.camera.updateProjectionMatrix();
    if (!cam.touched) fit();
  }

  // ───── Camera: drag turns, Shift+drag (or right / middle drag) moves, wheel zooms ─────
  const cam = { theta: THETA, phi: PHI, radius: 9, target: new THREE.Vector3(0, 0.9, 0), touched: false };
  function fit() {
    cam.theta = THETA;
    cam.phi = PHI;
    cam.target.set(room.cx, 0.9, room.cz);
    const aspect = host.clientWidth && host.clientHeight ? host.clientWidth / host.clientHeight : 1.4;
    cam.radius = clamp(Math.max(room.d * 1.3, (room.w * 1.3) / aspect, 9), 4, 120);
    cam.touched = false;
  }
  function zoom(dir) {
    if (dir === 'reset') { fit(); return; }
    cam.radius = clamp(cam.radius * (dir === 'in' ? 0.85 : 1 / 0.85), 3, 120);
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
    for (const hit of ray.intersectObjects([...stations.values()].map((s) => s.bot), true)) {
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
    const s = agentAt(e); // a press that did not move is a click on whatever robot is under it
    if (s && s.open) s.open();
  };
  const onWheel = (e) => {
    e.preventDefault();
    cam.radius = clamp(cam.radius * Math.exp(e.deltaY * (e.deltaMode === 1 ? 16 : 1) * 0.0012), 3, 120);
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
    placeCamera();
    camera.updateMatrixWorld();
    for (const s of stations.values()) {
      const a = s.a;
      const k = t + s.phase;
      s.bot.position.y = a.dim ? 0 : Math.sin(k * (a.active ? 5 : 1.5)) * (a.active ? 0.025 : 0.012);
      s.head.rotation.x = a.dim ? 0.3 : 0;
      s.head.rotation.y = a.active ? Math.sin(k * 0.8) * 0.18 : 0;
      s.arms.forEach((arm, i) => { arm.rotation.x = a.dim ? -0.15 : a.active ? -1.05 + Math.sin(k * 14 + i * Math.PI) * 0.12 : -0.9; });
      const pulse = a.asking ? 0.5 + 0.5 * Math.sin(t * 5) : 0;
      s.padMat.opacity = a.asking ? 0.3 + 0.4 * pulse : a.dim ? 0.12 : 0.22;
      s.pad.scale.setScalar(1 + 0.12 * pulse);
      s.glow.emissiveIntensity = a.dim ? 0.35 : 0.9;
      // The label sits over the robot's head; one behind the camera is hidden.
      // and one far away is drawn smaller, so a big team's labels do not bury the back rows.
      v.set(s.g.position.x, 1.9, s.g.position.z - 0.05);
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
      agents: [...stations.values()].map((s) => ({ id: s.id, x: s.g.position.x, z: s.g.position.z, state: s.a.state })),
      camera: { theta: cam.theta, phi: cam.phi, radius: cam.radius },
    }),
    dispose() {
      cancelAnimationFrame(raf);
      for (const [type, fn] of [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp], ['wheel', onWheel], ['contextmenu', onMenu]]) host.removeEventListener(type, fn);
      for (const s of stations.values()) dropStation(s);
      stations.clear();
      renderer.dispose();
      host.replaceChildren();
    },
  };
}
