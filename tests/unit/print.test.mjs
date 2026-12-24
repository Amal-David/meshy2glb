import test from 'node:test';
import assert from 'node:assert/strict';
import { PRINTERS, printerById, colorLimit, colorAdvice, printSize, fitsBed, fitScale, bounds, placement, placed, weld, splitByColor, stlBytes, zip } from '../../src/print.js';
import { painted3mf, colorBodies, coloredStlZip } from '../../src/paint-adapter.js';
import { readDocument, createDocument, writeDocument, identity } from '../../src/vendor/three-mf/index.js';
import { write3mf } from '../../src/print-3mf.js';
import { unzipSync } from '../../src/vendor/three-mf/chunk-5WIV2BUJ.js';
import { unpackPaintInput, packPaintResult } from '../../src/paint-pack.js';
import { paintSurface } from '../../src/surface.js';

// Unit cube, Y up: the +Z side green, the -Y side blue, the rest red.
const corners = [[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]];
const faces = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
const cube = (labels = [0,0,1,1,2,2,0,0,0,0,0,0]) => ({ positions: new Float64Array(faces.flatMap(f => f.flatMap(i => corners[i]))), faceGroups: new Uint32Array(12), labels: new Uint8Array(labels), palette: [[1,0,0],[0,1,0],[0,0,1]] });
function closed(body) {
  const seen = new Map(), t = body.triangles;
  for (let i = 0; i < t.length; i += 3) for (let e = 0; e < 3; e++) { const key = t[i + e] + '>' + t[i + (e + 1) % 3]; seen.set(key, (seen.get(key) ?? 0) + 1); }
  for (const [key, uses] of seen) { const [a, b] = key.split('>'); if (uses !== 1 || seen.get(b + '>' + a) !== 1) return false; }
  return true;
}
function volume(body) {
  const v = body.vertices, t = body.triangles; let sum = 0;
  for (let i = 0; i < t.length; i += 3) { const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3; sum += (v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1]) - v[a + 1] * (v[b] * v[c + 2] - v[b + 2] * v[c]) + v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c])) / 6; }
  return sum;
}

test('printer presets cap colors only where the slot count is fixed', () => {
  assert.ok(PRINTERS.length >= 6);
  for (const printer of PRINTERS) { assert.equal(printer.bed.length, 3); assert.ok(printer.bed.every(v => v > 0)); assert.ok(['prusa', 'bambu', 'orca'].includes(printer.slicer)); }
  assert.equal(colorLimit(printerById('snapmaker-u1')), 4);
  assert.equal(colorLimit(printerById('snapmaker-j1')), 2);
  assert.equal(colorLimit(printerById('bambu-256')), 16);
  assert.equal(colorLimit(null), 16);
  assert.equal(printerById('nope'), null);
  assert.match(colorAdvice(printerById('bambu-256'), 6), /6 colors need 2 AMS units/);
  assert.doesNotMatch(colorAdvice(printerById('bambu-256'), 4), /need/);
  assert.match(colorAdvice(printerById('snapmaker-j1'), 2), /one body per color/);
  assert.equal(colorAdvice(null, 4), '');
});

test('print size maps Y-up model units to Z-up millimeters and checks the bed', () => {
  assert.deepEqual(printSize([1, 2, 3], 10), [10, 30, 20]);
  assert.equal(fitsBed([300, 200, 100], [200, 300, 200]), true, 'a quarter turn on the bed is allowed');
  assert.equal(fitsBed([100, 100, 201], [200, 300, 200]), false, 'height is never traded for bed width');
  assert.equal(fitScale([1, 2, 1], [256, 256, 256]), 128);
  assert.equal(fitScale([1, 1, 3], [300, 200, 200]), 100);
  assert.equal(fitsBed(printSize([1, 2, 1], fitScale([1, 2, 1], [256, 256, 256])), [256, 256, 256]), true);
  assert.equal(fitsBed(printSize([1, 2, 1], 128.5), [256, 256, 256]), false);
});

test('placement rests the model on the bed and centers it', () => {
  const positions = [-1, 2, 5, 3, 4, 9], box = bounds(positions);
  assert.deepEqual(box.extent, [4, 2, 4]);
  const onBed = bounds(placed(positions, placement(box, 10, [200, 100, 300])));
  assert.deepEqual(onBed.min, [80, 30, 0]); assert.deepEqual(onBed.max, [120, 70, 20]);
  const free = bounds(placed(positions, placement(box, 10)));
  assert.deepEqual(free.min, [-20, -20, 0]); assert.deepEqual(free.max, [20, 20, 20]);
});

test('each color body is a closed, outward-facing solid', () => {
  const result = cube(), bodies = splitByColor(result, 0.1);
  assert.deepEqual(bodies.map(b => [b.label, b.base]), [[0, true], [1, false], [2, false]]);
  assert.equal(bodies[0].triangles.length / 3, 12);
  for (const body of bodies) { assert.equal(closed(body), true); assert.ok(volume(body) > 0); }
  assert.ok(Math.abs(volume(bodies[0]) - 1) < 1e-12);
  assert.ok(volume(bodies[1]) < 0.1 && volume(bodies[1]) > 0.03);
  assert.throws(() => splitByColor(result, 0), /color depth/);
  // One color: the whole model and nothing else.
  assert.equal(splitByColor(cube(new Array(12).fill(1)), 0.1).length, 1);
  // Unused palette entries produce no body.
  assert.deepEqual(splitByColor(cube([0,0,2,2,0,0,0,0,0,0,0,0]), 0.1).map(b => b.label), [0, 2]);
});

test('separate source objects are never joined', () => {
  const result = cube(); result.faceGroups = new Uint32Array([0,0,0,0,0,0,1,1,1,1,1,1]);
  assert.equal(weld(result).positions.length / 3, 16);
  for (const body of splitByColor(result, 0.05).slice(1)) assert.equal(closed(body), true);
});

test('per-color 3MF assigns one filament per body for every slicer target', async () => {
  for (const slicer of ['prusa', 'bambu', 'orca']) {
    const doc = readDocument(await painted3mf(cube(), 100, slicer, { parts: true, depthMm: 2, bed: [256, 256, 256] }), 'parts.3mf');
    const parts = doc.objects[0].parts;
    assert.deepEqual(parts.map(p => p.defaultRegion), [1, 2, 3]);
    assert.equal(parts[0].mesh.triangles.length / 3, 12);
    const box = bounds(parts[0].mesh.vertices);
    assert.deepEqual(box.min.map(Math.round), [78, 78, 0]); assert.deepEqual(box.max.map(Math.round), [178, 178, 100]);
  }
});

test('painted 3MF keeps paint data and is placed on the bed in millimeters', async () => {
  const doc = readDocument(await painted3mf(cube(), 50, 'bambu'), 'paint.3mf'), part = doc.objects[0].parts[0];
  assert.equal(doc.paintedTriangles, 12);
  const box = bounds(part.mesh.vertices);
  assert.deepEqual(box.min.map(Math.round), [-25, -25, 0]); assert.deepEqual(box.max.map(Math.round), [25, 25, 50]);
  await assert.rejects(painted3mf(cube(), 0, 'bambu'), /valid millimeters/);
  await assert.rejects(painted3mf(cube(), 10, 'cura'), /Unsupported slicer/);
});

test('STL per color is a readable ZIP of aligned binary STLs', () => {
  const files = unzipSync(coloredStlZip(cube(), 100, { depthMm: 1 })), names = Object.keys(files);
  assert.deepEqual(names, ['01-base-ff0000.stl', '02-color-00ff00.stl', '03-color-0000ff.stl']);
  for (const name of names) { const bytes = files[name]; assert.equal(bytes.length, 84 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(80, true) * 50); }
  assert.equal(colorBodies(cube(), 100, { depthMm: 1 })[0].color, '#ff0000');
  assert.throws(() => colorBodies(cube(), 100, { depthMm: -1 }), /color depth/);
  assert.deepEqual(Object.keys(unzipSync(zip([{ name: 'ü.txt', bytes: new Uint8Array([1, 2, 3]) }]))), ['ü.txt']);
});

test('bodies from a traced, checkered sphere stay closed where patches touch at a point', () => {
  const W = 24, H = 12, positions = [], uvs = [], linears = [], indices = [];
  for (let j = 0; j <= H; j++) for (let i = 0; i <= W; i++) {
    const seam = i === W ? 0 : i, theta = seam / W * 2 * Math.PI, phi = j / H * Math.PI, pole = j === 0 || j === H;
    positions.push(pole ? 0 : Math.sin(phi) * Math.cos(theta), pole ? (j ? -1 : 1) : Math.cos(phi), pole ? 0 : Math.sin(phi) * Math.sin(theta)); uvs.push(i / W, j / H); linears.push(1, 1, 1);
  }
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) { const a = j * (W + 1) + i, b = a + 1, c = a + W + 1, d = c + 1; if (j > 0) indices.push(a, b, c); if (j < H - 1) indices.push(b, d, c); }
  const count = indices.length / 3, size = 64, data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set([[230, 40, 40, 255], [40, 200, 60, 255], [40, 60, 220, 255]][(Math.floor(x / 11) + Math.floor(y / 13)) % 3], (y * size + x) * 4);
  const materials = [{ linear: [1, 1, 1], texture: { width: size, height: size, data, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], wrapS: 1001, wrapT: 1001, flipY: false, srgb: true, nearest: true } }];
  const triangles = unpackPaintInput({ positions: new Float64Array(positions), uvs: new Float64Array(uvs), linears: new Float64Array(linears), indices: new Uint32Array(indices), faceGroups: new Uint32Array(count), faceMaterials: new Uint16Array(count), groupNames: ['sphere'] });
  const bodies = splitByColor(packPaintResult(paintSurface(triangles, materials, { count: 3, levels: 1, strength: 0.35 })), 0.03);
  assert.equal(bodies.length, 3);
  for (const body of bodies) { assert.equal(closed(body), true); assert.ok(volume(body) > 0); }
});

test('the streaming 3MF writer matches the vendored writer byte for byte', () => {
  const solid = shift => ({ vertices: [shift, 0, 0, 10.5 + shift, 0, 0, shift, 10, 0, shift, 0.25, 10], triangles: [0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2] });
  const cases = [[{ name: 'Painted surface', ...solid(0), regions: new Uint8Array([1, 3, 3, 16]) }], [{ name: 'a', ...solid(0), defaultRegion: 2 }, { name: 'b', ...solid(5), defaultRegion: 1 }, { name: 'c & <d>', ...solid(7), defaultRegion: 5 }]];
  const palette = ['#ff0000', '#00ff00', '#0000ff'];
  for (const parts of cases) for (const target of ['prusa', 'bambu', 'orca']) {
    const vendored = createDocument([{ id: 'model', name: 'Painted model', printable: true, transform: identity(), overrides: {}, parts: parts.map((part, i) => ({ id: 'model/' + i, name: part.name, kind: 'ModelPart', mesh: { vertices: part.vertices, triangles: part.triangles }, paint: Array.from({ length: 4 }, (_, k) => ({ region: part.regions ? part.regions[k] : 0 })), transform: identity(), overrides: {}, ...(part.defaultRegion === undefined ? {} : { defaultRegion: part.defaultRegion }) })) }], palette);
    const slow = unzipSync(writeDocument(vendored, { mode: 'create', target }).bytes), fast = unzipSync(write3mf(parts, palette, target));
    assert.deepEqual(Object.keys(fast).sort(), Object.keys(slow).sort());
    for (const key of Object.keys(slow)) assert.equal(new TextDecoder().decode(fast[key]), new TextDecoder().decode(slow[key]), `${target} ${key}`);
  }
});

test('a painted triangle whose corners join is left out, and the rest still exports closed', async () => {
  const whole = cube(), result = { ...whole, positions: [...whole.positions], labels: [...whole.labels], faceGroups: [...whole.faceGroups] };
  // A sliver along an edge that both neighbors already share.
  result.positions.splice(9, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0); result.labels.splice(1, 0, 1); result.faceGroups.splice(1, 0, 0);
  const painted = readDocument(await painted3mf(result, 50, 'bambu'), 'paint.3mf'), clean = readDocument(await painted3mf(whole, 50, 'bambu'), 'paint.3mf');
  assert.equal(painted.paintedTriangles, 12); assert.deepEqual(painted.objects[0].parts[0].mesh, clean.objects[0].parts[0].mesh);
  assert.deepEqual(colorBodies(result, 100, { depthMm: 2 }), colorBodies(whole, 100, { depthMm: 2 }));
});
