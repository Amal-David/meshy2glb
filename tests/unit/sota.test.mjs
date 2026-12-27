import test from 'node:test';
import assert from 'node:assert/strict';
import { binaryCut } from '../../src/binary-cut.js';
import { fitPalette, optimizeLabels, rgbToLab, labToRgb, nearest, gridEdges, distance2 } from '../../src/paint-core.js';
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
  const labs = colors.map(rgbToLab);
  const evalMse = pal => {
    const palLab = pal.map(rgbToLab);
    let wSum = 0, mse = 0;
    for (let i = 0; i < labs.length; i++) {
      let best = Infinity;
      for (let k = 0; k < palLab.length; k++) best = Math.min(best, distance2(labs[i], palLab[k]));
      mse += weights[i] * best; wSum += weights[i];
    }
    return mse / wSum;
  };
  // Reference baseline: single-start weighted farthest-first + 24 Lloyd iterations in Oklab
  let largest = 0; weights.forEach((w, i) => { if (w > weights[largest]) largest = i; });
  const ref = [labs[largest].slice()], bestD = new Float64Array(labs.length).fill(Infinity);
  while (ref.length < 8) {
    let best = -1, score = -1;
    labs.forEach((p, i) => { bestD[i] = Math.min(bestD[i], distance2(p, ref.at(-1))); const s = bestD[i] * weights[i]; if (s > score) { score = s; best = i; } });
    if (score <= 1e-14) break;
    ref.push(labs[best].slice());
  }
  for (let it = 0; it < 24; it++) {
    const sums = ref.map(() => [0, 0, 0, 0]);
    labs.forEach((p, i) => { const s = sums[nearest(p, ref)], w = weights[i]; for (let c = 0; c < 3; c++) s[c] += p[c] * w; s[3] += w; });
    let move = 0;
    sums.forEach((s, i) => { if (s[3]) { const next = s.slice(0, 3).map(x => x / s[3]); move += distance2(next, ref[i]); ref[i] = next; } });
    if (move < 1e-12) break;
  }
  const mseNew = evalMse(p1), mseBase = evalMse(ref.map(labToRgb));
  assert.ok(mseNew < 0.0025, `expected low weighted Oklab MSE, got ${mseNew}`);
  assert.ok(mseNew <= mseBase + 1e-12, `expected fitPalette (${mseNew}) <= farthest-first baseline (${mseBase})`);
});

test('PR review regressions: isolated exact cut, subnormal weights, gamut baseline, dense compact clique, tall texture, multi-scale BVH', () => {
  // 1. Isolated binary-cut nodes compare exact unary costs without global capScale eps
  const iso = binaryCut([[0, 1], [0, 1e16]], []);
  assert.deepEqual([...iso.labels], [0, 0]);
  assert.equal(iso.flow, 0);

  // 2. Subnormal and extreme relative weights stay finite in fitPalette
  const palSub = fitPalette([[1, 0, 0], [0, 1, 0], [0, 0, 1]], [1e-310, 1e-310, 1e-310], 2);
  assert.equal(palSub.length, 2);
  for (const c of palSub) for (const v of c) assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);
  const palSkew = fitPalette([[1, 0, 0], [0, 1, 0], [0, 0, 1]], [1, 1e-310, 1e-310], 2);
  assert.ok(palSkew.length >= 1 && palSkew.length <= 2);
  for (const c of palSkew) for (const v of c) assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);

  // 3. Gamut-feasible baseline dominance on high-chroma 3-color input (midpoint falls outside sRGB gamut)
  {
    const c = [[0, 0, 1], [0, 0.3, 1], [1, 0, 0]], w = [1, 1, 1];
    const pal = fitPalette(c, w, 2);
    const labs = c.map(rgbToLab), palLab = pal.map(rgbToLab);
    const sse = labs.reduce((s, p) => s + Math.min(...palLab.map(q => distance2(p, q))), 0);
    // Exact gamut-clamped baseline (labToRgb of mean([0,0,1], [0,0.3,1]) + [1,0,0])
    const midLab = [0, 1, 2].map(k => (labs[0][k] + labs[1][k]) / 2);
    const basePalLab = [rgbToLab(labToRgb(midLab)), labs[2]];
    const baseSse = labs.reduce((s, p) => s + Math.min(...basePalLab.map(q => distance2(p, q))), 0);
    assert.ok(sse <= baseSse + 1e-12, `expected gamut-feasible SSE (${sse}) <= gamut-clamped baseline (${baseSse})`);
  }

  // 4. Compacted graphs exceeding m > 8*n fall back cleanly instead of throwing
  {
    const colors = Array.from({ length: 20 }, () => [0.5, 0.5, 0.5]);
    const palette = [[0.5, 0.5, 0.5], [0.51, 0.5, 0.5], [0.6, 0.5, 0.5]];
    const edges = [];
    for (let i = 0; i < 18; i++) for (let j = i + 1; j < 18; j++) edges.push([i, j, 1]);
    const res = optimizeLabels(colors, palette, edges, { initial: new Uint8Array(20).fill(1) });
    assert.equal(res.labels.length, 20);
    res.energies.forEach((e, i) => { if (i) assert.ok(e <= res.energies[i - 1] + 1e-8); });
  }
  {
    const pal = [[0.49, 0.5, 0.5], [0.51, 0.5, 0.5], [0.5, 0.51, 0.5]];
    const colors = Array.from({ length: 70 }, (_, i) => pal[i % 3]);
    const edges = [];
    for (let i = 0; i < 30; i++) for (let j = i + 1; j < 30; j++) edges.push([i, j, 10]);
    const res = optimizeLabels(colors, pal, edges, { strength: 5 });
    assert.equal(res.labels.length, 70);
    res.energies.forEach((e, i) => { if (i) assert.ok(e <= res.energies[i - 1] + 1e-8); });
  }

  // 5. Tall non-square texture (8x1024) shares horizontal marks above row 512 with zero hanging edges
  {
    const w = 8, h = 1024, data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const col = y < 768 ? [255, 255, 255, 255] : (x < 4 ? [255, 0, 0, 255] : [0, 0, 255, 255]);
      data.set(col, (y * w + x) * 4);
    }
    const tex = { width: w, height: h, data, matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], wrapS: 1001, wrapT: 1001, flipY: false, srgb: true, nearest: true };
    const v = (x, y) => ({ p: [x, y, 0], uv: [x, y], linear: [1, 1, 1] });
    const sq = [{ v: [v(0, 0), v(1, 0), v(1, 1)], group: 'a', material: 0 }, { v: [v(0, 0), v(1, 1), v(0, 1)], group: 'a', material: 0 }];
    const traced = traceTextureSurface(sq, [{ linear: [1, 1, 1], texture: tex }], [[1, 1, 1], [1, 0, 0], [0, 0, 1]], { resolution: 8 });
    const edgeUses = new Map();
    for (const t of traced.triangles) for (let e = 0; e < 3; e++) {
      const a = t.v[e].p, b = t.v[(e + 1) % 3].p, k = [a.join(','), b.join(',')].sort().join('|');
      const rec = edgeUses.get(k) ?? { n: 0, a, b }; rec.n++; edgeUses.set(k, rec);
    }
    for (const { n, a, b } of edgeUses.values()) {
      assert.ok(n <= 2);
      if (n === 1) {
        const onOuter = (a[0] === 0 && b[0] === 0) || (a[0] === 1 && b[0] === 1) || (a[1] === 0 && b[1] === 0) || (a[1] === 1 && b[1] === 1);
        assert.ok(onOuter, `hanging interior edge on 8x1024 texture: ${a} -> ${b}`);
      }
    }
  }

  // 6. Multi-scale dense cluster (unit cube + tiny 0.001-radius 10k-tri sphere) finishes rapidly in BVH splitByColor
  {
    const positions = [], labels = [], faceGroups = [];
    // Unit cube (group 0, base color 0)
    const cc = [[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]];
    const cf = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
    for (const f of cf) {
      for (const idx of f) positions.push(...cc[idx]);
      labels.push(0); faceGroups.push(0);
    }
    // Tiny detailed sphere (radius 0.001 at [1.01, 0.51, 0.51], 72x72 => ~10k tris, group 1, color 1)
    const W = 72, H = 72, r = 0.001, cx = 1.01, cy = 0.51, cz = 0.51;
    const sp = (i, j) => {
      const seam = i === W ? 0 : i, th = seam / W * 2 * Math.PI, ph = j / H * Math.PI, pole = j === 0 || j === H;
      return [cx + (pole ? 0 : r * Math.sin(ph) * Math.cos(th)), cy + (pole ? (j ? -r : r) : r * Math.cos(ph)), cz + (pole ? 0 : r * Math.sin(ph) * Math.sin(th))];
    };
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      const a = sp(i, j), b = sp(i + 1, j), c = sp(i, j + 1), d = sp(i + 1, j + 1);
      if (j > 0) { positions.push(...a, ...b, ...c); labels.push(1); faceGroups.push(1); }
      if (j < H - 1) { positions.push(...b, ...d, ...c); labels.push(1); faceGroups.push(1); }
    }
    const t0 = performance.now();
    const bodies = splitByColor({
      positions: new Float64Array(positions),
      faceGroups: new Uint32Array(faceGroups),
      labels: new Uint8Array(labels),
      palette: [[0.9, 0.9, 0.9], [0.9, 0.2, 0.2]]
    }, 0.00001);
    const ms = performance.now() - t0;
    assert.equal(bodies.length, 2);
    assert.ok(ms < 1500, `expected BVH splitByColor to avoid quadratic stall, took ${ms.toFixed(1)}ms`);
    for (const body of bodies) {
      assert.equal(closedBody(body), true);
      assert.ok(bodyVolume(body) > 0);
    }
  }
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
