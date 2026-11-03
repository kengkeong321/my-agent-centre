// Static batching for the 3D office (renderer/office-batch.js): what is merged, what is left alone,
// and that the merged triangles land where the originals were.
const test = require('node:test');
const assert = require('node:assert/strict');

const load = async () => ({ THREE: await import('../node_modules/three/build/three.module.js'), ...(await import('../renderer/office-batch.js')) });

function room(THREE) {
  const scene = new THREE.Scene();
  const box = new THREE.BoxGeometry(1, 1, 1);
  const wood = new THREE.MeshStandardMaterial({ color: '#c79a68' });
  const dark = new THREE.MeshStandardMaterial({ color: '#1c2027' });
  const pane = new THREE.MeshStandardMaterial({ transparent: true, opacity: 0.2 });
  const add = (parent, m, x, cast = true) => { const b = new THREE.Mesh(box, m); b.position.x = x; b.castShadow = cast; b.receiveShadow = true; parent.add(b); return b; };
  const desk = new THREE.Group();
  desk.position.set(10, 0, 0);
  scene.add(desk);
  const meshes = {
    a: add(desk, wood, 0), b: add(desk, wood, 2), c: add(desk, dark, 4), flat: add(desk, wood, 6, false),
    glass: add(scene, pane, 0),
  };
  const hidden = new THREE.Group();
  hidden.visible = false;
  scene.add(hidden);
  meshes.door = add(hidden, wood, 8);
  const person = new THREE.Group();
  person.userData.dynamic = true;
  scene.add(person);
  meshes.arm = add(person, wood, 9);
  return { scene, meshes, wood, dark };
}

test('collectStatic groups by material and shadow flags, skipping dynamic, hidden and transparent meshes', async () => {
  const { THREE, collectStatic } = await load();
  const { scene, meshes, wood, dark } = room(THREE);
  const groups = collectStatic(scene, null);
  const names = (g) => g.meshes.map((m) => Object.keys(meshes).find((k) => meshes[k] === m)).sort().join(',');
  const byKey = new Map(groups.map((g) => [`${g.material === wood ? 'wood' : g.material === dark ? 'dark' : '?'}|${g.castShadow}`, names(g)]));
  assert.deepEqual([...byKey].sort(), [['dark|true', 'c'], ['wood|false', 'flat'], ['wood|true', 'a,b']]);
});

test('mergeWorld puts every vertex in world space and keeps faces pointing outwards when mirrored', async () => {
  const { THREE, mergeWorld } = await load();
  const box = new THREE.BoxGeometry(1, 1, 1);
  const m = new THREE.MeshBasicMaterial();
  const a = new THREE.Mesh(box, m);
  a.position.set(5, 0, 0);
  const b = new THREE.Mesh(box, m);
  b.position.set(-5, 0, 0);
  b.scale.set(-1, 1, 1); // mirrored
  a.updateMatrixWorld(true);
  b.updateMatrixWorld(true);
  const g = mergeWorld([a, b]);
  const n = box.attributes.position.count;
  assert.equal(g.attributes.position.count, 2 * n);
  assert.equal(g.index.count, 2 * box.index.count);
  const bb = new THREE.Box3().setFromBufferAttribute(g.attributes.position);
  assert.deepEqual([bb.min.x, bb.max.x], [-5.5, 5.5]);
  // Every triangle's winding agrees with its normal, in both copies (the mirrored one is flipped back).
  const p = g.attributes.position;
  const nn = g.attributes.normal;
  const v = [0, 1, 2].map(() => new THREE.Vector3());
  const face = new THREE.Vector3();
  const nrm = new THREE.Vector3();
  for (let i = 0; i < g.index.count; i += 3) {
    v.forEach((x, k) => x.fromBufferAttribute(p, g.index.array[i + k]));
    face.subVectors(v[1], v[0]).cross(new THREE.Vector3().subVectors(v[2], v[0]));
    nrm.fromBufferAttribute(nn, g.index.array[i]);
    assert.ok(face.dot(nrm) > 0, `triangle ${i / 3} faces inwards`);
  }
});

test('makeBatcher draws static meshes merged, hides the originals from the camera, and rebuilds only when marked', async () => {
  const { THREE, makeBatcher, HIDDEN_LAYER } = await load();
  const { scene, meshes } = room(THREE);
  const camera = new THREE.PerspectiveCamera();
  const batch = makeBatcher(scene);
  batch.sync();
  assert.deepEqual(batch.stats(), { meshes: 4, batches: 3, dirty: false });
  for (const k of ['a', 'b', 'c', 'flat']) assert.equal(meshes[k].layers.test(camera.layers), false, `${k} is drawn by the batch`);
  for (const k of ['glass', 'arm', 'door']) assert.equal(meshes[k].layers.test(camera.layers), true, `${k} keeps its own draw`);
  const merged = scene.getObjectByName('static-batch').children;
  const xs = merged.map((m) => { m.geometry.computeBoundingBox(); return m.geometry.boundingBox.max.x; }).sort((p, q) => p - q);
  assert.deepEqual(xs, [14.5, 16.5, 12.5].sort((p, q) => p - q)); // the desk group's offset is baked in

  // A change is picked up only after mark(): the door shows, and the batch takes it over.
  meshes.door.parent.visible = true;
  batch.sync();
  assert.equal(batch.stats().meshes, 4);
  batch.mark();
  batch.sync();
  assert.equal(batch.stats().meshes, 5);
  assert.equal(meshes.door.layers.test(camera.layers), false);
  assert.equal(meshes.door.layers.isEnabled(HIDDEN_LAYER), true);
});
