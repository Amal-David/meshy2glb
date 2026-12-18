import { traceTextureSurface } from './contours.js';
import { fitPalette, rgbToLab, nearest, optimizeLabels, linearToSrgb, srgbToLinear, PAINT_LIMITS } from './paint-core.js';
import { EdgeIndex, faceVertexIds } from './vertex-index.js';
export const midpoint = (a, b) => ({ p: a.p.map((v, i) => (v + b.p[i]) / 2), uv: a.uv.map((v, i) => (v + b.uv[i]) / 2), linear: a.linear.map((v, i) => (v + b.linear[i]) / 2) });
export function area(t) {
  const a = t.v[0].p, b = t.v[1].p, c = t.v[2].p, u0 = b[0] - a[0], u1 = b[1] - a[1], u2 = b[2] - a[2], w0 = c[0] - a[0], w1 = c[1] - a[1], w2 = c[2] - a[2];
  return Math.hypot(u1 * w2 - u2 * w1, u2 * w0 - u0 * w2, u0 * w1 - u1 * w0) / 2;
}
const third = (a, b, c, i) => 0 + a[i] / 3 + b[i] / 3 + c[i] / 3;
function centroid(t) {
  const [a, b, c] = t.v;
  return { p: [third(a.p, b.p, c.p, 0), third(a.p, b.p, c.p, 1), third(a.p, b.p, c.p, 2)], uv: [third(a.uv, b.uv, c.uv, 0), third(a.uv, b.uv, c.uv, 1)], linear: [third(a.linear, b.linear, c.linear, 0), third(a.linear, b.linear, c.linear, 1), third(a.linear, b.linear, c.linear, 2)] };
}
const samplePoints = t => [...t.v, midpoint(t.v[0], t.v[1]), midpoint(t.v[1], t.v[2]), midpoint(t.v[2], t.v[0]), centroid(t)];
export function refineSurface(input, sample, palette, { levels = 2, maxTriangles = PAINT_LIMITS.output } = {}) {
  if (!Number.isInteger(levels) || levels < 0 || levels > 4 || !input.length || input.length > maxTriangles) throw new Error('Invalid surface detail or input triangle budget');
  let triangles = input; const labs = palette.map(rgbToLab); let budgetReached = false;
  for (let level = 0; level < levels; level++) {
    // Shared edges are identified by welded vertex ids, so a split always reaches both faces.
    const ids = faceVertexIds(triangles), edges = new EdgeIndex(triangles.length * 2), faceEdges = new Int32Array(triangles.length * 3), split = new Uint8Array(triangles.length * 3);
    let any = false;
    for (let i = 0; i < triangles.length; i++) {
      const t = triangles[i]; for (let e = 0; e < 3; e++) faceEdges[i * 3 + e] = edges.id(ids[i * 3 + e], ids[i * 3 + (e + 1) % 3]);
      const points = samplePoints(t), first = nearest(rgbToLab(sample(points[0], t.material)), labs); let mixed = false;
      // Every probe is evaluated, as before, so a sampler that rejects a point still rejects it.
      for (let k = 1; k < 7; k++) if (nearest(rgbToLab(sample(points[k], t.material)), labs) !== first) mixed = true;
      if (mixed) { any = true; for (let e = 0; e < 3; e++) split[faceEdges[i * 3 + e]] = 1; }
    }
    if (!any) break;
    let predicted = 0; for (let i = 0; i < faceEdges.length; i++) predicted += split[faceEdges[i]];
    predicted += triangles.length;
    if (predicted > maxTriangles) { budgetReached = true; break; }
    const next = [];
    for (let i = 0; i < triangles.length; i++) {
      const t = triangles[i], flagsForFace = [split[faceEdges[i * 3]] === 1, split[faceEdges[i * 3 + 1]] === 1, split[faceEdges[i * 3 + 2]] === 1], n = flagsForFace[0] + flagsForFace[1] + flagsForFace[2], add = v => next.push({ ...t, v });
      if (!n) { next.push(t); continue; }
      if (n === 3) { const [a, b, c] = t.v, ab = midpoint(a, b), bc = midpoint(b, c), ca = midpoint(c, a); add([a, ab, ca]); add([ab, b, bc]); add([ca, bc, c]); add([ab, bc, ca]); continue; }
      if (n === 1) { const e = flagsForFace.indexOf(true), a = t.v[e], b = t.v[(e + 1) % 3], c = t.v[(e + 2) % 3], ab = midpoint(a, b); add([a, ab, c]); add([ab, b, c]); continue; }
      // Rotate so the two split edges meet at b. The shorter green diagonal wins.
      const e = [0, 1, 2].find(j => flagsForFace[j] && flagsForFace[(j + 1) % 3]);
      const a = t.v[e], b = t.v[(e + 1) % 3], c = t.v[(e + 2) % 3], ab = midpoint(a, b), bc = midpoint(b, c);
      add([ab, b, bc]);
      const d = (x, y) => x.p.reduce((s, v, j) => s + (v - y.p[j]) ** 2, 0);
      if (d(a, bc) < d(ab, c)) { add([a, ab, bc]); add([a, bc, c]); } else { add([a, ab, c]); add([ab, bc, c]); }
    }
    triangles = next;
  }
  return { triangles, budgetReached };
}
// Wrap each integer texel tap, including taps across a repeat seam.
function texelIndex(index, size, mode) {
  if (mode === 1000) return ((index % size) + size) % size;
  if (mode === 1002) { const period = size * 2, at = ((index % period) + period) % period; return at < size ? at : period - 1 - at; }
  return Math.max(0, Math.min(size - 1, index));
}
const byteToLinear = Float64Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));
const tapped = new Float64Array(4);
function tap(tex, ix, iy, w) {
  if (w === 0) return;
  const offset = (texelIndex(iy, tex.height, tex.wrapT) * tex.width + texelIndex(ix, tex.width, tex.wrapS)) * 4, data = tex.data;
  tapped[3] += data[offset + 3] / 255 * w;
  if (tex.srgb) { tapped[0] += byteToLinear[data[offset]] * w; tapped[1] += byteToLinear[data[offset + 1]] * w; tapped[2] += byteToLinear[data[offset + 2]] * w; }
  else { tapped[0] += data[offset] / 255 * w; tapped[1] += data[offset + 1] / 255 * w; tapped[2] += data[offset + 2] / 255 * w; }
}
// Allocation-free sampler: writes sRGB into out. (l0, l1, l2) is the linear vertex factor.
export function sampleInto(out, u, v, l0, l1, l2, material) {
  const ml = material.linear, f0 = l0 * ml[0], f1 = l1 * ml[1], f2 = l2 * ml[2], tex = material.texture;
  if (!tex) { out[0] = linearToSrgb(f0); out[1] = linearToSrgb(f1); out[2] = linearToSrgb(f2); return out; }
  const m = tex.matrix;
  let x = m[0] * u + m[3] * v + m[6], y = m[1] * u + m[4] * v + m[7];
  if (tex.flipY) y = 1 - y;
  x *= tex.width; y *= tex.height;
  tapped[0] = tapped[1] = tapped[2] = tapped[3] = 0;
  if (tex.nearest) tap(tex, Math.floor(x), Math.floor(y), 1);
  else {
    // Normalized texture coordinates address texel centers at (i + 0.5) / size.
    x -= 0.5; y -= 0.5;
    const x0 = Math.floor(x), y0 = Math.floor(y), tx = x - x0, ty = y - y0;
    tap(tex, x0, y0, (1 - tx) * (1 - ty)); tap(tex, x0 + 1, y0, tx * (1 - ty)); tap(tex, x0, y0 + 1, (1 - tx) * ty); tap(tex, x0 + 1, y0 + 1, tx * ty);
  }
  if (tapped[3] < 0.99) throw new Error('Transparent paint samples are not supported. Use an opaque model or the linked Texture2Paint decal workflow.');
  out[0] = linearToSrgb(tapped[0] * f0); out[1] = linearToSrgb(tapped[1] * f1); out[2] = linearToSrgb(tapped[2] * f2); return out;
}
export function sampleMaterial(vertex, material) {
  return sampleInto([0, 0, 0], vertex.uv[0], vertex.uv[1], vertex.linear[0], vertex.linear[1], vertex.linear[2], material);
}
export function surfaceGraph(triangles) {
  const ids = faceVertexIds(triangles), index = new EdgeIndex(triangles.length * 2), slots = triangles.length * 3;
  const first = new Int32Array(slots), second = new Int32Array(slots), uses = new Uint8Array(slots), lengths = new Float64Array(slots);
  for (let i = 0; i < triangles.length; i++) for (let e = 0; e < 3; e++) {
    const known = index.count, id = index.id(ids[i * 3 + e], ids[i * 3 + (e + 1) % 3]);
    if (id === known) { const a = triangles[i].v[e].p, b = triangles[i].v[(e + 1) % 3].p; lengths[id] = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); first[id] = i; }
    else if (uses[id] === 1) second[id] = i;
    if (uses[id] < 3) uses[id]++;
  }
  let sum = 0, count = 0; for (let id = 0; id < index.count; id++) if (uses[id] === 2) { sum += lengths[id]; count++; }
  const mean = sum / (count || 1) || 1, edges = []; let nonManifoldEdges = 0;
  for (let id = 0; id < index.count; id++) { if (uses[id] === 2) edges.push([first[id], second[id], lengths[id] / mean]); else if (uses[id] > 2) nonManifoldEdges++; }
  return { edges, nonManifoldEdges };
}
export function paintSurface(input, materials, { count = 4, palette: custom, levels = 2, strength = 0.35 } = {}) {
  if (!input.length || input.length > PAINT_LIMITS.input) throw new Error(`Paint supports up to ${PAINT_LIMITS.input.toLocaleString('en-US')} input triangles`);
  const sample = (v, i) => sampleMaterial(v, materials[i]);
  // Rasterize covered UV texel centers with world-area/Jacobian weights.
  // A 5-bit RGB histogram bounds palette fitting while retaining sub-face colors.
  const sums = new Float64Array(32768 * 4), seen = new Uint8Array(32768), order = []; let checks = 0, sampleBudgetReached = false;
  const rgb = [0, 0, 0], bin = v => Math.min(31, Math.floor(v * 32));
  const record = weight => {
    const key = bin(rgb[0]) << 10 | bin(rgb[1]) << 5 | bin(rgb[2]), at = key * 4;
    if (!seen[key]) { seen[key] = 1; order.push(key); }
    sums[at] += rgb[0] * weight; sums[at + 1] += rgb[1] * weight; sums[at + 2] += rgb[2] * weight; sums[at + 3] += weight;
  };
  for (const t of input) {
    const a = area(t); if (a <= 1e-18) continue;
    const material = materials[t.material], tex = material.texture, [v0, v1, v2] = t.v, uv0 = v0.uv, uv1 = v1.uv, uv2 = v2.uv, c0 = v0.linear, c1 = v1.linear, c2 = v2.linear; let covered = 0;
    if (tex && checks < 2000000) {
      const m = tex.matrix, q00 = m[0] * uv0[0] + m[3] * uv0[1] + m[6], q01 = m[1] * uv0[0] + m[4] * uv0[1] + m[7], q10 = m[0] * uv1[0] + m[3] * uv1[1] + m[6], q11 = m[1] * uv1[0] + m[4] * uv1[1] + m[7], q20 = m[0] * uv2[0] + m[3] * uv2[1] + m[6], q21 = m[1] * uv2[0] + m[4] * uv2[1] + m[7];
      const det = (q10 - q00) * (q21 - q01) - (q11 - q01) * (q20 - q00), inside = c => c >= 0 && c <= 1;
      if (Math.abs(det) > 1e-14 && inside(q00) && inside(q01) && inside(q10) && inside(q11) && inside(q20) && inside(q21)) {
        const w = Math.min(tex.width, 32 * 2 ** levels), h = Math.max(1, Math.round(tex.height * w / tex.width));
        const loX = Math.max(0, Math.floor(Math.min(q00, q10, q20) * w)), hiX = Math.min(w - 1, Math.floor(Math.max(q00, q10, q20) * w));
        const loY = Math.max(0, Math.floor(Math.min(q01, q11, q21) * h)), hiY = Math.min(h - 1, Math.floor(Math.max(q01, q11, q21) * h));
        if (checks + (hiX - loX + 1) * (hiY - loY + 1) <= 2000000) {
          const weight = a / (Math.abs(det) * 0.5 * w * h);
          for (let y = loY; y <= hiY; y++) for (let x = loX; x <= hiX; x++) {
            checks++; const dx = (x + 0.5) / w - q00, dy = (y + 0.5) / h - q01;
            const b = (dx * (q21 - q01) - dy * (q20 - q00)) / det, c = ((q10 - q00) * dy - (q11 - q01) * dx) / det, f = 1 - b - c;
            if (f < -1e-12 || b < -1e-12 || c < -1e-12) continue;
            sampleInto(rgb, 0 + f * uv0[0] + b * uv1[0] + c * uv2[0], 0 + f * uv0[1] + b * uv1[1] + c * uv2[1], 0 + f * c0[0] + b * c1[0] + c * c2[0], 0 + f * c0[1] + b * c1[1] + c * c2[1], 0 + f * c0[2] + b * c1[2] + c * c2[2], material);
            record(weight); covered++;
          }
        } else { checks = 2000000; sampleBudgetReached = true; }
      }
    } else if (tex) sampleBudgetReached = true;
    if (!covered) {
      // Three corners, three edge midpoints and the centroid.
      const weight = a / 7, mid = (p, q, i) => (p[i] + q[i]) / 2;
      sampleInto(rgb, uv0[0], uv0[1], c0[0], c0[1], c0[2], material); record(weight);
      sampleInto(rgb, uv1[0], uv1[1], c1[0], c1[1], c1[2], material); record(weight);
      sampleInto(rgb, uv2[0], uv2[1], c2[0], c2[1], c2[2], material); record(weight);
      sampleInto(rgb, mid(uv0, uv1, 0), mid(uv0, uv1, 1), mid(c0, c1, 0), mid(c0, c1, 1), mid(c0, c1, 2), material); record(weight);
      sampleInto(rgb, mid(uv1, uv2, 0), mid(uv1, uv2, 1), mid(c1, c2, 0), mid(c1, c2, 1), mid(c1, c2, 2), material); record(weight);
      sampleInto(rgb, mid(uv2, uv0, 0), mid(uv2, uv0, 1), mid(c2, c0, 0), mid(c2, c0, 1), mid(c2, c0, 2), material); record(weight);
      sampleInto(rgb, third(uv0, uv1, uv2, 0), third(uv0, uv1, uv2, 1), third(c0, c1, c2, 0), third(c0, c1, c2, 1), third(c0, c1, c2, 2), material); record(weight);
    }
  }
  const colors = [], weights = [];
  for (const key of order) { const at = key * 4; colors.push([sums[at] / sums[at + 3], sums[at + 1] / sums[at + 3], sums[at + 2] / sums[at + 3]]); weights.push(sums[at + 3]); }
  let palette = custom?.length ? custom : fitPalette(colors, weights, count);
  if (palette.length < 1 || palette.length > 16 || palette.some(p => p.length !== 3 || p.some(v => !Number.isFinite(v) || v < 0 || v > 1))) throw new Error('Invalid custom palette');
  // Gamut mapping + fixed RGB palette happens before assigning labels and optimizing.
  palette = palette.map(p => p.map(x => Math.round(x * 255) / 255));
  const traced = levels ? traceTextureSurface(input, materials, palette, { resolution: 32 * 2 ** levels }) : { triangles: [], fallback: input, report: { tracedFaces: 0, fallbackFaces: input.length } };
  const refined = traced.fallback.length ? refineSurface(traced.fallback, sample, palette, { levels, maxTriangles: PAINT_LIMITS.output - traced.triangles.length }) : { triangles: [], budgetReached: false };
  const triangles = traced.triangles.length ? traced.triangles.concat(refined.triangles) : refined.triangles;
  const faceColors = new Array(triangles.length), areas = new Float64Array(triangles.length);
  for (let i = 0; i < triangles.length; i++) {
    const t = triangles[i], [a, b, c] = t.v;
    faceColors[i] = sampleInto([0, 0, 0], third(a.uv, b.uv, c.uv, 0), third(a.uv, b.uv, c.uv, 1), third(a.linear, b.linear, c.linear, 0), third(a.linear, b.linear, c.linear, 1), third(a.linear, b.linear, c.linear, 2), materials[t.material]);
    areas[i] = area(t);
  }
  const graph = surfaceGraph(triangles), result = optimizeLabels(faceColors, palette, graph.edges, { strength, weights: areas });
  const coverage = new Array(palette.length).fill(0); let totalArea = 0;
  for (let i = 0; i < areas.length; i++) { coverage[result.labels[i]] += areas[i]; totalArea += areas[i]; }
  return { triangles, palette, labels: result.labels, report: { inputTriangles: input.length, outputTriangles: triangles.length, budgetReached: refined.budgetReached, nonManifoldEdges: graph.nonManifoldEdges, energy: result.energies, changed: result.changed, solver: result.solver, cutLimited: result.cutLimited ?? false, coverage: coverage.map(a => a / totalArea), paletteSampleChecks: checks, sampleBudgetReached, trace: traced.report } };
}
