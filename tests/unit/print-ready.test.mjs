import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { checkMesh } from '../../src/mesh-check.js';
import { checkPrint } from '../../src/print-check.js';
import { repairMeshes } from '../../src/mesh-repair.js';
import { bestDown, faceDown } from '../../src/orient.js';
import { flattenBase } from '../../src/flat-base.js';
import { liveClips, editModel, meshParts, turnModel } from '../../src/mesh-edit.js';
import { bounds } from '../../src/print.js';
import { exportModel } from '../../src/export.js';
import { readDocument } from '../../src/vendor/three-mf/index.js';
import { unzipSync } from '../../src/vendor/three-mf/chunk-5WIV2BUJ.js';

const solid = (geometry, material = new THREE.MeshStandardMaterial()) => { const root = new THREE.Group(), mesh = new THREE.Mesh(geometry, material); mesh.name = 'part'; root.add(mesh); return root; };
const near = (a, b, tolerance) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not ${b}`);
const cut = (root, height) => { const { parts, apply } = editModel(root, true), { parts: results, plane, contact } = flattenBase(parts, { height }); return { model: apply(results, plane), plane, contact }; };
// Unlike checkMesh, also for a model with a hollow.
const volumeOf = root => meshParts(root).reduce((sum, { positions: p, indices }) => { for (let i = 0; i < indices.length; i += 3) sum += new THREE.Vector3(...p.subarray(indices[i] * 3, indices[i] * 3 + 3)).dot(new THREE.Vector3(...p.subarray(indices[i + 1] * 3, indices[i + 1] * 3 + 3)).cross(new THREE.Vector3(...p.subarray(indices[i + 2] * 3, indices[i + 2] * 3 + 3)))) / 6; return sum; }, 0);
const lowest = parts => Math.min(...parts.map(part => bounds(part.positions).min[1]));

test('auto-orient stands a table on its top instead of on its legs, and reports what it saves', () => {
  const root = new THREE.Group(), add = (w, h, d, x, y, z) => { const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d)); mesh.position.set(x, y, z); root.add(mesh); };
  add(4, 0.2, 4, 0, 2.1, 0); for (const x of [-1.8, 1.8]) for (const z of [-1.8, 1.8]) add(0.2, 2, 0.2, x, 1, z);
  const result = bestDown(meshParts(root), { scale: 10 }); assert.equal(result.turned, true); near(result.down[1], 1, 1e-9);
  const print = object => checkPrint(meshParts(object), { scale: 10, minWall: 0.8 }).overhangArea;
  near(print(root), result.before, 1e-6); assert.ok(result.before > 15); near(print(turnModel(root, result.down)), result.after, 1e-6); near(result.after, 0.16, 1e-6); // the leg ends, which touch the top
});

test('auto-orient keeps a pose that is already best, and never adds overhang', () => {
  assert.equal(bestDown(meshParts(solid(new THREE.BoxGeometry(1, 1, 1))), { scale: 100 }).turned, false);
  const torus = solid(new THREE.TorusKnotGeometry(1, 0.3, 90, 12)), turn = new THREE.Quaternion();
  for (let i = 1; i < 12; i++) {
    torus.quaternion.copy(turn.setFromEuler(new THREE.Euler(i, i * 2.3, i * 0.7))); const parts = meshParts(torus), { down } = bestDown(parts, { scale: 50 });
    const at = object => checkPrint(meshParts(object), { scale: 50, minWall: 50 }).overhangArea; assert.ok(at(turnModel(torus, down)) <= at(torus) * (1 + 1e-6));
  }
});

test('auto-orient does not balance a box on its corner to save overhang', () => {
  // Lying on a rounded side: a corner down would have no overhang past 45° at all.
  const root = solid(new THREE.CapsuleGeometry(0.4, 1.5, 12, 32)), box = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.3, 1.6)); box.position.y = 0.2; root.add(box);
  const { down } = bestDown(meshParts(root), { scale: 40 }), low = lowest(meshParts(turnModel(root, down)));
  let foot = 0; for (const { positions } of meshParts(turnModel(root, down))) for (let i = 1; i < positions.length; i += 3) if (positions[i] < low + 0.03) foot++;
  assert.ok(foot >= 4 && Math.max(...down.map(Math.abs)) > 0.99, `${down}`);
});

test('a picked face ends up flat on the bed, whatever turns came before', () => {
  let model = solid(new THREE.OctahedronGeometry(1)); const clip = new THREE.AnimationClip('move', 1, [new THREE.VectorKeyframeTrack('part.position', [0, 1], [0, 0, 0, 1, 0, 0])]);
  for (const normal of [[1, 1, 1], [-1, 1, -1]].map(n => n.map(v => v / Math.sqrt(3)))) {
    const at = new THREE.Vector3(...normal).applyQuaternion(model.quaternion), { down } = faceDown(meshParts(model), { point: at.clone().multiplyScalar(1 / Math.sqrt(3)).toArray(), normal: at.toArray() });
    model = turnModel(model, down); const [{ positions }] = meshParts(model), low = lowest(meshParts(model)); let flat = 0;
    for (let i = 1; i < positions.length; i += 3) if (positions[i] < low + 1e-6) flat++; assert.ok(flat >= 3);
  }
  assert.equal(model.children[0].type, 'Group', 'repeated turns share one node'); assert.ok(THREE.PropertyBinding.findNode(model, THREE.PropertyBinding.parseTrackName(clip.tracks[0].name).nodeName));
});

test('a flat base cuts a cube on its corner to a triangle, and keeps texture and materials in place', () => {
  const root = solid(new THREE.BoxGeometry(1, 1, 1), Array.from({ length: 6 }, () => new THREE.MeshStandardMaterial()));
  const standing = turnModel(root, [1, 1, 1].map(v => v / Math.sqrt(3))), height = 0.2, { model, plane, contact } = cut(standing, height), parts = meshParts(model), result = checkMesh(parts);
  assert.equal(result.closed, true); near(result.volume, 1 - Math.sqrt(3) / 2 * height ** 3, 1e-6); near(contact, Math.sqrt(3) * 1.5 * height ** 2, 1e-6); near(lowest(parts), plane, 1e-6);
  const { geometry } = model.getObjectByName('part'); assert.equal(geometry.groups.length, 6);
  // On every remaining side face, texture coordinates still follow position as they did on the cube.
  const { position: p, uv, normal: n } = geometry.attributes; let checkedCorners = 0;
  for (let v = 0; v < p.count; v++) if (n.getZ(v) > 0.999) { near(uv.getX(v), p.getX(v) + 0.5, 1e-6); near(uv.getY(v), p.getY(v) + 0.5, 1e-6); checkedCorners++; }
  assert.ok(checkedCorners >= 4);
});

test('a flat base handles walls, undercuts, hollows and pieces under the plane', () => {
  const sphere = (r, y = 0) => { const g = new THREE.SphereGeometry(r, 48, 32); g.translate(0, y, 0); return g; }, inside = sphere(0.7); inside.index.array.reverse();
  const cap = h => Math.PI * h * h * (3 - h) / 3, volume = r => volumeOf(solid(sphere(r)));
  const models = {
    ball: [solid(sphere(1)), 0.1, volume(1) - cap(0.1)], wall: [solid(new THREE.BoxGeometry(1, 1, 1, 5, 40, 5)), 0.11, 0.89],
    hollow: [solid(sphere(1)).add(...solid(inside).children), 0.2, volume(1) - volume(0.7) - cap(0.2)],
    'cut hollow': [solid(sphere(1)).add(...solid(inside).children), 0.5, volume(1) - volume(0.7) - cap(0.5) + 0.7 ** 3 * cap(0.2 / 0.7)],
    pebble: [solid(sphere(1)).add(...solid(sphere(0.02, -1.5)).children), 0.55, volume(1) - cap(0.03)],
    torus: [solid(new THREE.TorusGeometry(1, 0.3, 40, 80)), 0.1], knot: [solid(new THREE.TorusKnotGeometry(1, 0.3, 160, 16)), 0.2]
  };
  for (const [name, [root, height, expected]] of Object.entries(models)) {
    const before = volumeOf(root), { model, contact } = cut(root, height), parts = meshParts(model), after = checkMesh(parts);
    assert.equal(after.closed, true, name); assert.ok(contact > 0, name); assert.ok(volumeOf(model) < before, name); if (expected) near(volumeOf(model), expected, 0.004);
    const print = checkPrint(parts, { scale: 50, minWall: 50 }), repaired = repairMeshes(editModel(model).parts, { small: 0.001 });
    assert.ok(print.overhangArea <= checkPrint(meshParts(root), { scale: 50, minWall: 50 }).overhangArea + 1e-9, name);
    assert.equal(checkMesh(meshParts(model).map((part, i) => ({ ...part, indices: repaired.parts[i].indices }))).closed, true, `${name} stays closed after a repair`);
  }
});

test('a flat base is refused where it cannot be right', () => {
  assert.throws(() => cut(solid(new THREE.BoxGeometry(1, 1, 1)), 0.6), /half of the model/); assert.throws(() => cut(solid(new THREE.BoxGeometry(1, 1, 1)), 0), /above zero/);
  const morphing = new THREE.BoxGeometry(1, 1, 1); morphing.morphAttributes.position = [morphing.attributes.position.clone()]; const root = solid(morphing); root.children[0].updateMorphTargets();
  assert.throws(() => cut(root, 0.1), /rigged or morphing/);
});

test('plain 3MF is one closed, unpainted body in millimeters on the bed, joined across materials', async () => {
  const root = new THREE.Group(); // a cube the way loaders deliver it: one mesh per material, corners doubled
  const cube = new THREE.BoxGeometry(1, 2, 1).toNonIndexed(), positions = cube.attributes.position.array;
  for (const [from, to] of [[0, 54], [54, 108]]) root.add(new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(positions.slice(from, to), 3)), new THREE.MeshStandardMaterial()));
  const bytes = await exportModel({ object: root }, { format: '3mf-plain', scale: 10, bed: [200, 100, 100] }), doc = readDocument(bytes, 'plain.3mf');
  assert.equal(doc.sourceTriangles, 12); assert.doesNotMatch(Object.values(unzipSync(bytes)).map(file => new TextDecoder().decode(file)).join(), /paint_color|mmu_segmentation/);
  const [{ mesh }] = doc.objects.flatMap(object => object.parts), box = bounds(mesh.vertices); assert.equal(mesh.vertices.length, 24); near(checkMesh([{ positions: mesh.vertices, indices: mesh.triangles }]).volume, 2000, 1e-6);
  assert.deepEqual(box.extent, [10, 10, 20]);
});

test('a clip that moves the root leaves the turn for printing alone', () => {
  const root = solid(new THREE.BoxGeometry(1, 2, 1)), still = new THREE.Quaternion(), clip = new THREE.AnimationClip('spin', 1, [new THREE.QuaternionKeyframeTrack('.quaternion', [0, 1], [...still, ...still])]);
  let turned = turnModel(root, [1, 0, 0]), clips = liveClips(turned, [clip]); turned = turnModel(turned, [0, 0, 1]); clips = liveClips(turned, clips); const before = turned.quaternion.clone();
  assert.ok(before.angleTo(still) > 1); const mixer = new THREE.AnimationMixer(turned); mixer.clipAction(clips[0]).play(); mixer.update(0.5); assert.ok(turned.quaternion.angleTo(before) < 1e-6); assert.equal(clip.tracks[0].name, '.quaternion');
});
