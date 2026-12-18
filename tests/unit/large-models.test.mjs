import test from 'node:test';
import assert from 'node:assert/strict';
import { writeGlb, parseGlb, geometryGlb } from '../../src/glb.js';
import { dequantizeGlb, needsPlainGeometry } from '../../src/dequantize.js';
import { VertexIndex, EdgeIndex, faceVertexIds } from '../../src/vertex-index.js';
import { unpackPaintInput, packPaintResult } from '../../src/paint-pack.js';
import { paintSurface, surfaceGraph } from '../../src/surface.js';
import { PAINT_LIMITS } from '../../src/paint-core.js';
import { snapshot } from '../../src/snapshot.js';
import { quantizedGlb } from '../quantized-fixture.mjs';

const floats = (doc, accessor) => { const a = doc.json.accessors[accessor], v = doc.json.bufferViews[a.bufferView]; return [...new Float32Array(doc.bin.slice(v.byteOffset, v.byteOffset + v.byteLength).buffer)]; };

test('quantized positions and normals become standard float accessors', () => {
  const source = quantizedGlb(); assert.equal(needsPlainGeometry(parseGlb(source).json), true);
  const doc = parseGlb(dequantizeGlb(source)), position = doc.json.accessors[0];
  assert.equal(position.componentType, 5126); assert.equal(position.normalized, undefined);
  assert.deepEqual(position.min, [0, -1, 0]); assert.deepEqual(position.max, [1, 0, 0]);
  assert.deepEqual(floats(doc, 0), [0, 0, 0, 1, 0, 0, 0, -1, 0]);
  const normals = floats(doc, 1); for (let i = 0; i < 9; i += 3) assert.ok(Math.abs(Math.hypot(normals[i], normals[i + 1], normals[i + 2]) - 1) < 1e-6);
  assert.equal(doc.json.extensionsUsed, undefined); assert.equal(doc.json.extensionsRequired, undefined);
  // Untouched data, node transforms and view indices survive.
  assert.deepEqual(doc.json.nodes[0].scale, [2, 2, 2]); assert.equal(doc.json.accessors[2].bufferView, 2);
  const view = doc.json.bufferViews[2]; assert.deepEqual([...new Uint16Array(doc.bin.slice(view.byteOffset, view.byteOffset + 6).buffer)], [0, 1, 2]);
  assert.equal(needsPlainGeometry(doc.json), false);
});
test('a plain GLB is returned byte for byte; external or sparse data is left alone', () => {
  const plain = geometryGlb([{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] }]); assert.equal(dequantizeGlb(plain), plain);
  const { json, bin } = parseGlb(quantizedGlb()); json.accessors[0].sparse = { count: 1, indices: { bufferView: 2, componentType: 5123 }, values: { bufferView: 0 } };
  const sparse = writeGlb(json, bin); assert.equal(dequantizeGlb(sparse), sparse);
});
test('out-of-bounds quantized accessors are rejected', () => {
  const { json, bin } = parseGlb(quantizedGlb()); json.accessors[0].count = 99; assert.throws(() => dequantizeGlb(writeGlb(json, bin)), /out of bounds/);
});
test('vertex and edge indices weld exact positions per group only', () => {
  const index = new VertexIndex(1), a = index.id(0, 1, 2, 3);
  assert.equal(index.id(0, 1, 2, 3), a); assert.notEqual(index.id(1, 1, 2, 3), a); assert.notEqual(index.id(0, 1, 2, 3.0000001), a); assert.equal(index.id(0, 0, 0, 0), index.id(0, -0, 0, -0));
  const seen = new Set(); for (let i = 0; i < 5000; i++) seen.add(index.id(2, i, i * 0.5, -i)); assert.equal(seen.size, 5000);
  for (let i = 0; i < 5000; i++) assert.ok(seen.has(index.id(2, i, i * 0.5, -i)));
  const edges = new EdgeIndex(1); assert.equal(edges.id(4, 9), edges.id(9, 4)); assert.notEqual(edges.id(4, 9), edges.id(4, 8));
  for (let i = 0; i < 3000; i++) assert.equal(edges.id(i, i + 1), edges.id(i + 1, i));
  const v = (x, y) => ({ p: [x, y, 0] }), ids = faceVertexIds([{ v: [v(0, 0), v(1, 0), v(0, 1)], group: 'a' }, { v: [v(1, 0), v(0, 1), v(1, 1)], group: 'a' }, { v: [v(0, 0), v(1, 0), v(0, 1)], group: 'b' }]);
  assert.equal(ids[1], ids[3]); assert.equal(ids[2], ids[4]); assert.notEqual(ids[0], ids[6]);
});
test('typed paint hand-off shares vertices and round-trips through the pipeline', () => {
  const packed = { positions: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]), uvs: new Float64Array([0, 0, 1, 0, 0, 1, 1, 1]), linears: new Float64Array([1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1]), indices: new Uint32Array([0, 1, 2, 1, 3, 2]), faceGroups: new Uint32Array([0, 0]), faceMaterials: new Uint16Array([0, 0]), groupNames: ['0.0:0'] };
  const triangles = unpackPaintInput(packed); assert.equal(triangles.length, 2); assert.equal(triangles[0].v[1], triangles[1].v[0]); assert.equal(surfaceGraph(triangles).edges.length, 1);
  const result = packPaintResult(paintSurface(triangles, [{ linear: [1, 1, 1] }], { count: 2, levels: 2 }));
  assert.equal(result.positions.length, result.labels.length * 9); assert.equal(result.faceGroups.length, result.labels.length); assert.deepEqual(result.groupNames, ['0.0:0']);
  assert.ok(result.labels.includes(0) && result.labels.includes(1));
  assert.throws(() => unpackPaintInput({ ...packed, indices: new Uint32Array([0, 1, 9, 1, 3, 2]) }), /Malformed/);
});
test('paint and snapshot budgets explain themselves', () => {
  assert.ok(PAINT_LIMITS.input >= 500000 && PAINT_LIMITS.output >= PAINT_LIMITS.input);
  const attr = (array, size) => ({ count: array.length / size, getX: i => array[i * size], getY: i => array[i * size + 1], getZ: i => array[i * size + 2] });
  const root = { children: [{ isMesh: true, visible: true, children: [], geometry: { attributes: { position: attr([0, 0, 0, 1, 0, 0, 0, 1, 0], 3) } }, material: { visible: true } }] };
  assert.throws(() => snapshot(root, { maxTriangles: 0, limitMessage: 'Reduce the mesh first' }), /Reduce the mesh first/);
  const out = snapshot(root, { withAttributes: true }); assert.deepEqual(out[0].sourceIndex, [0, 1, 2]); assert.equal(out[0].instance, 0);
});
