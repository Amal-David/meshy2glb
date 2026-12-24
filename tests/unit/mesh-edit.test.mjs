import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMesh } from '../../src/mesh-check.js';
import { repairMeshes } from '../../src/mesh-repair.js';
import { reduceMeshes } from '../../src/mesh-reduce.js';
import { checkPrint } from '../../src/print-check.js';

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
