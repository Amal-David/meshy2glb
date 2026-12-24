import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMesh } from '../../src/mesh-check.js';
import { repairMeshes, describeRepair } from '../../src/mesh-repair.js';
import { reduceMeshes } from '../../src/mesh-reduce.js';
import { checkPrint } from '../../src/print-check.js';
import { editModel, liveClips } from '../../src/mesh-edit.js';
import * as THREE from 'three';

// A closed sphere with a texture seam: the vertices along it are doubled with other UVs.
function sphere({ rows = 24, columns = 48, radius = 1, center = [0, 0, 0] } = {}) {
  const positions = [], attributes = [], indices = [];
  for (let j = 0; j <= rows; j++) for (let i = 0; i <= columns; i++) {
    const theta = i % columns / columns * 2 * Math.PI, phi = j / rows * Math.PI, ring = j % rows ? Math.sin(phi) : 0;
    positions.push(center[0] + radius * ring * Math.cos(theta), center[1] + radius * Math.cos(phi), center[2] - radius * ring * Math.sin(theta)); attributes.push(i / columns, j / rows);
  }
  for (let j = 0; j < rows; j++) for (let i = 0; i < columns; i++) { const a = j * (columns + 1) + i, b = a + 1, c = a + columns + 1, d = c + 1; if (j) indices.push(a, c, b); if (j < rows - 1) indices.push(b, c, d); }
  return { positions, indices, materialIds: indices.slice(0, indices.length / 3).map(() => 0), attributes: Float32Array.from(attributes), stride: 2, weights: [1, 1] };
}
const box = (w, h, d, [x, y, z] = [0, 0, 0]) => ({ positions: [[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]].flatMap(p => [x + p[0] * w, y + p[1] * h, z + p[2] * d]), indices: [0,2,1,0,3,2,4,5,6,4,6,7,0,1,5,0,5,4,1,2,6,1,6,5,2,3,7,2,7,6,3,0,4,3,4,7], materialIds: new Array(12).fill(0) });
const without = (part, drop) => ({ ...part, indices: part.indices.filter((_, i) => !drop.includes(Math.floor(i / 3))), materialIds: part.materialIds.filter((_, t) => !drop.includes(t)) });
const checked = (parts, results) => checkMesh(parts.map((part, i) => ({ positions: part.positions, indices: results[i].indices })));

test('repair leaves a sound mesh as it is', () => {
  const part = sphere(), { report, parts } = repairMeshes([part]);
  assert.deepEqual([...parts[0].indices], part.indices);
  assert.ok(Object.values(report).every(n => n === 0));
});

test('repair closes a small hole, and leaves one larger than the limit open', () => {
  const part = without(sphere(), [500, 501, 502, 503]);
  assert.equal(checkMesh([part]).closed, false);
  const small = repairMeshes([part], { small: 0.2 }), result = checked([part], small.parts);
  assert.equal(result.closed, true); assert.equal(small.report.filledHoles, 1);
  assert.ok(Math.abs(result.volume - checkMesh([sphere()]).volume) < 0.01, 'the filling faces outward');
  assert.equal(checked([part], repairMeshes([part], { small: 0.001 }).parts).closed, false);
});

test('repair removes small loose pieces only, and can be told to keep them', () => {
  const parts = [sphere(), sphere({ radius: 0.01, center: [2, 0, 0], rows: 4, columns: 6 }), sphere({ radius: 0.5, center: [3, 0, 0] })];
  const { report, parts: results } = repairMeshes(parts);
  assert.equal(report.loosePieces, 1); assert.equal(results[1].indices.length, 0); assert.equal(checked(parts, results).pieces, 2);
  assert.equal(checked(parts, repairMeshes(parts, { keepLoose: true }).parts).pieces, 3);
});

test('repair turns wrong faces, cuts fins and drops doubled faces', () => {
  const part = sphere(); for (const t of [10, 300, 301]) [part.indices[t * 3], part.indices[t * 3 + 1]] = [part.indices[t * 3 + 1], part.indices[t * 3]];
  part.positions.push(0, 0, 3); part.indices.push(part.indices[2100], part.indices[2101], part.positions.length / 3 - 1); part.materialIds.push(0);
  part.indices.push(...part.indices.slice(600, 603)); part.materialIds.push(0);
  const { report, parts } = repairMeshes([part], { small: 0.2 }), result = checked([part], parts);
  assert.equal(result.closed, true); assert.equal(result.inward, 0); assert.equal(report.turned, 3); assert.equal(report.collapsed, 1);
  assert.ok(Math.abs(result.volume - checkMesh([sphere()]).volume) < 0.02);
});

test('repair turns a wholly inside-out solid outward and keeps materials with their faces', () => {
  const part = box(1, 1, 1); part.indices.reverse(); part.materialIds = [0,0,1,1,2,2,0,0,1,1,2,2];
  const { parts } = repairMeshes([part]);
  assert.ok(checked([part], parts).volume > 0); assert.deepEqual([...parts[0].materialIds], part.materialIds);
});

test('reduction reaches its target, stays closed and keeps texture coordinates on the surface', async () => {
  const part = sphere({ rows: 60, columns: 120 }), [result] = await reduceMeshes([part], 3000);
  assert.ok(result.materialIds.length <= 3000 && result.materialIds.length > 2700);
  assert.equal(checked([part], [result]).closed, true);
  // Across any face U may span a few columns; a face joined across the seam would span nearly 1.
  for (let t = 0; t < result.indices.length; t += 3) { const u = [0, 1, 2].map(k => part.attributes[result.indices[t + k] * 2]); assert.ok(Math.max(...u) - Math.min(...u) < 0.5); }
  await assert.rejects(reduceMeshes([part], 1e6), /already has/);
});

test('reduction welds unindexed triangles and leaves no gap between materials', async () => {
  const whole = sphere({ rows: 60, columns: 120 }), at = whole.indices;
  const soup = { ...whole, positions: at.flatMap(i => whole.positions.slice(i * 3, i * 3 + 3)), attributes: Float32Array.from(at.flatMap(i => [...whole.attributes.slice(i * 2, i * 2 + 2)])), indices: at.map((_, i) => i), materialIds: whole.materialIds.map((_, t) => t < 6000 ? 0 : 1) };
  const [result] = await reduceMeshes([soup], 4000);
  assert.ok(result.materialIds.length <= 4000); assert.deepEqual([...new Set(result.materialIds)], [0, 1]);
  assert.equal(checked([soup], [result]).openEdges, 0);
});

test('print check finds the underside of a table top but not its feet on the bed', () => {
  // A 100 × 10 × 100 mm top at height 50 on a post, at 10 mm per unit.
  const table = [box(2, 5, 2, [4, 0, 4]), box(10, 1, 10, [0, 5, 0])], result = checkPrint(table, { scale: 10, minWall: 0.8 });
  assert.ok(Math.abs(result.overhangArea - 100) < 1e-9); assert.equal(result.thinArea, 0);
  assert.deepEqual(result.size.map(Math.round), [100, 100, 60]);
  assert.equal(checkPrint([box(1, 1, 1)], { scale: 10, minWall: 0.8 }).overhangArea, 0);
});

test('a wall is thin or not depending on the print size', () => {
  const sheet = [box(10, 10, 0.1)];
  // 100 × 100 × 1 mm, then 50 × 50 × 0.5 mm: both large sides are too thin.
  assert.equal(checkPrint(sheet, { scale: 10, minWall: 0.8 }).thinArea, 0);
  assert.ok(Math.abs(checkPrint(sheet, { scale: 5, minWall: 0.8 }).thinArea - 50) < 1e-9);
  // Two solids 0.5 mm apart have a thin gap, not a thin wall.
  assert.equal(checkPrint([box(10, 10, 10), box(10, 10, 10, [0, 0, 10.05])], { scale: 10, minWall: 0.8 }).thinArea, 0);
  assert.throws(() => checkPrint(sheet, { scale: 0, minWall: 1 }), /print size/);
});

test('thin walls are found the same way in a finely divided mesh', () => {
  const outer = sphere({ rows: 40, columns: 80, radius: 10 }), inner = sphere({ rows: 40, columns: 80, radius: 9.5 }); inner.indices.reverse();
  const shell = checkPrint([outer, inner], { scale: 1, minWall: 0.8 }), thick = checkPrint([outer, inner], { scale: 1, minWall: 0.4 });
  assert.ok(shell.thinArea / shell.area > 0.99); assert.equal(thick.thinArea, 0);
});

const inverted = part => ({ ...part, indices: part.indices.map((_, i, all) => all[i - i % 3 + 2 - i % 3]) });

test('repair leaves solids that touch along an edge whole', () => {
  const cubes = [box(1, 1, 1), box(1, 1, 1, [1, 1, 0])];
  // A large size is for filling holes, and must not dent the cubes.
  for (const small of [0.02, 1]) {
    const { report, parts } = repairMeshes(cubes, { small });
    assert.deepEqual(parts.map(part => [...part.indices]), cubes.map(cube => cube.indices)); assert.equal(report.touching, 1);
    assert.match(describeRepair(report), /1 edge is shared by touching surfaces/);
  }
});

test('repair names the holes it leaves', () => {
  const open = without(box(1, 1, 1), [0, 1]);
  assert.match(describeRepair(repairMeshes([open]).report), /1 hole is larger than the size you set/);
  const whole = sphere(), first = Array.from({ length: 600 }, (_, t) => t), rest = Array.from({ length: whole.materialIds.length - 601 }, (_, t) => t + 601);
  assert.match(describeRepair(repairMeshes([without(whole, [...rest, 600]), without(whole, [...first, 600])], { small: 0.3 }).report), /1 hole runs across two meshes/);
});

test('repair keeps a hollow hollow, and turns every separate inside-out solid', () => {
  const hollow = [inverted(sphere({ radius: 0.8 })), sphere({ rows: 12, columns: 24 })];
  assert.equal(checked(hollow, repairMeshes(hollow).parts).inward, 1);
  const wrong = [inverted(sphere()), inverted(sphere({ radius: 0.5, center: [3, 0, 0] }))];
  assert.equal(checked(wrong, repairMeshes(wrong).parts).inward, 0);
  // A sound cube in the hole of an inside-out ring is not a hollow of the ring.
  const { attributes: { position }, index } = new THREE.TorusGeometry(2, 0.5, 12, 32), ring = { positions: [...position.array], indices: [...index.array], materialIds: new Array(index.count / 3).fill(0) };
  const around = [inverted(ring), box(1, 1, 0.5, [-0.5, -0.5, -0.25])];
  assert.equal(checked(around, repairMeshes(around).parts).inward, 0);
});

test('repair does not turn an open surface, which has no inside', () => {
  // A roof seen from above, whose first corner is its peak.
  const roof = { positions: [0,1,0, 1,0,1, 1,0,-1, -1,0,-1, -1,0,1], indices: [0,1,2, 0,2,3, 0,3,4, 0,4,1], materialIds: [0,0,0,0] };
  assert.deepEqual([...repairMeshes([roof]).parts[0].indices], roof.indices);
  assert.deepEqual([...repairMeshes([inverted(roof)]).parts[0].indices], inverted(roof).indices);
});

// The least agreement between a face and the normals at its corners.
const normalMatch = ({ index, attributes: { position, normal } }) => {
  const [a, b, c, n] = [0, 1, 2, 3].map(() => new THREE.Vector3()); let least = 1;
  for (let i = 0; i < (index ?? position).count; i += 3) {
    const v = [0, 1, 2].map(k => index ? index.getX(i + k) : i + k); a.fromBufferAttribute(position, v[0]); b.fromBufferAttribute(position, v[1]).sub(a); c.fromBufferAttribute(position, v[2]).sub(a); b.cross(c).normalize();
    for (const corner of v) if (b.length()) least = Math.min(least, n.fromBufferAttribute(normal, corner).dot(b));
  }
  return least;
};
const repaired = (geometry, material = new THREE.MeshBasicMaterial()) => { const { parts, apply } = editModel(new THREE.Mesh(geometry, material)); return apply(repairMeshes(parts).parts).geometry; };

test('an edit keeps smooth normals smooth, flat ones flat, and reverses those of turned faces', async () => {
  const ball = new THREE.SphereGeometry(1, 48, 24), smooth = normalMatch(repaired(ball.toNonIndexed())); assert.ok(smooth > 0.9 && smooth < 0.9999);
  const flat = new THREE.BoxGeometry(1, 1, 1, 8, 8, 8).toNonIndexed(), { parts, apply } = editModel(new THREE.Mesh(flat));
  assert.ok(normalMatch(apply(await reduceMeshes(parts, 300)).geometry) > 0.9999);
  const wrong = ball.clone(); wrong.index.array.reverse(); wrong.attributes.normal.array.forEach((v, i, all) => { all[i] = -v; });
  const turned = repaired(wrong); assert.ok(normalMatch(turned) > 0.9); assert.ok(new THREE.Vector3().fromBufferAttribute(turned.attributes.normal, 100).dot(new THREE.Vector3().fromBufferAttribute(turned.attributes.position, 100)) > 0.9);
});

test('reversing normals covers the lowest integer and morph targets', () => {
  // One wrongly wound face of a closed box, whose normals follow the winding.
  const geometry = new THREE.BoxGeometry(), flip = values => values.map((v, i) => i < 12 ? -v : v), normals = flip([...geometry.attributes.normal.array]); geometry.index.array.subarray(0, 6).reverse();
  geometry.setAttribute('normal', new THREE.BufferAttribute(Int8Array.from(normals, v => v < 0 ? -128 : v * 127), 3, true)); geometry.morphAttributes.normal = [new THREE.BufferAttribute(Float32Array.from(normals), 3)];
  const result = repaired(geometry), morph = result.morphAttributes.normal[0]; assert.ok(normalMatch(result) > 0.99);
  for (let i = 0; i < morph.count; i++) assert.ok(Math.abs(morph.getX(i) - result.attributes.normal.getX(i)) < 0.01);
});

test('an edit keeps faces with a hidden material', () => {
  const geometry = new THREE.BoxGeometry(); geometry.clearGroups(); geometry.addGroup(0, 18, 0); geometry.addGroup(18, 18, 1);
  const hidden = new THREE.MeshBasicMaterial(); hidden.visible = false;
  assert.equal(repaired(geometry, [new THREE.MeshBasicMaterial(), hidden]).index.count, 36);
});

test('reduction takes models with many morph targets or texture coordinates', async () => {
  const geometry = new THREE.SphereGeometry(1, 32, 24); geometry.morphAttributes.position = Array.from({ length: 52 }, () => geometry.attributes.position.clone());
  const { parts } = editModel(new THREE.Mesh(geometry)); assert.ok((await reduceMeshes(parts, 500))[0].materialIds.length <= 500);
  const layered = new THREE.SphereGeometry(1, 32, 24); for (let i = 1; i < 16; i++) layered.setAttribute(`uv${i}`, layered.attributes.uv.clone());
  assert.ok((await reduceMeshes(editModel(new THREE.Mesh(layered)).parts, 500))[0].materialIds.length <= 505);
});

test('a wall that tapers to a thin edge is found on large faces', () => {
  const wedge = { positions: [0,0,0, 100,0,0, 100,0,40, 0,0,40, 0,20,0, 100,0.2,0, 100,0.2,40, 0,20,40], indices: [0,1,2,0,2,3,4,7,6,4,6,5,0,4,5,0,5,1,3,2,6,3,6,7,0,3,7,0,7,4,1,5,6,1,6,2] };
  const { thinArea, area } = checkPrint([wedge], { scale: 1, minWall: 0.8 }); assert.ok(thinArea > 0 && thinArea / area < 0.1);
});

test('a hole with a dented outline is filled without folding over', () => {
  // Prisms standing on z = 0 with the top missing. The filling must cover each outline exactly once.
  const outlines = [[[4,0],[2.8,3.5],[-1.2,5.4],[-5,2.4],[-4.1,-2],[-0.3,-1.5],[0.6,-0.8]], Array.from({ length: 14 }, (_, i) => { const r = i % 2 ? 0.35 : 1 + i / 20, a = i / 7 * Math.PI; return [r * Math.cos(a), r * Math.sin(a)]; })];
  for (const outline of outlines) {
    const n = outline.length, positions = [0, 1].flatMap(z => outline.flatMap(p => [...p, z])), sides = outline.flatMap((_, i) => { const j = (i + 1) % n; return [i, j, j + n, i, j + n, i + n]; });
    const part = { positions, indices: sides, materialIds: new Array(n * 2).fill(0) }, { parts } = repairMeshes([part], { small: 1 }), result = checked([part], parts);
    const cross = (a, b, c) => ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2, area = outline.reduce((sum, p, i) => sum + cross([0, 0], p, outline[(i + 1) % n]), 0);
    let covered = 0; for (let t = n * 6; t < parts[0].indices.length; t += 3) covered += Math.abs(cross(...[0, 1, 2].map(k => outline[parts[0].indices[t + k] % n])));
    assert.equal(result.closed, true); assert.ok(Math.abs(covered - area * 2) < 1e-9, `${covered} covered of ${area * 2}`);
  }
});

test('repair leaves a model alone when removing far-off debris would part its seams', () => {
  const cube = box(1, 1, 1), front = without(cube, [2,3,4,5,6,7,8,9,10,11]), rest = without(cube, [0, 1]); front.positions = front.positions.map(v => v + 5e-4);
  const parts = [front, rest, box(0.01, 0.01, 0.01, [1000, 0, 0])], { report, parts: results } = repairMeshes(parts);
  assert.equal(report.worse, true); assert.deepEqual(results, parts);
  // Open edges that go with the debris do not make up for the parted seams.
  const flakes = [0, 1, 2, 3, 4].map(i => ({ positions: [0,0,0, 0.01,0,0, 0,0.01,0].map((v, k) => k % 3 ? v : v + 990 + i), indices: [0, 1, 2], materialIds: [0] }));
  assert.equal(repairMeshes([...parts, ...flakes]).report.worse, true);
  // Here corners near one point join only if the face with the first material comes first.
  const point = x => [x, 0, 0], p = [1, 0, 0], q = [0, 1, 0], r = [0, 0, 1], tetra = { positions: [point(0), p, q, point(7.5e-7), q, r, point(1.5e-6), r, p, p, r, q].flat(), indices: [0,1,2,3,4,5,6,7,8,9,10,11], materialIds: [1, 0, 1, 1] };
  assert.deepEqual(repairMeshes([tetra, flakes[0]]).parts.map(part => part.materialIds.length), [4, 0]);
  // The same debris goes when the seams hold without it.
  const sound = [cube, parts[2]]; assert.deepEqual(repairMeshes(sound).parts.map(part => part.materialIds.length), [12, 0]);
});

test('findings keep their shape far from the origin', () => {
  const far = box(1, 1, 1, [1e8, 1e8, 1e8]), sides = (points, step) => { const out = []; for (let i = 0; i < points.length; i += step) out.push(Math.hypot(...[0, 1, 2].map(k => points[i + 3 + k] - points[i + k]))); return out; };
  const { origin, badEdges } = checkMesh([without(far, [0])]);
  assert.deepEqual(sides(badEdges, 6).map(length => length.toFixed(3)).sort(), ['1.000', '1.000', '1.414']); assert.ok(origin.every(v => Math.abs(v - 1e8) <= 1));
  const print = checkPrint([box(1, 1, 0.01, [1e8, 1e8, 1e8])], { scale: 10, minWall: 0.8 });
  assert.ok(print.thinFaces.length && sides(print.thinFaces, 9).every(length => length > 0.009)); assert.deepEqual(print.origin, [1e8, 1e8, 1e8]);
});

test('an edit drops the animation of a part it removed, and keeps the rest', () => {
  const root = new THREE.Group(), track = name => new THREE.VectorKeyframeTrack(`${name}.position`, [0, 1], [0, 0, 0, 1, 0, 0]);
  for (const [name, size, x] of [['body', 1, 0], ['speck', 0.001, 3]]) { const mesh = new THREE.Mesh(new THREE.BoxGeometry(size, size, size), new THREE.MeshBasicMaterial()); mesh.name = name; mesh.position.x = x; root.add(mesh); }
  const clips = [new THREE.AnimationClip('speck', 1, [track('speck')]), new THREE.AnimationClip('both', 1, [track('body'), track('speck')]), new THREE.AnimationClip('body', 1, [track('body')])];
  const { parts, apply } = editModel(root), result = liveClips(apply(repairMeshes(parts).parts), clips);
  assert.deepEqual(result.map(clip => [clip.name, clip.tracks.map(({ name }) => name)]), [['both', ['body.position']], ['body', ['body.position']]]); assert.equal(result[1], clips[2]);
});
