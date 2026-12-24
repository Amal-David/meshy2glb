import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMesh, describeMesh } from '../../src/mesh-check.js';

const faces = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
const cube = (shift = 0, triangles = faces) => ({ positions: [[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]].flatMap(([x, y, z]) => [x + shift, y, z]), indices: triangles.flat() });
const summary = ({ closed, openEdges, sharedEdges, flippedEdges, pieces }) => ({ closed, openEdges, sharedEdges, flippedEdges, pieces });
const sound = { closed: true, openEdges: 0, sharedEdges: 0, flippedEdges: 0, pieces: 1 };

test('a closed cube is sound and has its volume, wherever it stands', () => {
  for (const shift of [0, 1e6]) {
    const result = checkMesh([cube(shift)]);
    assert.deepEqual(summary(result), sound);
    assert.ok(Math.abs(result.volume - 1) < 1e-6);
    assert.equal(result.badEdges.length + result.looseFaces.length, 0);
  }
});

test('a solid split into one mesh per material, with unshared corners, is still closed', () => {
  const soup = triangles => { const mesh = cube(0, triangles); return { positions: mesh.indices.flatMap(i => mesh.positions.slice(i * 3, i * 3 + 3)), indices: mesh.indices.map((_, i) => i) }; };
  assert.deepEqual(summary(checkMesh([soup(faces.slice(0, 5)), soup(faces.slice(5))])), sound);
});

test('corners apart by rounding join; corners apart by a visible gap do not', () => {
  const split = gap => { const mesh = cube(0, faces.slice(0, 2)), rest = cube(0, faces.slice(2)); mesh.positions = mesh.positions.map(v => v + gap); return checkMesh([mesh, rest]); };
  for (const gap of [1e-16, -1e-16, 5e-7, -5e-7]) assert.deepEqual(summary(split(gap)), sound);
  assert.equal(split(1e-4).openEdges, 8);
});

test('a hole is reported with the edges around it and no volume', () => {
  const result = checkMesh([cube(0, faces.slice(1))]);
  assert.deepEqual(summary(result), { ...sound, closed: false, openEdges: 3 });
  assert.equal(result.volume, null);
  // The missing triangle's corners, each on two of the three edges.
  const ends = []; for (let i = 0; i < result.badEdges.length; i += 3) ends.push(result.badEdges.slice(i, i + 3).join());
  assert.deepEqual(ends.sort(), ['0,0,0', '0,0,0', '1,0,0', '1,0,0', '1,1,0', '1,1,0']);
});

test('a face wound the wrong way flips its three edges', () => {
  assert.deepEqual(summary(checkMesh([cube(0, [[0,1,2], ...faces.slice(1)])])), { ...sound, closed: false, flippedEdges: 3 });
});

test('a fin on a closed cube makes one shared edge and two open ones', () => {
  const mesh = cube(); mesh.positions.push(0.5, -1, -1); mesh.indices.push(0, 1, 8);
  assert.deepEqual(summary(checkMesh([mesh])), { ...sound, closed: false, openEdges: 2, sharedEdges: 1 });
});

test('separate closed pieces stay closed, and the smaller one is the loose one', () => {
  const tetra = { positions: [5,0,0, 6,0,0, 5,1,0, 5,0,1], indices: [0,2,1, 0,1,3, 0,3,2, 1,2,3] };
  const result = checkMesh([tetra, cube()]);
  assert.deepEqual(summary(result), { ...sound, pieces: 2 });
  assert.equal(result.looseFaces.length, 4 * 9);
  assert.ok(result.looseFaces.every((v, i) => i % 3 || v + result.origin[0] >= 5));
});

test('the drawing limit trims what is drawn, never the counts', () => {
  const apart = [cube(0, faces.slice(1)), cube(5)], full = checkMesh(apart), limited = checkMesh(apart, 2);
  assert.deepEqual(summary(limited), summary(full));
  assert.deepEqual([full.partial, full.badEdges.length / 6, full.looseFaces.length / 9], [false, 3, 11]);
  assert.deepEqual([limited.partial, limited.badEdges.length / 6, limited.looseFaces.length / 9], [true, 2, 2]);
  assert.equal(checkMesh([cube(0, faces.slice(1))], 0).closed, false);
});

test('an inward piece among outward ones withholds the volume instead of being subtracted', () => {
  const inside = cube(5, faces.map(([a, b, c]) => [a, c, b])), result = checkMesh([cube(), inside]);
  assert.deepEqual([result.closed, result.pieces, result.inward, result.volume], [true, 2, 1, null]);
  assert.match(describeMesh(result), /1 piece faces inward/);
  assert.ok(Math.abs(checkMesh([cube(), cube(5)]).volume - 2) < 1e-9);
});

test('inside-out solids are reported; collapsed triangles are ignored', () => {
  const inward = checkMesh([cube(0, faces.map(([a, b, c]) => [a, c, b]))]);
  assert.deepEqual([inward.closed, inward.inward, inward.volume], [true, 1, null]); assert.match(describeMesh(inward), /point inward/);
  assert.deepEqual(summary(checkMesh([cube(0, [...faces, [0, 0, 1]])])), sound);
  assert.equal(checkMesh([cube(0, [[0, 0, 1]])]).closed, false);
});
