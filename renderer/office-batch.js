// Static batching for the 3D office. The room is built from about a thousand small boxes, and Three.js
// draws each mesh with its own draw call, twice a frame (the shadow map, then the view). Draw calls
// cost CPU, not GPU: a frame took about 16 ms in the renderer for 35k triangles. So everything that
// does not move is merged into one mesh per material, and the originals move to a layer the camera
// does not draw. The batch is rebuilt only when the room changes (office.js marks it dirty on relayout).
//
// Kept out of the batch:
// - anything under an object with userData.dynamic (the people, the chess table, the effects): they
//   move every frame, or a raycast picks them, or their materials are swapped;
// - transparent materials, so the glass panes keep sorting per pane;
// - meshes that are not plain indexed triangle meshes with positions and normals.
// A material shared by the batch still animates (the rack LEDs, each desk's screen colour), because
// the merged mesh uses the same material object.
import * as THREE from '../node_modules/three/build/three.module.js';

export const HIDDEN_LAYER = 1; // originals that the batch draws in their place

const batchable = (o) =>
  o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh && !Array.isArray(o.material) && !o.material.transparent &&
  o.geometry.index && o.geometry.attributes.position && o.geometry.attributes.normal && !o.geometry.morphAttributes.position;

// The meshes the batch would draw, grouped by what a draw call needs to be the same: the material and
// the shadow flags. Hidden subtrees are skipped, so a hidden door is not drawn by the batch either.
export function collectStatic(root, skip) {
  const groups = new Map();
  const walk = (o) => {
    if (!o.visible || o === skip || (o.userData && o.userData.dynamic)) return;
    if (batchable(o)) {
      const key = `${o.material.uuid}|${o.castShadow ? 1 : 0}|${o.receiveShadow ? 1 : 0}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { material: o.material, castShadow: o.castShadow, receiveShadow: o.receiveShadow, meshes: [] }));
      g.meshes.push(o);
    }
    for (const c of o.children) walk(c);
  };
  walk(root);
  return [...groups.values()];
}

// One BufferGeometry holding every mesh's triangles in world space (matrixWorld must be current).
// A mirrored mesh (negative determinant) has its winding flipped so its faces still point outwards.
export function mergeWorld(meshes) {
  let nv = 0;
  let ni = 0;
  for (const m of meshes) { nv += m.geometry.attributes.position.count; ni += m.geometry.index.count; }
  const pos = new Float32Array(nv * 3);
  const nor = new Float32Array(nv * 3);
  const idx = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  const v = new THREE.Vector3();
  const nm = new THREE.Matrix3();
  let vo = 0;
  let io = 0;
  for (const m of meshes) {
    const g = m.geometry;
    const p = g.attributes.position;
    const n = g.attributes.normal;
    const mx = m.matrixWorld;
    nm.getNormalMatrix(mx);
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(mx);
      pos[(vo + i) * 3] = v.x; pos[(vo + i) * 3 + 1] = v.y; pos[(vo + i) * 3 + 2] = v.z;
      v.fromBufferAttribute(n, i).applyMatrix3(nm).normalize();
      nor[(vo + i) * 3] = v.x; nor[(vo + i) * 3 + 1] = v.y; nor[(vo + i) * 3 + 2] = v.z;
    }
    const src = g.index.array;
    const flip = mx.determinant() < 0;
    for (let i = 0; i < src.length; i += 3) {
      idx[io + i] = src[i] + vo;
      idx[io + i + 1] = src[flip ? i + 2 : i + 1] + vo;
      idx[io + i + 2] = src[flip ? i + 1 : i + 2] + vo;
    }
    vo += p.count;
    io += src.length;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.computeBoundingSphere();
  return out;
}

// The batch for one scene: mark() after the room changes, sync() before drawing.
export function makeBatcher(scene) {
  const group = new THREE.Group();
  group.name = 'static-batch';
  scene.add(group);
  let dirty = true;
  let stats = { meshes: 0, batches: 0 };
  function rebuild() {
    for (const m of group.children) m.geometry.dispose();
    group.clear();
    scene.updateMatrixWorld(true);
    let meshes = 0;
    for (const g of collectStatic(scene, group)) {
      const merged = new THREE.Mesh(mergeWorld(g.meshes), g.material);
      merged.castShadow = g.castShadow;
      merged.receiveShadow = g.receiveShadow;
      merged.matrixAutoUpdate = false; // the vertices are already in world space
      group.add(merged);
      for (const m of g.meshes) m.layers.set(HIDDEN_LAYER);
      meshes += g.meshes.length;
    }
    stats = { meshes, batches: group.children.length };
  }
  return {
    mark: () => { dirty = true; },
    sync: () => { if (dirty) { dirty = false; rebuild(); } },
    stats: () => ({ ...stats, dirty }),
  };
}
