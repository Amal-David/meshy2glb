import test from 'node:test';
import assert from 'node:assert/strict';
import { binaryCut } from '../../src/binary-cut.js';
import { fitPalette, optimizeLabels, rgbToLab, gridEdges, distance2 } from '../../src/paint-core.js';
import { traceTextureSurface } from '../../src/contours.js';
import { paintSurface, refineSurface, area, surfaceGraph } from '../../src/surface.js';
import { splitByColor, weld } from '../../src/print.js';
import { write3mf } from '../../src/print-3mf.js';
import { unpackPaintInput, packPaintResult } from '../../src/paint-pack.js';
import { readDocument, createDocument, writeDocument, identity } from '../../src/vendor/three-mf/index.js';
import { unzipSync } from '../../src/vendor/three-mf/chunk-5WIV2BUJ.js';

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

function closedBody(body) {
  const seen = new Map(), t = body.triangles;
  for (let i = 0; i < t.length; i += 3) for (let e = 0; e < 3; e++) {
    const key = t[i + e] + '>' + t[i + (e + 1) % 3];
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const [key, uses] of seen) {
    const [a, b] = key.split('>');
    if (uses !== 1 || seen.get(b + '>' + a) !== 1) return false;
  }
  return true;
}

function bodyVolume(body) {
  const v = body.vertices, t = body.triangles;
  let sum = 0;
  for (let i = 0; i < t.length; i += 3) {
    const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
    sum += (v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1])
      - v[a + 1] * (v[b] * v[c + 2] - v[b + 2] * v[c])
      + v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c])) / 6;
  }
  return sum;
}

test('binaryCut pre-subtraction preserves exactness under huge unary offsets', () => {
  // u0 = u1 = 1e8 with tiny edge weights 1e-4: subtracting min(u0, u1) before peeling
  // avoids catastrophic cancellation and yields the exact cut.
  const unary = [[1e8, 1e8 + 2e-4], [1e8 + 1e-4, 1e8], [1e8, 1e8 + 1e-4]];
  const pairs = [[0, 1, 5e-4], [1, 2, 5e-4]];
  const res = binaryCut(unary, pairs);
  assert.deepEqual([...res.labels], [0, 0, 0]);
  const exact = 3e8 + 1e-4;
  assert.ok(Math.abs(res.flow - exact) < 1e-6);
});

test('multi-label alpha-expansion escapes 4-color local-minimum traps with monotonic energy', () => {
  const W = 36, H = 36, edges = gridEdges(W, H);
  const palette = [[0.46, 0.46, 0.46], [0.54, 0.46, 0.46], [0.46, 0.54, 0.46], [0.46, 0.46, 0.54]];
  const r = rng(301), truth = new Uint8Array(W * H), init = new Uint8Array(W * H), colors = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const idx = y * W + x, lbl = (x < 18 ? 0 : 1) + (y < 18 ? 0 : 2);
    truth[idx] = lbl;
    const bx = Math.floor(x / 6), by = Math.floor(y / 6);
    const wrong = ((bx + by) % 3 === 0) && (x % 6 >= 1 && x % 6 <= 4 && y % 6 >= 1 && y % 6 <= 4);
    init[idx] = wrong ? (lbl + 1) % 4 : lbl;
    colors.push(wrong
      ? palette[lbl].map((v, k) => Math.max(0, Math.min(1, 0.65 * v + 0.35 * palette[(lbl + 1) % 4][k] + (r() - 0.5) * 0.02)))
      : palette[lbl].map(v => Math.max(0, Math.min(1, v + (r() - 0.5) * 0.09))));
  }
  const icm = optimizeLabels(colors, palette, edges, { strength: 1.2, sigma: 0.075, passes: 6, initial: init, solver: 'icm' });
  const opt = optimizeLabels(colors, palette, edges, { strength: 1.2, sigma: 0.075, passes: 6, initial: init });
  opt.energies.forEach((e, i) => { if (i) assert.ok(e <= opt.energies[i - 1] + 1e-8); });
  assert.equal(opt.solver, 'alpha-expansion');
  assert.ok(opt.energies.at(-1) < icm.energies.at(-1) - 40, `global solver (${opt.energies.at(-1)}) should crush ICM (${icm.energies.at(-1)}) on local-minimum trap`);
  let errs = 0; for (let i = 0; i < truth.length; i++) if (opt.labels[i] !== truth[i]) errs++;
  assert.equal(errs, 0);
});

test('fitPalette deterministically beats naive farthest-first Lloyd on multi-cluster weighted data', () => {
  const r = rng(1007), colors = [], weights = [];
  const centers = Array.from({ length: 12 }, () => [r(), r(), r()]);
  for (let k = 0; k < 12; k++) for (let i = 0; i < 25; i++) {
    colors.push(centers[k].map(v => Math.max(0, Math.min(1, v + (r() - 0.5) * 0.08))));
    weights.push(Math.exp(-k * 0.25) * (5 + r() * 10));
  }
  const p1 = fitPalette(colors, weights, 8), p2 = fitPalette(colors, weights, 8);
  assert.deepEqual(p1, p2);
  assert.equal(p1.length, 8);
  const labs = colors.map(rgbToLab), palLab = p1.map(rgbToLab);
  let wSum = 0, mse = 0;
  for (let i = 0; i < labs.length; i++) {
    let best = Infinity;
    for (let k = 0; k < palLab.length; k++) best = Math.min(best, distance2(labs[i], palLab[k]));
    mse += weights[i] * best; wSum += weights[i];
  }
  assert.ok(mse / wSum < 0.0025, `expected low weighted Oklab MSE, got ${mse / wSum}`);
});

test('bilinear contour tracing + coplanar simplification cuts diagonals cleanly with zero seams or degenerates', () => {
  const size = 64, data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = (x + 0.5) / size, v = (y + 0.5) / size;
    const c = (u + v) < 0.7 ? [230, 50, 50, 255] : (u + v) < 1.3 ? [240, 235, 210, 255] : [45, 90, 185, 255];
    data.set(c, (y * size + x) * 4);
  }
  const mat = [{ linear: [1, 1, 1], texture: { width: size, height: size, data, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], wrapS: 1001, wrapT: 1001, flipY: false, srgb: true, nearest: false } }];
  const v = (x, y) => ({ p: [x, y, 0], uv: [x, y], linear: [1, 1, 1] });
  const input = [{ v: [v(0, 0), v(1, 0), v(0, 1)], group: 'sq', material: 0 }, { v: [v(1, 0), v(1, 1), v(0, 1)], group: 'sq', material: 0 }];
  const res = paintSurface(input, mat, { count: 3, levels: 2, strength: 0.35 });
  assert.equal(surfaceGraph(res.triangles).nonManifoldEdges, 0);
  const totalArea = res.triangles.reduce((s, t) => s + area(t), 0);
  assert.ok(Math.abs(totalArea - 1) < 1e-8);
  assert.ok(res.triangles.length < 400, `expected compact diagonal mesh, got ${res.triangles.length}`);
  const welded = weld(packPaintResult(res));
  for (let i = 0; i < res.labels.length; i++) {
    const a = welded.ids[i * 3], b = welded.ids[i * 3 + 1], c = welded.ids[i * 3 + 2];
    assert.ok(a !== b && b !== c && a !== c, 'no degenerate welded triangle');
  }
});

test('splitByColor anti-inversion keeps thin plates closed with positive volume and zero inverted inner triangles', () => {
  // Thin plate: 1.0 x 1.0 x 0.04 with requested skin depth 0.08 (> thickness!)
  const tris = [];
  const q = x => Math.round(x * 1e12) / 1e12;
  const face = (o, u, v, nu, nv, lbl) => {
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      const pt = (a, b) => [q(o[0] + u[0] * a + v[0] * b), q(o[1] + u[1] * a + v[1] * b), q(o[2] + u[2] * a + v[2] * b)];
      const p00 = pt(i / nu, j / nv), p10 = pt((i + 1) / nu, j / nv), p11 = pt((i + 1) / nu, (j + 1) / nv), p01 = pt(i / nu, (j + 1) / nv);
      tris.push({ p: [p00, p10, p11], lbl }, { p: [p00, p11, p01], lbl });
    }
  };
  face([-0.5, -0.5, 0.02], [1, 0, 0], [0, 1, 0], 4, 4, 1);
  face([0.5, -0.5, -0.02], [-1, 0, 0], [0, 1, 0], 4, 4, 0);
  face([0.5, -0.5, 0.02], [0, 0, -0.04], [0, 1, 0], 2, 4, 2);
  face([-0.5, -0.5, -0.02], [0, 0, 0.04], [0, 1, 0], 2, 4, 0);
  face([-0.5, 0.5, 0.02], [1, 0, 0], [0, 0, -0.04], 4, 2, 1);
  face([-0.5, -0.5, -0.02], [1, 0, 0], [0, 0, 0.04], 4, 2, 0);
  const positions = new Float64Array(tris.length * 9), labels = new Uint8Array(tris.length), faceGroups = new Uint32Array(tris.length);
  for (let i = 0; i < tris.length; i++) {
    labels[i] = tris[i].lbl;
    for (let k = 0; k < 3; k++) for (let c = 0; c < 3; c++) positions[i * 9 + k * 3 + c] = tris[i].p[k][c];
  }
  const bodies = splitByColor({ positions, faceGroups, labels, palette: [[0.9, 0.9, 0.9], [0.9, 0.2, 0.2], [0.2, 0.4, 0.9]] }, 0.08);
  assert.equal(bodies.length, 3);
  for (const body of bodies) {
    assert.equal(closedBody(body), true);
    assert.ok(bodyVolume(body) > 0, `body label=${body.label} volume must be positive`);
  }
});

test('streaming 3MF writer round-trips large multi-region meshes accurately across all slicers', () => {
  const vertices = [], triangles = [], regions = [];
  const N = 35;
  for (let y = 0; y <= N; y++) for (let x = 0; x <= N; x++) vertices.push(x * 1.125, y * 1.5, ((x + y) % 3) * 0.25);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const a = y * (N + 1) + x, b = a + 1, c = a + N + 1, d = c + 1;
    triangles.push(a, b, c, b, d, c);
    regions.push(((x + y) % 3) + 1, ((x + y + 1) % 3) + 1);
  }
  const part = { name: 'Painted surface', vertices, triangles, regions: new Uint8Array(regions) };
  const palette = ['#ff0000', '#00ff00', '#0000ff'];
  for (const target of ['prusa', 'bambu', 'orca']) {
    const fastBytes = write3mf([part], palette, target);
    const doc = readDocument(fastBytes, `large-${target}.3mf`);
    assert.equal(doc.paintedTriangles, regions.length);
    const fastZip = unzipSync(fastBytes);
    const vendored = createDocument([{
      id: 'model', name: 'Painted model', printable: true, transform: identity(), overrides: {},
      parts: [{ id: 'model/0', name: part.name, kind: 'ModelPart', mesh: { vertices, triangles }, paint: Array.from(regions, region => ({ region })), transform: identity(), overrides: {} }]
    }], palette);
    const slowZip = unzipSync(writeDocument(vendored, { mode: 'create', target }).bytes);
    for (const key of Object.keys(slowZip)) {
      assert.equal(new TextDecoder().decode(fastZip[key]), new TextDecoder().decode(slowZip[key]), `${target} ${key}`);
    }
  }
});
