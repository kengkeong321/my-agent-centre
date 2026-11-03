// Everything in the 3D office that is made of boxes: the room, the furniture and the people.
// Plain colours only (no textures), so the page's CSP needs nothing new. office.js places these;
// office-life.js decides where the people go and which pose they hold.
import * as THREE from '../node_modules/three/build/three.module.js';
import { diffBoards } from './chess.js';

const BOX = new THREE.BoxGeometry(1, 1, 1);
const CYL = new THREE.CylinderGeometry(0.5, 0.5, 1, 18);
const BALL = new THREE.SphereGeometry(0.5, 12, 8);
const mat = (color, more) => new THREE.MeshStandardMaterial({ color, roughness: 0.85, ...more });
const lit = (color, k = 0.9) => new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: k, roughness: 0.4 });

// Small decor casts no shadow: under 0.15 on its longest side (a mug, a mouse, LEDs, handles, chess
// pieces and squares) or under 0.03 on its thinnest (a keyboard, papers, markers, sticky notes). Its
// shadow would be a few pixels, but every caster is drawn again into the shadow map each frame.
// People cast theirs whatever their parts' size (makePerson); books are left out by the bookshelf.
const SHADOW_MIN_SIDE = 0.15;
const SHADOW_MIN_THICK = 0.03;
const castsShadow = (w, h, d) => Math.max(w, h, d) >= SHADOW_MIN_SIDE && Math.min(w, h, d) >= SHADOW_MIN_THICK;
function part(geo, parent, m, w, h, d, x, y, z) {
  const b = new THREE.Mesh(geo, m);
  b.scale.set(w, h, d);
  b.position.set(x, y, z);
  b.castShadow = castsShadow(w, h, d);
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
      if ((i + b) % 6 !== 5) box(g, BOOKS[(i * 3 + b) % BOOKS.length], w, h, 0.24, x + w / 2, y + 0.02 + h / 2, 0.2).castShadow = false; // inside the shelf's own shadow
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

// An office chair standing at its origin, its seat facing +z (the person sits at the origin).
function chair(parent, m = M.chair) {
  const g = group(parent);
  box(g, m, 0.46, 0.06, 0.46, 0, 0.4, 0);
  box(g, m, 0.46, 0.5, 0.05, 0, 0.72, -0.25);
  cyl(g, M.metal, 0.06, 0.34, 0.06, 0, 0.2, 0);
  cyl(g, M.dark, 0.5, 0.04, 0.5, 0, 0.03, 0);
  return g;
}

// A glass wall along x = x from za to zb on trim posts, open where the door is (door ± 0.55).
function glassWall(parent, x, za, zb, door) {
  const pane = (z0, z1) => {
    if (z1 - z0 < 0.05) return;
    const p = box(parent, M.pane, 0.04, 2.3, z1 - z0, x, 1.2, (z0 + z1) / 2);
    p.castShadow = false;
    p.receiveShadow = false;
    box(parent, M.trim, 0.08, 0.06, z1 - z0, x, 0.03, (z0 + z1) / 2);
    box(parent, M.trim, 0.08, 0.06, z1 - z0, x, 2.37, (z0 + z1) / 2);
    const n = Math.max(1, Math.round((z1 - z0) / 1.3));
    for (let k = 0; k <= n; k++) box(parent, M.trim, 0.07, 2.4, 0.07, x, 1.2, z0 + ((z1 - z0) * k) / n);
  };
  pane(za, door - 0.55);
  pane(door + 0.55, zb);
  box(parent, M.trim, 0.08, 0.3, 1.1, x, 2.25, door); // over the door
}

// ───── Chess ─────
// A low table with the board on top and a stool on each side; the pieces are placed by set(board)
// from chess.js's 64-char board (index 0 = a8). White sits on the +z side (stool 0, yours when you
// play), so rank 1 is nearest it and file a is on its left (+x).
const SQ = 0.085;
const PIECE = {
  p: (g, m) => { cyl(g, m, 0.05, 0.05, 0.05, 0, 0.025, 0); ball(g, m, 0.045, 0.045, 0.045, 0, 0.07, 0); },
  r: (g, m) => { cyl(g, m, 0.055, 0.04, 0.055, 0, 0.02, 0); box(g, m, 0.05, 0.1, 0.05, 0, 0.09, 0); },
  n: (g, m) => { cyl(g, m, 0.055, 0.04, 0.055, 0, 0.02, 0); box(g, m, 0.04, 0.1, 0.04, 0, 0.09, 0); box(g, m, 0.04, 0.04, 0.07, 0, 0.13, 0.02); },
  b: (g, m) => { cyl(g, m, 0.055, 0.04, 0.055, 0, 0.02, 0); cyl(g, m, 0.035, 0.1, 0.035, 0, 0.09, 0); ball(g, m, 0.04, 0.05, 0.04, 0, 0.16, 0); },
  q: (g, m) => { cyl(g, m, 0.06, 0.04, 0.06, 0, 0.02, 0); cyl(g, m, 0.04, 0.13, 0.04, 0, 0.105, 0); ball(g, m, 0.05, 0.05, 0.05, 0, 0.19, 0); },
  k: (g, m) => { cyl(g, m, 0.06, 0.04, 0.06, 0, 0.02, 0); cyl(g, m, 0.04, 0.14, 0.04, 0, 0.11, 0); box(g, m, 0.015, 0.06, 0.015, 0, 0.21, 0); box(g, m, 0.045, 0.015, 0.015, 0, 0.21, 0); },
};
const squareAt = (i) => ({ x: ((i % 8) - 3.5) * SQ, z: (Math.floor(i / 8) - 3.5) * SQ }); // file a on white's left
function makeChess(parent) {
  const g = group(parent);
  g.userData.dynamic = true; // pieces slide, squares change material, clicks raycast it: never batched (office-batch.js)
  box(g, M.woodDark, 0.9, 0.05, 0.9, 0, 0.5, 0);
  for (const [x, z] of [[-0.38, -0.38], [0.38, -0.38], [-0.38, 0.38], [0.38, 0.38]]) box(g, M.woodDark, 0.05, 0.48, 0.05, x, 0.24, z);
  for (const z of [0.6, -0.6]) { // two stools
    cyl(g, M.chair, 0.36, 0.05, 0.36, 0, 0.4, z);
    cyl(g, M.metal, 0.05, 0.38, 0.05, 0, 0.19, z);
    cyl(g, M.dark, 0.34, 0.03, 0.34, 0, 0.015, z);
  }
  const light = mat('#e8dcc4');
  const darkSq = mat('#5b4634');
  const glow = lit('#ffd166', 0.8);
  const tiles = [];
  for (let i = 0; i < 64; i++) {
    const { x, z } = squareAt(i);
    const even = ((i % 8) + Math.floor(i / 8)) % 2 === 0;
    const t = box(g, even ? light : darkSq, SQ, 0.012, SQ, x, 0.531, z);
    t.userData.sq = i;
    t.userData.mat = t.material;
    tiles.push(t);
  }
  const lastLight = mat('#e6dc7a'); // the last move's two squares, faintly tinted
  const lastDark = mat('#9a8a3a');
  for (const t of tiles) t.userData.last = ((t.userData.sq % 8) + Math.floor(t.userData.sq / 8)) % 2 === 0 ? lastLight : lastDark;
  // Pieces keep their identity: onSq says which mesh stands where, so a move slides that mesh
  // (tweens) and a capture sinks the taken one (outs). Spare meshes wait hidden in pools.
  const pools = new Map(); // piece char → hidden spare meshes (promotions add queens)
  const onSq = new Map(); // square → { p, ch }
  let tweens = []; // { p, x0, z0, x1, z1, t0, hop }
  let outs = []; // { p, ch, t0 }
  const MOVE_S = 0.45;
  const OUT_S = 0.25;
  const BASE_Y = 0.537;
  const markSq = (p, sq) => p.traverse((o) => { o.userData.sq = sq; });
  const take = (ch) => {
    const pool = pools.get(ch) || [];
    pools.set(ch, pool);
    let p = pool.pop();
    if (!p) {
      p = group(g, 0, BASE_Y, 0);
      PIECE[ch.toLowerCase()](p, ch === ch.toUpperCase() ? M.white : M.dark);
    }
    p.scale.setScalar(1);
    p.visible = true;
    return p;
  };
  const release = (ch, p) => {
    p.visible = false;
    p.scale.setScalar(1);
    markSq(p, -1);
    tweens = tweens.filter((w) => w.p !== p);
    pools.get(ch).push(p);
  };
  const put = (ch, sq) => {
    const p = take(ch);
    const { x, z } = squareAt(sq);
    p.position.set(x, BASE_Y, z);
    markSq(p, sq);
    onSq.set(sq, { p, ch });
    return p;
  };
  let shown = '';
  let lastSqs = new Set();
  let litSqs = new Set();
  const paintTiles = () => { for (const t of tiles) t.material = litSqs.has(t.userData.sq) ? glow : lastSqs.has(t.userData.sq) ? t.userData.last : t.userData.mat; };
  return {
    group: g,
    tiles,
    // Brings the pieces to `board`. One move (diffBoards) slides the piece over MOVE_S with a small
    // hop and sinks what it took; anything bigger (a new game) is placed at once. hint: the game's
    // last move ({ from, to }), which also tints its two squares. Cheap when the board has not changed.
    set(board, t = 0, hint = null) {
      if (board === shown) return;
      const d = shown && board ? diffBoards(shown, board, hint) : null;
      shown = board;
      lastSqs = d && hint ? new Set([hint.from, hint.to]) : new Set();
      paintTiles();
      if (!d) {
        for (const o of outs) release(o.ch, o.p);
        outs = [];
        for (const o of onSq.values()) release(o.ch, o.p);
        onSq.clear();
        tweens = [];
        for (let i = 0; i < 64; i++) if (board && board[i] && board[i] !== '.') put(board[i], i);
        return;
      }
      for (const sq of d.gone) {
        const o = onSq.get(sq);
        if (!o) continue;
        onSq.delete(sq);
        markSq(o.p, -1);
        outs.push({ ...o, t0: t });
      }
      const moving = d.moves.map((m) => ({ m, o: onSq.get(m.from) }));
      for (const { m } of moving) onSq.delete(m.from);
      for (const { m, o } of moving) {
        let p = o && o.p;
        if (o && m.promo) { const at = p.position.clone(); release(o.ch, p); p = take(m.ch); p.position.copy(at); }
        if (!p) { put(m.ch, m.to); continue; }
        const { x, z } = squareAt(m.to);
        tweens = tweens.filter((w) => w.p !== p);
        tweens.push({ p, x0: p.position.x, z0: p.position.z, x1: x, z1: z, t0: t, hop: m.ch.toLowerCase() === 'n' ? 0.12 : 0.06 });
        markSq(p, m.to);
        onSq.set(m.to, { p, ch: m.ch });
      }
      for (const b of d.born) put(b.ch, b.sq);
    },
    // Runs every frame (room.animate): the slides and the captured pieces sinking away.
    tick(t) {
      if (tweens.length) {
        tweens = tweens.filter((w) => {
          const k = Math.min(1, Math.max(0, (t - w.t0) / MOVE_S));
          const e = k < 0.5 ? 2 * k * k : 1 - 2 * (1 - k) * (1 - k);
          w.p.position.set(w.x0 + (w.x1 - w.x0) * e, BASE_Y + Math.sin(Math.PI * k) * w.hop, w.z0 + (w.z1 - w.z0) * e);
          return k < 1;
        });
      }
      if (outs.length) {
        outs = outs.filter((o) => {
          const k = Math.min(1, Math.max(0, (t - o.t0) / OUT_S));
          o.p.scale.setScalar(Math.max(0.001, 1 - k));
          o.p.position.y = BASE_Y - 0.03 * k;
          if (k >= 1) { release(o.ch, o.p); return false; }
          return true;
        });
      }
    },
    // How many pieces are sliding or sinking right now (for the headless check).
    moving: () => tweens.length + outs.length,
    // Lights the given squares (yours: the picked piece and where it may go).
    highlight(sqs) {
      litSqs = new Set(sqs || []);
      paintTiles();
    },
  };
}
// ─────────────────────────────────────────────────────────

// ───── Effects ─────
// A cartoon dust cloud over a scuffle and stars round a pranked head; one of each, since only one
// drama happens at a time.
function makeFx(parent) {
  const cloud = group(parent);
  cloud.userData.dynamic = true; // moves every frame: never batched (office-batch.js)
  const puff = mat('#b9b4a8');
  const balls = [];
  for (let i = 0; i < 7; i++) balls.push(ball(cloud, puff, 0.45, 0.4, 0.45, Math.sin(i * 0.9) * 0.4, 0.5 + Math.cos(i * 1.3) * 0.25, Math.cos(i * 0.9) * 0.4));
  for (const b of balls) b.castShadow = false;
  cloud.visible = false;
  const stars = group(parent);
  stars.userData.dynamic = true;
  const star = lit('#ffd166', 0.9);
  const pts = [0, 1, 2].map((i) => ball(stars, star, 0.07, 0.07, 0.07, 0, 0, 0));
  stars.visible = false;
  return {
    dust(x, z, on, t) {
      cloud.visible = !!on;
      if (!on) return;
      cloud.position.set(x, 0, z);
      cloud.rotation.y = t * 3;
      balls.forEach((b, i) => { const s = 0.85 + 0.25 * Math.sin(t * 9 + i * 1.7); b.scale.set(0.45 * s, 0.4 * s, 0.45 * s); });
    },
    stars(v, on, t) {
      stars.visible = !!on;
      if (!on) return;
      stars.position.copy(v);
      pts.forEach((p, i) => { const a = t * 4 + (i * 2 * Math.PI) / 3; p.position.set(Math.cos(a) * 0.3, 0.3 + Math.sin(t * 6 + i) * 0.03, Math.sin(a) * 0.3); });
    },
  };
}
// ─────────────────────────────────────────────────────────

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

  // The meeting room, left of the floor: carpet, a glass wall with its door, a long table with its
  // chairs (one per seat office-life.js lays out), a whiteboard on the back wall, a plant.
  const meet = group(g);
  const mcarpet = box(meet, M.carpet, 1, 0.02, 1, 0, 0.012, 0);
  mcarpet.castShadow = false;
  const mglass = group(meet);
  const mtable = group(meet);
  box(mtable, M.wood, 1.2, 0.06, 3.2, 0, 0.75, 0);
  for (const [x, z] of [[-0.5, -1.4], [0.5, -1.4], [-0.5, 1.4], [0.5, 1.4]]) box(mtable, M.woodDark, 0.08, 0.72, 0.08, x, 0.36, z);
  box(mtable, M.dark, 0.3, 0.02, 0.2, 0, 0.79, -0.6); // laptops and papers on the table
  box(mtable, M.dark, 0.3, 0.02, 0.2, 0, 0.79, 0.6);
  box(mtable, M.paper, 0.22, 0.01, 0.3, 0.3, 0.785, 0);
  const mchairs = [];
  const mboard = whiteboard(meet);
  const mplant = plant(meet, 0, 0, 0.9);
  const chess = makeChess(g);
  const fx = makeFx(g);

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
    const wl = L.wallL != null ? L.wallL : r.x0; // the floor's left edge: the meeting-room glass, or the wall
    things.board.position.set(s.board.x, 0, r.z0);
    things.shelf.position.set(s.shelf.x, 0, r.z0);
    things.files.position.set(wl, 0, s.files.z);
    things.rack.position.set(wl, 0, s.rack.z);
    things.coffee.position.set(L.xR + 1.9, 0, s.coffee.z + 0.3);
    const doorZ = (s.files.z + s.rack.z) / 2 + 0.1;
    const roomy = s.rack.z - s.files.z > 3.2 && !L.meet;      // a short wall, or a glass one, has no door
    door.visible = roomy;
    knob.visible = roomy;
    door.position.set(wl + 0.03, 1.025, doorZ);
    knob.position.set(wl + 0.09, 1.0, doorZ + 0.34);
    clock.position.set((s.board.x + s.shelf.x) / 2 + 0.25, 2.25, r.z0 + 0.03);
    clock.visible = s.shelf.x - s.board.x > 2.6;
    plants[0].position.set(wl + 0.5, 0, r.z0 + 0.5);
    plants[1].position.set(r.x1 - 0.5, 0, r.z0 + 0.5);
    plants[2].position.set(wl + 0.55, 0, r.z1 - 0.55);
    lounge.position.set(L.lounge.x, 0, L.lounge.z);
    if (L.chess) chess.group.position.set(L.chess.x, 0, L.chess.z);
    chess.group.visible = !!L.chess;

    // The meeting room.
    meet.visible = !!L.meet;
    mglass.clear();
    if (L.meet) {
      const m = L.meet;
      mcarpet.scale.set(m.x1 - m.x0 - 0.1, 0.02, d - 0.1);
      mcarpet.position.set((m.x0 + m.x1) / 2 - 0.05, 0.012, cz);
      glassWall(mglass, m.x1, r.z0, r.z1, m.door);
      mtable.position.set(m.table.x, 0, m.table.z);
      while (mchairs.length < m.seats.length) mchairs.push(chair(meet));
      mchairs.forEach((c, i) => {
        const seat = m.seats[i];
        c.visible = !!seat;
        if (seat) { c.position.set(seat.x, 0, seat.z); c.rotation.y = seat.h; }
      });
      mboard.position.set(s['meet-board'].x, 0, r.z0);
      mplant.position.set(m.x0 + 0.5, 0, r.z1 - 0.55);
    }

    ceo.visible = !!L.ceo;
    glass.clear();
    if (!L.ceo) return;
    const c = L.ceo;
    const cw = c.x1 - c.x0;
    carpet.scale.set(cw - 0.1, 0.02, d - 0.1);
    carpet.position.set((c.x0 + c.x1) / 2 + 0.05, 0.012, cz);
    glassWall(glass, c.x0, r.z0, r.z1, c.door); // from the back wall to the front, leaving the door open
    ceoShelf.position.set(c.x0 + 1.3, 0, r.z0);
    ceoSofa.position.set(c.x0 + 3.4, 0, r.z0 + 0.15);
    ceoPlant.position.set(c.x1 - 0.5, 0, r.z1 - 0.6);
  }

  return {
    resize,
    chess,
    fx,
    // The server rack's lights blink, and the chess pieces slide (chess.tick).
    animate(t) {
      chess.tick(t);
      M.ledA.emissiveIntensity = 0.5 + 0.5 * Math.round(0.5 + 0.5 * Math.sin(t * 7));
      M.ledB.emissiveIntensity = 0.5 + 0.5 * Math.round(0.5 + 0.5 * Math.sin(t * 3.1 + 1));
    },
  };
}

// ───── People ─────
const SIT = 0.52;   // hip height on a chair
const SOFA = 0.46;  // and on a sofa
const STOOL = 0.42; // and on a chess stool
const UP = 0.78;    // and standing
const BENT = [-1.57, 1.57]; // a sitting leg: thigh forward, shin down
const KNEE = [-1.25, 1.45]; // on a low stool: knees up a little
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
  // At the meeting table.
  'sit-note': (t, ph) => ({ y: SIT, torso: 0.22, head: 0.38, a0: [-0.95 + Math.sin(t * 7 + ph) * 0.08, 0.12, -1.15], a1: [-0.8, 0, -1.0], l0: BENT, l1: BENT }),
  'sit-nod': (t, ph) => ({ y: SIT, head: 0.08 + Math.sin(t * 2.6 + ph) * 0.12, a0: [-0.35, 0, -0.9], a1: [-0.35, 0, -0.9], l0: BENT, l1: BENT }),
  'phone-sneak': (t, ph) => ({ y: SIT, torso: 0.32, head: 0.58, a0: [-0.4 + Math.sin(t * 5 + ph) * 0.02, 0.12, -1.7], a1: [-0.4, 0.12, -1.7], l0: BENT, l1: BENT, phone: true }),
  whisper: (t, ph) => ({ y: SIT, torso: 0.15, head: 0.1, tilt: 0.3 + Math.sin(t * 1.5 + ph) * 0.05, a0: [-1.35, 0.3, -2.3], a1: [-0.35, 0, -0.9], l0: BENT, l1: BENT }),
  point: (t, ph) => ({ y: UP, head: -0.1 + Math.sin(t * 1.2 + ph) * 0.05, a0: [-1.65 + Math.sin(t * 2 + ph) * 0.08, 0.25, -0.1], a1: [-0.1, 0, -0.35] }),
  // Drama.
  argue: (t, ph) => ({ y: UP + Math.max(0, Math.sin(t * 6 + ph)) * 0.02, torso: 0.14, head: 0.15, a0: [-0.9 + Math.sin(t * 6 + ph) * 0.35, 0.4, -1.4], a1: [0.3, -0.55, -0.5] }),
  fight: (t, ph) => ({ y: UP + Math.abs(Math.sin(t * 14 + ph)) * 0.05, torso: 0.22, head: 0.1, a0: [-1.2 + Math.sin(t * 16 + ph) * 0.9, 0.2, -1.4], a1: [-1.2 - Math.sin(t * 16 + ph) * 0.9, 0.2, -1.4], l0: [Math.sin(t * 8 + ph) * 0.3, 0.2], l1: [-Math.sin(t * 8 + ph) * 0.3, 0.2] }),
  highfive: (t, ph) => ({ y: UP + Math.max(0, Math.sin(t * 3 + ph)) * 0.03, head: -0.12, a0: [-2.6, 0.35, -0.3], a1: [0.05, 0, -0.15] }),
  dance: (t, ph) => {
    const s = Math.sin(t * 4 + ph);
    return { y: UP + Math.abs(s) * 0.04, torso: s * 0.08, head: Math.sin(t * 2 + ph) * 0.1, tilt: Math.sin(t * 2 + ph) * 0.2, a0: [-2.4 + s * 0.5, 0.6, -0.8], a1: [-2.4 - s * 0.5, 0.6, -0.8], l0: [s * 0.25, 0], l1: [-s * 0.25, 0] };
  },
  // At the chess table (a low stool).
  'sit-chess': (t, ph) => ({ y: STOOL, torso: 0.18, head: 0.35 + Math.sin(t * 0.7 + ph) * 0.04, a0: [-0.6, 0, -1.9], a1: [-0.5, 0, -0.9], l0: KNEE, l1: KNEE }),
  reach: (t, ph) => ({ y: STOOL, torso: 0.38, head: 0.3, a0: [-1.55 + Math.sin(t * 4 + ph) * 0.05, 0.1, -0.35], a1: [-0.5, 0, -0.9], l0: KNEE, l1: KNEE }),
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
  g.traverse((o) => { if (o.isMesh) o.castShadow = true; }); // a person is not decor: every part casts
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
