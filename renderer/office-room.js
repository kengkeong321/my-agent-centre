// Everything in the 3D office that is made of boxes: the room, the furniture and the people.
// Plain colours only (no textures), so the page's CSP needs nothing new. office.js places these;
// office-life.js decides where the people go and which pose they hold.
import * as THREE from '../node_modules/three/build/three.module.js';

const BOX = new THREE.BoxGeometry(1, 1, 1);
const CYL = new THREE.CylinderGeometry(0.5, 0.5, 1, 18);
const BALL = new THREE.SphereGeometry(0.5, 12, 8);
const mat = (color, more) => new THREE.MeshStandardMaterial({ color, roughness: 0.85, ...more });
const lit = (color, k = 0.9) => new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: k, roughness: 0.4 });

function part(geo, parent, m, w, h, d, x, y, z) {
  const b = new THREE.Mesh(geo, m);
  b.scale.set(w, h, d);
  b.position.set(x, y, z);
  b.castShadow = true;
  b.receiveShadow = true;
  parent.add(b);
  return b;
}
const box = (...a) => part(BOX, ...a);
const cyl = (...a) => part(CYL, ...a);
const ball = (...a) => part(BALL, ...a);
const group = (parent, x = 0, y = 0, z = 0) => { const g = new THREE.Group(); g.position.set(x, y, z); parent.add(g); return g; };

const M = {
  floor: mat('#cfc8b8'), rug: mat('#5f7088'), wall: mat('#e9e4d8'), trim: mat('#8d8676'),
  wood: mat('#c79a68'), woodDark: mat('#8a623c'), dark: mat('#1c2027', { roughness: 0.45 }), metal: mat('#9aa3ad', { roughness: 0.5 }),
  white: mat('#f4f2ec'), chair: mat('#39414d'), pot: mat('#b5674a'), leaf: mat('#3f8f4e'), leaf2: mat('#56a862'),
  glass: lit('#bfe3ff', 0.55), water: mat('#7cc4f0', { transparent: true, opacity: 0.75 }), paper: mat('#fffdf5'),
  red: mat('#d9534f'), blue: mat('#3f7fd1'), green: mat('#4caf6a'), yellow: mat('#e3b23c'), purple: mat('#8e5bd0'),
  ledA: lit('#35e07a', 1), ledB: lit('#ffb020', 1), shoe: mat('#2a2d33'),
  exec: mat('#5a3a22'), execTop: mat('#6e4729'), leather: mat('#2b2422', { roughness: 0.6 }), carpet: mat('#4b5a6e'),
  sofa: mat('#6b8f9c'), sofa2: mat('#a8705a'), cushion: mat('#e8dcc4'), lamp: lit('#ffe8b0', 0.7), brass: mat('#c8a55a', { roughness: 0.35 }),
  pane: new THREE.MeshStandardMaterial({ color: '#d6ecff', transparent: true, opacity: 0.16, roughness: 0.05, depthWrite: false }),
  can: mat('#3fa66b'), phone: mat('#15171b', { roughness: 0.3 }), suit: mat('#26304a'), tie: mat('#b83a3a'),
};
const BOOKS = [M.red, M.blue, M.green, M.yellow, M.purple, M.white, M.woodDark];
const SKIN = ['#f1c9a5', '#e0ac84', '#c68a5f', '#8d5a3b', '#f6d7bd'].map((c) => mat(c));
const HAIR = ['#2b1d14', '#4a3423', '#111111', '#7a4a21', '#c9a25c', '#8a8a8a'].map((c) => mat(c));
const PANTS = ['#2f3b52', '#3a3a3a', '#4b4033', '#28324a', '#55504a'].map((c) => mat(c));

// ───── Furniture ─────
// A desk with its chair. The person sits at z = -0.05 facing +z; `glow` (the screen and the busy
// light on top of the monitor) takes the agent's state colour.
export function makeDesk() {
  const g = new THREE.Group();
  const glow = lit('#ffffff');
  box(g, M.wood, 1.7, 0.06, 0.8, 0, 0.75, 0.75);
  box(g, M.woodDark, 0.06, 0.72, 0.74, -0.8, 0.36, 0.75);
  box(g, M.woodDark, 0.06, 0.72, 0.74, 0.8, 0.36, 0.75);
  box(g, M.woodDark, 1.54, 0.4, 0.04, 0, 0.52, 1.1);          // modesty panel
  box(g, M.dark, 0.26, 0.02, 0.18, 0, 0.79, 0.98);            // monitor foot
  box(g, M.dark, 0.05, 0.2, 0.05, 0, 0.89, 1.0);
  box(g, M.dark, 0.64, 0.4, 0.04, 0, 1.13, 1.0);
  box(g, glow, 0.58, 0.34, 0.01, 0, 1.13, 0.977);             // screen, towards the chair
  box(g, glow, 0.22, 0.035, 0.05, 0, 1.35, 1.0);              // busy light, seen from every side
  box(g, M.dark, 0.4, 0.02, 0.14, 0, 0.79, 0.58);             // keyboard
  box(g, M.dark, 0.06, 0.02, 0.09, 0.3, 0.79, 0.58);          // mouse
  cyl(g, M.white, 0.08, 0.09, 0.08, -0.6, 0.825, 0.7);        // mug
  box(g, M.paper, 0.22, 0.01, 0.3, 0.58, 0.785, 0.72);        // notes
  box(g, M.chair, 0.46, 0.06, 0.46, 0, 0.4, -0.05);
  box(g, M.chair, 0.46, 0.5, 0.05, 0, 0.72, -0.3);
  cyl(g, M.metal, 0.06, 0.34, 0.06, 0, 0.2, -0.05);
  cyl(g, M.dark, 0.5, 0.04, 0.5, 0, 0.03, -0.05);
  return { group: g, glow };
}

// The lead's desk, same convention (the person sits at z = -0.05 facing +z): wider, darker, two
// monitors, a nameplate, a lamp and a tall leather chair with arms.
export function makeCeoDesk() {
  const g = new THREE.Group();
  const glow = lit('#ffffff');
  box(g, M.execTop, 2.2, 0.07, 0.9, 0, 0.76, 0.8);
  box(g, M.exec, 0.5, 0.72, 0.84, -0.82, 0.36, 0.8);          // drawer pedestals
  box(g, M.exec, 0.5, 0.72, 0.84, 0.82, 0.36, 0.8);
  box(g, M.exec, 1.2, 0.5, 0.04, 0, 0.48, 1.2);               // front panel
  for (const x of [-0.82, 0.82]) for (let i = 0; i < 3; i++) box(g, M.brass, 0.14, 0.02, 0.01, x, 0.18 + i * 0.22, 0.375);
  for (const x of [-0.36, 0.36]) {                            // two monitors, angled in a little
    const m = group(g, x, 0, 1.02);
    m.rotation.y = x < 0 ? 0.18 : -0.18;
    box(m, M.dark, 0.24, 0.02, 0.16, 0, 0.805, 0);
    box(m, M.dark, 0.05, 0.2, 0.05, 0, 0.9, 0.01);
    box(m, M.dark, 0.6, 0.38, 0.04, 0, 1.15, 0.01);
    box(m, glow, 0.54, 0.32, 0.01, 0, 1.15, -0.012);
  }
  box(g, glow, 0.22, 0.035, 0.05, 0, 1.4, 1.03);              // busy light
  box(g, M.dark, 0.44, 0.02, 0.15, 0, 0.805, 0.6);            // keyboard
  box(g, M.brass, 0.34, 0.07, 0.03, 0.6, 0.83, 0.5);          // nameplate
  box(g, M.dark, 0.3, 0.05, 0.02, 0.6, 0.835, 0.488);
  cyl(g, M.brass, 0.14, 0.03, 0.14, -0.85, 0.81, 0.95);       // lamp
  cyl(g, M.brass, 0.025, 0.36, 0.025, -0.85, 0.99, 0.95);
  cyl(g, M.lamp, 0.22, 0.14, 0.22, -0.85, 1.2, 0.95);
  cyl(g, M.white, 0.08, 0.09, 0.08, 0.95, 0.84, 0.75);        // mug
  box(g, M.leather, 0.56, 0.1, 0.54, 0, 0.42, -0.05);         // chair
  box(g, M.leather, 0.56, 0.8, 0.08, 0, 0.88, -0.33);
  for (const x of [-0.3, 0.3]) box(g, M.leather, 0.06, 0.06, 0.4, x, 0.62, -0.05);
  cyl(g, M.metal, 0.07, 0.34, 0.07, 0, 0.2, -0.05);
  cyl(g, M.dark, 0.56, 0.04, 0.56, 0, 0.03, -0.05);
  return { group: g, glow };
}

// A sofa standing on the floor at its origin, its seat facing +z (backrest along z = 0…0.22).
// Someone sitting on it sits at z ≈ 0.5.
function sofa(parent, w, m) {
  const g = group(parent);
  box(g, m, w, 0.26, 0.9, 0, 0.2, 0.45);
  box(g, m, w, 0.62, 0.22, 0, 0.53, 0.11);
  for (const x of [-(w / 2) + 0.09, w / 2 - 0.09]) box(g, m, 0.18, 0.5, 0.9, x, 0.3, 0.45);
  for (let i = 0; i < 3; i++) box(g, M.cushion, (w - 0.4) / 3 - 0.04, 0.1, 0.62, -(w - 0.4) / 3 + i * ((w - 0.4) / 3), 0.38, 0.52);
  return g;
}

function plant(parent, x, z, s = 1) {
  const g = group(parent, x, 0, z);
  g.scale.setScalar(s);
  cyl(g, M.pot, 0.34, 0.36, 0.34, 0, 0.18, 0);
  ball(g, M.leaf, 0.55, 0.6, 0.55, 0, 0.72, 0);
  ball(g, M.leaf2, 0.4, 0.5, 0.4, 0.14, 1.0, 0.06);
  ball(g, M.leaf, 0.34, 0.4, 0.34, -0.14, 0.95, -0.08);
  return g;
}

// Each of these faces +z (its back is on the wall behind it) and stands on the floor at its origin.
function whiteboard(parent) {
  const g = group(parent);
  box(g, M.metal, 2.3, 1.2, 0.04, 0, 1.4, 0.03);
  box(g, M.white, 2.2, 1.1, 0.02, 0, 1.4, 0.055);
  box(g, M.metal, 2.2, 0.04, 0.1, 0, 0.82, 0.09);
  [[M.blue, -0.7, 1.7, 0.7], [M.red, -0.5, 1.5, 1.1], [M.green, -0.75, 1.3, 0.6], [M.blue, 0.5, 1.6, 0.5], [M.dark, 0.6, 1.25, 0.7]]
    .forEach(([m, x, y, w]) => box(g, m, w, 0.03, 0.005, x, y, 0.07));
  box(g, M.yellow, 0.22, 0.22, 0.005, 0.85, 1.72, 0.07); // sticky notes
  box(g, M.red, 0.22, 0.22, 0.005, 0.6, 1.1, 0.07);
  return g;
}

function bookshelf(parent) {
  const g = group(parent);
  box(g, M.woodDark, 1.6, 1.9, 0.04, 0, 0.95, 0.02);
  for (const x of [-0.78, 0.78]) box(g, M.woodDark, 0.04, 1.9, 0.36, x, 0.95, 0.2);
  for (let i = 0; i < 5; i++) {
    const y = 0.04 + i * 0.46;
    box(g, M.woodDark, 1.56, 0.04, 0.36, 0, y, 0.2);
    if (i === 4) break;
    let x = -0.72;
    for (let b = 0; x < 0.62; b++) {
      const w = 0.06 + ((i * 7 + b * 3) % 4) * 0.02;
      const h = 0.28 + ((i + b * 5) % 4) * 0.035;
      if ((i + b) % 6 !== 5) box(g, BOOKS[(i * 3 + b) % BOOKS.length], w, h, 0.24, x + w / 2, y + 0.02 + h / 2, 0.2);
      x += w + 0.012;
    }
  }
  return g;
}

function cabinets(parent) {
  const g = group(parent);
  for (const x of [-0.27, 0.27]) {
    box(g, M.metal, 0.5, 1.25, 0.6, x, 0.625, 0.3);
    for (let i = 0; i < 3; i++) {
      box(g, M.dark, 0.44, 0.012, 0.005, x, 0.2 + i * 0.41, 0.605);
      box(g, M.dark, 0.14, 0.03, 0.02, x, 0.45 + i * 0.41 - 0.05, 0.61);
    }
  }
  box(g, M.paper, 0.3, 0.06, 0.24, -0.25, 1.28, 0.3);
  return g;
}

function rack(parent) {
  const g = group(parent);
  box(g, M.dark, 0.8, 2.0, 0.8, 0, 1.0, 0.4);
  for (let i = 0; i < 8; i++) {
    box(g, M.metal, 0.68, 0.16, 0.01, 0, 0.3 + i * 0.22, 0.806);
    for (let k = 0; k < 4; k++) box(g, (i + k) % 3 ? M.ledA : M.ledB, 0.03, 0.03, 0.01, -0.26 + k * 0.07, 0.3 + i * 0.22, 0.812);
  }
  return g;
}

function coffee(parent) {
  const g = group(parent);
  box(g, M.white, 1.7, 0.86, 0.6, 0, 0.43, 0.3);
  box(g, M.woodDark, 1.76, 0.05, 0.66, 0, 0.885, 0.3);
  box(g, M.dark, 0.34, 0.42, 0.32, -0.5, 1.12, 0.26);        // coffee machine
  box(g, M.red, 0.3, 0.06, 0.01, -0.5, 1.26, 0.425);
  box(g, M.metal, 0.2, 0.02, 0.16, -0.5, 0.92, 0.45);
  [M.white, M.blue, M.yellow].forEach((m, i) => cyl(g, m, 0.08, 0.09, 0.08, -0.05 + i * 0.14, 0.955, 0.38));
  box(g, M.white, 0.34, 1.0, 0.34, 1.25, 0.5, 0.26);         // water cooler, beside the counter
  cyl(g, M.water, 0.28, 0.42, 0.28, 1.25, 1.21, 0.26);
  box(g, M.blue, 0.06, 0.05, 0.04, 1.2, 0.8, 0.45);
  box(g, M.red, 0.06, 0.05, 0.04, 1.3, 0.8, 0.45);
  return g;
}

// The room: floor, rug, the back and left walls (the front and right stay open for the camera),
// windows, and the amenities at the spots office-life.js's layout() gives. resize(L) follows the team.
export function makeRoom(scene) {
  const g = group(scene);
  const floor = box(g, M.floor, 1, 0.1, 1, 0, -0.05, 0);
  floor.castShadow = false;
  const rug = box(g, M.rug, 1, 0.02, 1, 0, 0.01, 0);
  rug.castShadow = false;
  const back = box(g, M.wall, 1, 2.6, 0.16, 0, 1.3, 0);
  const left = box(g, M.wall, 0.16, 2.6, 1, 0, 1.3, 0);
  const tiles = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: '#b3ac9c' }));
  g.add(tiles);
  const dyn = group(g); // windows and skirting, rebuilt to fit the walls
  const things = { board: whiteboard(g), shelf: bookshelf(g), files: cabinets(g), rack: rack(g), coffee: coffee(g) };
  things.files.rotation.y = Math.PI / 2;
  things.rack.rotation.y = Math.PI / 2;
  things.coffee.rotation.y = -Math.PI / 2;
  const door = box(g, M.woodDark, 0.06, 2.05, 0.95, 0, 1.025, 0);
  const knob = ball(g, M.metal, 0.07, 0.07, 0.07, 0, 1.0, 0);
  const clock = group(g);
  cyl(clock, M.white, 0.44, 0.04, 0.44, 0, 0, 0).rotation.x = Math.PI / 2;
  box(clock, M.dark, 0.02, 0.15, 0.01, 0, 0.06, 0.026);
  box(clock, M.dark, 0.11, 0.02, 0.01, 0.05, 0, 0.026);
  const plants = [plant(g, 0, 0), plant(g, 0, 0, 0.8), plant(g, 0, 0, 1.15)];

  // The lounge in front of the desks: a sofa facing the team, a side table with a lamp, a rug.
  const lounge = group(g);
  const lrug = box(lounge, M.sofa2, 3.2, 0.02, 1.6, 0, 0.012, 0);
  lrug.castShadow = false;
  const lsofa = sofa(lounge, 2.0, M.sofa);
  lsofa.rotation.y = Math.PI;
  lsofa.position.set(0, 0, 0.5);
  box(lounge, M.wood, 0.5, 0.05, 0.5, -1.35, 0.5, 0);
  cyl(lounge, M.woodDark, 0.06, 0.48, 0.06, -1.35, 0.25, 0);
  cyl(lounge, M.brass, 0.03, 0.4, 0.03, -1.35, 0.72, 0.08);
  cyl(lounge, M.lamp, 0.24, 0.18, 0.24, -1.35, 0.98, 0.08);

  // The lead's room: carpet, a glass wall with a door gap towards the floor, a bookshelf and a sofa.
  const ceo = group(g);
  const carpet = box(ceo, M.carpet, 1, 0.02, 1, 0, 0.012, 0);
  carpet.castShadow = false;
  const glass = group(ceo); // rebuilt to fit, like dyn
  const ceoShelf = bookshelf(ceo);
  const ceoSofa = sofa(ceo, 1.8, M.leather);
  const ceoPlant = plant(ceo, 0, 0, 1.1);

  function resize(L) {
    const r = L.room;
    const w = r.x1 - r.x0;
    const d = r.z1 - r.z0;
    const cx = (r.x0 + r.x1) / 2;
    const cz = (r.z0 + r.z1) / 2;
    floor.scale.set(w, 0.1, d);
    floor.position.set(cx, -0.05, cz);
    rug.scale.set(L.xR - L.xL - 1.2, 0.02, L.zF - L.zB - 0.6);
    rug.position.set((L.xL + L.xR) / 2, 0.01, (L.zB + L.zF) / 2 - 0.2);
    back.scale.x = w;
    back.position.set(cx, 1.3, r.z0 - 0.08);
    left.scale.z = d;
    left.position.set(r.x0 - 0.08, 1.3, cz);
    const pts = [];
    for (let x = Math.ceil(r.x0); x < r.x1; x++) pts.push(x, 0.003, r.z0, x, 0.003, r.z1);
    for (let z = Math.ceil(r.z0); z < r.z1; z++) pts.push(r.x0, 0.003, z, r.x1, 0.003, z);
    tiles.geometry.dispose();
    tiles.geometry = new THREE.BufferGeometry();
    tiles.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));

    dyn.clear(); // shared geometry and materials: nothing to dispose
    box(dyn, M.trim, w, 0.1, 0.03, cx, 0.05, r.z0 + 0.015);
    box(dyn, M.trim, 0.03, 0.1, d, r.x0 + 0.015, 0.05, cz);
    for (let x = r.x0 + 1.1; x + 1.3 < r.x1; x += 1.9) {      // a band of high windows on the back wall
      box(dyn, M.trim, 1.5, 0.5, 0.03, x + 0.65, 2.22, r.z0 + 0.015);
      box(dyn, M.glass, 1.4, 0.4, 0.03, x + 0.65, 2.22, r.z0 + 0.03);
    }
    const s = L.spots;
    things.board.position.set(s.board.x, 0, r.z0);
    things.shelf.position.set(s.shelf.x, 0, r.z0);
    things.files.position.set(r.x0, 0, s.files.z);
    things.rack.position.set(r.x0, 0, s.rack.z);
    things.coffee.position.set(L.xR + 1.9, 0, s.coffee.z + 0.3);
    const doorZ = (s.files.z + s.rack.z) / 2 + 0.1;
    const roomy = s.rack.z - s.files.z > 3.2;                 // a short wall has no room for a door
    door.visible = roomy;
    knob.visible = roomy;
    door.position.set(r.x0 + 0.03, 1.025, doorZ);
    knob.position.set(r.x0 + 0.09, 1.0, doorZ + 0.34);
    clock.position.set((s.board.x + s.shelf.x) / 2 + 0.25, 2.25, r.z0 + 0.03);
    clock.visible = s.shelf.x - s.board.x > 2.6;
    plants[0].position.set(r.x0 + 0.5, 0, r.z0 + 0.5);
    plants[1].position.set(r.x1 - 0.5, 0, r.z0 + 0.5);
    plants[2].position.set(r.x0 + 0.55, 0, r.z1 - 0.55);
    lounge.position.set(L.lounge.x, 0, L.lounge.z);

    ceo.visible = !!L.ceo;
    glass.clear();
    if (!L.ceo) return;
    const c = L.ceo;
    const cw = c.x1 - c.x0;
    carpet.scale.set(cw - 0.1, 0.02, d - 0.1);
    carpet.position.set((c.x0 + c.x1) / 2 + 0.05, 0.012, cz);
    // Glass panes on trim posts along x = c.x0, from the back wall to the front, leaving the door open.
    const gap = [c.door - 0.55, c.door + 0.55];
    const pane = (za, zb) => {
      if (zb - za < 0.05) return;
      const p = box(glass, M.pane, 0.04, 2.3, zb - za, c.x0, 1.2, (za + zb) / 2);
      p.castShadow = false;
      p.receiveShadow = false;
      box(glass, M.trim, 0.08, 0.06, zb - za, c.x0, 0.03, (za + zb) / 2);
      box(glass, M.trim, 0.08, 0.06, zb - za, c.x0, 2.37, (za + zb) / 2);
      const n = Math.max(1, Math.round((zb - za) / 1.3));
      for (let k = 0; k <= n; k++) box(glass, M.trim, 0.07, 2.4, 0.07, c.x0, 1.2, za + ((zb - za) * k) / n);
    };
    pane(r.z0, gap[0]);
    pane(gap[1], r.z1);
    box(glass, M.trim, 0.08, 0.3, 1.1, c.x0, 2.25, c.door);   // over the door
    ceoShelf.position.set(c.x0 + 1.3, 0, r.z0);
    ceoSofa.position.set(c.x0 + 3.4, 0, r.z0 + 0.15);
    ceoPlant.position.set(c.x1 - 0.5, 0, r.z1 - 0.6);
  }

  return {
    resize,
    // The server rack's lights blink.
    animate(t) {
      M.ledA.emissiveIntensity = 0.5 + 0.5 * Math.round(0.5 + 0.5 * Math.sin(t * 7));
      M.ledB.emissiveIntensity = 0.5 + 0.5 * Math.round(0.5 + 0.5 * Math.sin(t * 3.1 + 1));
    },
  };
}

// ───── People ─────
const SIT = 0.52;   // hip height on a chair
const SOFA = 0.46;  // and on a sofa
const UP = 0.78;    // and standing
const BENT = [-1.57, 1.57]; // a sitting leg: thigh forward, shin down
const DOWN = [0, 0];
const REST = [0.05, 0, -0.15]; // an arm: upper x, upper z, forearm x
const HOLD = (t, ph) => [-0.75 + Math.sin(t * 5 + ph) * 0.03, 0.12, -1.25]; // both hands on a phone or book

// What every joint aims for in a pose, at time t (ph keeps people out of step with each other).
const POSES = {
  sit: () => ({ y: SIT, a0: [-0.35, 0, -0.9], a1: [-0.35, 0, -0.9], l0: BENT, l1: BENT }),
  'sit-type': (t, ph) => ({ y: SIT, torso: 0.08, head: 0.12, a0: [-0.55 + Math.sin(t * 13 + ph) * 0.07, 0, -1.0], a1: [-0.55 + Math.sin(t * 13 + ph + 2) * 0.07, 0, -1.0], l0: BENT, l1: BENT }),
  'sit-think': (t, ph) => ({ y: SIT, torso: -0.18, head: -0.1 + Math.sin(t * 0.7 + ph) * 0.06, a0: [-0.2, 0, -0.3], a1: [-0.75, 0, -2.2], l0: BENT, l1: BENT }),
  'sit-back': (t, ph) => ({ y: SIT, torso: -0.28 + Math.sin(t * 1.1 + ph) * 0.015, head: -0.12, a0: [-0.1, 0, -0.25], a1: [-0.1, 0, -0.25], l0: [-1.4, 1.1], l1: [-1.4, 1.1] }),
  slump: () => ({ y: SIT, torso: 0.45, head: 0.5, a0: [-2.3, 0, -2.0], a1: [-2.3, 0, -2.0], l0: BENT, l1: BENT }),
  sleep: (t, ph) => ({ y: SIT, torso: 0.95 + Math.sin(t * 1.2 + ph) * 0.025, head: 0.25, tilt: 0.5, a0: [-2.0, 0, -0.5], a1: [-2.0, 0, -0.5], l0: BENT, l1: BENT }),
  phone: (t, ph) => ({ y: SIT, torso: 0.1, head: 0.38, a0: HOLD(t, ph), a1: HOLD(t, ph + 1), l0: BENT, l1: BENT, phone: true }),
  sofa: (t, ph) => ({ y: SOFA, torso: -0.32, head: 0.22, a0: HOLD(t, ph), a1: HOLD(t, ph + 1), l0: [-1.35, 1.35], l1: [-1.35, 1.35], phone: true }),
  'sofa-read': (t, ph) => ({ y: SOFA, torso: -0.3, head: 0.3 + Math.sin(t * 0.6 + ph) * 0.04, a0: [-0.7, 0, -1.2], a1: [-0.7, 0, -1.2], l0: [-1.35, 1.35], l1: [-1.35, 1.35], book: true }),
  stand: (t, ph) => ({ y: UP, torso: Math.sin(t * 1.3 + ph) * 0.015 }),
  walk: (t, ph) => {
    const w = t * 9 + ph;
    return { y: UP + Math.abs(Math.sin(w)) * 0.03, torso: 0.06, a0: [-Math.sin(w) * 0.55, 0, -0.3], a1: [Math.sin(w) * 0.55, 0, -0.3], l0: [Math.sin(w) * 0.65, Math.max(0, -Math.sin(w)) * 0.9], l1: [-Math.sin(w) * 0.65, Math.max(0, Math.sin(w)) * 0.9] };
  },
  read: (t, ph) => ({ y: UP, head: 0.32 + Math.sin(t * 0.6 + ph) * 0.04, a0: [-0.7, 0, -1.2], a1: [-0.7, 0, -1.2], book: true }),
  write: (t, ph) => ({ y: UP, head: -0.05, a0: [-2.1 + Math.sin(t * 6 + ph) * 0.18, 0.15, -0.5] }),
  tap: (t, ph) => ({ y: UP, head: 0.1, a0: [-1.2 + Math.sin(t * 9 + ph) * 0.1, 0, -0.5] }),
  talk: (t, ph) => ({ y: UP, head: Math.sin(t * 2 + ph) * 0.08, a0: [-0.5 + Math.sin(t * 3 + ph) * 0.25, 0, -1.2], a1: [-0.1, 0, -0.35] }),
  drink: (t, ph) => ({ y: UP, a0: [-0.8, 0, -1.6 - Math.max(0, Math.sin(t * 0.9 + ph)) * 0.5], mug: true }),
  wave: (t) => ({ y: UP, head: -0.1, a0: [0, 2.7 + Math.sin(t * 9) * 0.25, -0.2] }),
  stretch: (t, ph) => {
    const s = Math.sin(t * 1.6 + ph);
    return { y: UP + Math.max(0, s) * 0.02, torso: -0.08 + s * 0.04, head: -0.15, a0: [-2.95 + s * 0.12, 0.18, -0.1], a1: [-2.95 - s * 0.12, 0.18, -0.1] };
  },
  gaze: (t, ph) => ({ y: UP, torso: Math.sin(t * 0.5 + ph) * 0.02, head: -0.12 + Math.sin(t * 0.4 + ph) * 0.05, a0: [0.35, 0.08, -0.25], a1: [0.35, 0.08, -0.25] }),
  water: (t, ph) => ({ y: UP, torso: 0.12, head: 0.25, a0: [-1.0, 0, -0.35 - Math.max(0, Math.sin(t * 1.2 + ph)) * 0.25], can: true }),
  call: (t, ph) => ({ y: UP, torso: Math.sin(t * 0.8 + ph) * 0.03, head: Math.sin(t * 1.5 + ph) * 0.06, tilt: 0.15, a0: [-0.35, 0.35, -2.5], a1: [-0.2 + Math.sin(t * 2 + ph) * 0.2, 0, -0.8], call: true }),
};

// Every look is hand-made so no two defined agents look alike: skin, hair colour and style (SKIN / HAIR
// indexes), trousers, one extra, and a hat colour for the cap and beanie. office.js picks one per agent
// type (office-life.js pick()), so the same agent always looks the same; the shirt takes the type's colour.
export const LOOKS = [
  { skin: 0, hair: 0, style: 'short', extra: 'glasses', pants: 0 },
  { skin: 2, hair: 3, style: 'curly', extra: '', pants: 1 },
  { skin: 1, hair: 4, style: 'ponytail', extra: '', pants: 3 },
  { skin: 3, hair: 2, style: 'bald', extra: 'beard', pants: 2 },
  { skin: 4, hair: 1, style: 'bun', extra: 'glasses', pants: 4 },
  { skin: 2, hair: 2, style: 'mohawk', extra: 'headset', pants: 1 },
  { skin: 0, hair: 5, style: 'short', extra: 'bowtie', pants: 2 },
  { skin: 1, hair: 0, style: 'long', extra: '', pants: 0 },
  { skin: 3, hair: 2, style: 'cap', extra: '', pants: 3, hat: '#c0392b' },
  { skin: 4, hair: 3, style: 'beanie', extra: 'beard', pants: 4, hat: '#e3b23c' },
  { skin: 2, hair: 1, style: 'long', extra: 'glasses', pants: 2 },
  { skin: 0, hair: 4, style: 'curly', extra: 'headset', pants: 1 },
  { skin: 1, hair: 2, style: 'short', extra: 'beard', pants: 3 },
  { skin: 3, hair: 0, style: 'ponytail', extra: 'glasses', pants: 0 },
];
// The lead: grey at the temples, a dark suit, a tie.
export const CEO_LOOK = { skin: 1, hair: 5, style: 'short', extra: 'suit', pants: 1 };

const hatMats = new Map();
const hatMat = (c) => { if (!hatMats.has(c)) hatMats.set(c, mat(c)); return hatMats.get(c); };

function hairOn(head, look, hair) {
  const hat = hatMat(look.hat || '#3f7fd1');
  switch (look.style) {
    case 'bald':
      box(head, hair, 0.33, 0.1, 0.1, 0, 0.14, -0.12);
      for (const x of [-0.16, 0.16]) box(head, hair, 0.02, 0.08, 0.18, x, 0.16, -0.04);
      break;
    case 'long':
      box(head, hair, 0.33, 0.1, 0.33, 0, 0.31, -0.005);
      box(head, hair, 0.34, 0.42, 0.1, 0, 0.1, -0.15);
      for (const x of [-0.165, 0.165]) box(head, hair, 0.04, 0.3, 0.26, x, 0.14, -0.03);
      break;
    case 'bun':
      box(head, hair, 0.33, 0.1, 0.33, 0, 0.31, -0.005);
      box(head, hair, 0.33, 0.2, 0.08, 0, 0.2, -0.14);
      ball(head, hair, 0.16, 0.16, 0.16, 0, 0.42, -0.08);
      break;
    case 'ponytail':
      box(head, hair, 0.33, 0.1, 0.33, 0, 0.31, -0.005);
      box(head, hair, 0.33, 0.2, 0.08, 0, 0.2, -0.14);
      box(head, hair, 0.08, 0.28, 0.08, 0, 0.1, -0.21).rotation.x = 0.25;
      break;
    case 'mohawk':
      box(head, hair, 0.08, 0.14, 0.32, 0, 0.36, -0.01);
      break;
    case 'curly':
      box(head, hair, 0.4, 0.2, 0.4, 0, 0.32, -0.01);
      box(head, hair, 0.4, 0.28, 0.12, 0, 0.2, -0.15);
      break;
    case 'cap':
      box(head, hair, 0.33, 0.14, 0.08, 0, 0.2, -0.14);
      box(head, hat, 0.34, 0.11, 0.34, 0, 0.33, -0.005);
      box(head, hat, 0.3, 0.02, 0.14, 0, 0.29, 0.2);
      break;
    case 'beanie':
      box(head, hat, 0.34, 0.17, 0.34, 0, 0.34, -0.005);
      box(head, hat, 0.35, 0.05, 0.35, 0, 0.27, -0.005);
      ball(head, M.white, 0.08, 0.08, 0.08, 0, 0.45, 0);
      break;
    default: // short
      box(head, hair, 0.33, 0.1, 0.33, 0, 0.31, -0.005);
      box(head, hair, 0.33, 0.22, 0.08, 0, 0.2, -0.14);
  }
}

// A blocky person standing on the floor at its origin, facing +z. look: an entry of LOOKS or CEO_LOOK;
// id only puts the person's gestures out of step with everyone else's.
export function makePerson(look, id) {
  let seed = 7;
  for (const ch of String(id)) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const skin = SKIN[look.skin % SKIN.length];
  const hair = HAIR[look.hair % HAIR.length];
  const pants = PANTS[look.pants % PANTS.length];
  const shirt = mat('#888888');
  const suit = look.extra === 'suit';
  const sleeve = suit ? M.suit : shirt;
  const g = new THREE.Group();
  const hips = group(g, 0, UP, 0);
  box(hips, pants, 0.38, 0.14, 0.22, 0, 0, 0);
  const torso = group(hips);
  if (suit) {
    box(torso, M.suit, 0.42, 0.47, 0.25, 0, 0.3, 0);
    box(torso, shirt, 0.12, 0.4, 0.01, 0, 0.33, 0.126);   // the shirt between the lapels
    box(torso, M.tie, 0.05, 0.3, 0.012, 0, 0.36, 0.133);
  } else {
    box(torso, shirt, 0.4, 0.46, 0.24, 0, 0.3, 0);
  }
  box(torso, skin, 0.12, 0.06, 0.12, 0, 0.55, 0);
  if (look.extra === 'bowtie') {
    for (const x of [-0.045, 0.045]) box(torso, M.red, 0.07, 0.05, 0.02, x, 0.5, 0.125);
  }
  const head = group(torso, 0, 0.58, 0);
  box(head, skin, 0.3, 0.3, 0.3, 0, 0.15, 0);
  hairOn(head, look, hair);
  box(head, M.dark, 0.045, 0.045, 0.01, -0.07, 0.17, 0.151);
  box(head, M.dark, 0.045, 0.045, 0.01, 0.07, 0.17, 0.151);
  if (look.extra === 'glasses') {
    for (const x of [-0.07, 0.07]) box(head, M.dark, 0.1, 0.075, 0.012, x, 0.17, 0.158);
    box(head, M.dark, 0.05, 0.015, 0.012, 0, 0.18, 0.158);
  }
  if (look.extra === 'beard') {
    box(head, hair, 0.31, 0.12, 0.06, 0, 0.05, 0.13);
    for (const x of [-0.15, 0.15]) box(head, hair, 0.03, 0.14, 0.1, x, 0.11, 0.08);
  }
  if (look.extra === 'headset') {
    box(head, M.dark, 0.34, 0.03, 0.06, 0, 0.33, 0);
    for (const x of [-0.17, 0.17]) box(head, M.dark, 0.05, 0.11, 0.11, x, 0.16, 0);
    box(head, M.dark, 0.02, 0.02, 0.15, 0.17, 0.08, 0.08);
  }
  const arms = [1, -1].map((side) => {
    const up = group(torso, side * 0.26, 0.5, 0);
    box(up, sleeve, 0.12, 0.3, 0.12, 0, -0.13, 0);
    const fore = group(up, 0, -0.28, 0);
    box(fore, suit ? M.suit : skin, 0.1, 0.28, 0.1, 0, -0.13, 0);
    if (suit) box(fore, skin, 0.09, 0.06, 0.09, 0, -0.29, 0);
    return { up, fore };
  });
  const props = {
    book: box(arms[0].fore, M.red, 0.34, 0.04, 0.26, -0.26, -0.28, 0.02), // held between both hands
    phone: box(arms[0].fore, M.phone, 0.08, 0.015, 0.14, -0.2, -0.3, 0.04),
    call: box(arms[0].fore, M.phone, 0.03, 0.14, 0.07, -0.05, -0.3, 0.02), // at the ear
    mug: cyl(arms[0].fore, M.white, 0.08, 0.09, 0.08, 0, -0.3, 0.05),
    can: box(arms[0].fore, M.can, 0.12, 0.13, 0.2, 0, -0.33, 0.06),
  };
  box(props.can, M.can, 0.3, 0.3, 0.9, 0, 0.2, 0.7).rotation.x = 0.6; // its spout (scaled by the can)
  for (const p of Object.values(props)) p.visible = false;
  const legs = [1, -1].map((side) => {
    const thigh = group(hips, side * 0.11, -0.04, 0);
    box(thigh, pants, 0.16, 0.38, 0.18, 0, -0.19, 0);
    const shin = group(thigh, 0, -0.38, 0);
    box(shin, pants, 0.14, 0.34, 0.16, 0, -0.17, 0);
    box(shin, M.shoe, 0.15, 0.07, 0.25, 0, -0.335, 0.04);
    return { thigh, shin };
  });
  return { group: g, hips, torso, head, arms, legs, shirt, props, phase: (seed % 628) / 100, j: null };
}

// Moves a person's joints towards the named pose; dt-based easing makes pose changes smooth.
export function applyPose(rig, name, t, dt) {
  const p = (POSES[name] || POSES.stand)(t, rig.phase);
  const a0 = p.a0 || REST;
  const a1 = p.a1 || REST;
  const l0 = p.l0 || DOWN;
  const l1 = p.l1 || DOWN;
  const want = [p.y, p.torso || 0, p.head || 0, p.tilt || 0, a0[0], a0[1], a0[2], a1[0], a1[1], a1[2], l0[0], l0[1], l1[0], l1[1]];
  if (!rig.j) rig.j = want.slice();
  const k = 1 - Math.exp(-dt * 10);
  const j = rig.j;
  for (let i = 0; i < j.length; i++) j[i] += (want[i] - j[i]) * k;
  rig.hips.position.y = j[0];
  rig.torso.rotation.x = j[1];
  rig.head.rotation.x = j[2];
  rig.head.rotation.z = j[3];
  rig.arms[0].up.rotation.set(j[4], 0, j[5]);
  rig.arms[0].fore.rotation.x = j[6];
  rig.arms[1].up.rotation.set(j[7], 0, -j[8]);
  rig.arms[1].fore.rotation.x = j[9];
  rig.legs[0].thigh.rotation.x = j[10];
  rig.legs[0].shin.rotation.x = j[11];
  rig.legs[1].thigh.rotation.x = j[12];
  rig.legs[1].shin.rotation.x = j[13];
  for (const [k2, m] of Object.entries(rig.props)) m.visible = !!p[k2];
}
