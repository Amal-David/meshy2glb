// Raster-label rectangle clipping with a shared-edge registry.
// Unlike a handful of UV probes, this enumerates every cell at the chosen raster
// resolution, including enclosed one-cell features. No claim below that resolution.
import { nearest, rgbToLab, srgbToLinear, linearToSrgb, PAINT_LIMITS } from './paint-core.js';
import { EdgeIndex, faceVertexIds } from './vertex-index.js';
const eps = 1e-10;
const quant = x => Math.round(x * 1e10) / 1e10;
function transformed(v, tex) { const [u, w] = v.uv, m = tex.matrix; return [m[0]*u+m[3]*w+m[6], (tex.flipY ? 1 : 0) + (tex.flipY ? -1 : 1)*(m[1]*u+m[4]*w+m[7])]; }
function clip(poly, axis, bound, sign) {
  // Most faces of a dense mesh lie inside one raster cell: nothing to cut.
  let cut = false;
  for (let i = 0; i < poly.length; i++) {
    if (sign * (poly[i].q[axis] - bound) < -1e-12) { cut = true; break; }
    if (i && Math.hypot(poly[i].q[0] - poly[i - 1].q[0], poly[i].q[1] - poly[i - 1].q[1]) <= 1e-12) { cut = true; break; }
  }
  if (!cut) return poly;
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], da = sign*(a.q[axis]-bound), db = sign*(b.q[axis]-bound), insideA = da >= -1e-12, insideB = db >= -1e-12;
    if (insideA) out.push(a);
    if (insideA !== insideB) {
      const t = da/(da-db), q = a.q.map((x,j) => x+(b.q[j]-x)*t); q[axis] = bound;
      out.push({ q, bary: a.bary.map((x,j) => x+(b.bary[j]-x)*t) });
    }
  }
  return out.filter((p,i) => !i || Math.hypot(p.q[0]-out[i-1].q[0], p.q[1]-out[i-1].q[1]) > 1e-12);
}
function rectangles(labels, width, height) {
  const rects = [], rows = Array.from({ length: height }, () => []); let previous = new Map();
  for (let y=0; y<height; y++) {
    const current = new Map();
    for (let x=0; x<width;) {
      const start=x, color=labels[y*width+x]; while(x<width && labels[y*width+x]===color) x++;
      const key=`${start}:${x}:${color}`; let id=previous.get(key);
      if (id == null) { id=rects.length; rects.push({ x0:start, x1:x, y0:y, y1:y+1, color }); } else rects[id].y1=y+1;
      current.set(key,id); rows[y].push(id);
    }
    previous=current;
  }
  return { rects, rows };
}
const corners = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const sameLinear = (a, b) => Math.abs(a[0] - b[0]) < 1e-12 && Math.abs(a[1] - b[1]) < 1e-12 && Math.abs(a[2] - b[2]) < 1e-12;
// Marks strictly inside (lo, hi) of an ascending list, located by bisection.
function between(list, lo, hi) {
  let from = 0, to = list.length;
  while (from < to) { const mid = (from + to) >> 1; if (list[mid] > lo) to = mid; else from = mid + 1; }
  let end = from; while (end < list.length && list[end] < hi) end++;
  return [from, end];
}
export function traceTextureSurface(input, materials, palette, { resolution = 128, maxTriangles = PAINT_LIMITS.output, maxWork = 40000000 } = {}) {
  if (!Number.isInteger(resolution) || resolution < 8 || resolution > 512) throw new Error('Trace resolution must be 8–512');
  const labPalette = palette.map(rgbToLab), caches = new Map(), groups = new Map(); let pixelBudget = 0;
  // Transformed UVs are computed once and reused by both passes.
  const uv = new Float64Array(input.length * 6);
  for (let f = 0; f < input.length; f++) {
    const t = input[f], tex = materials[t.material]?.texture; let eligible = false;
    if (tex) {
      const at = f * 6; let within = true;
      for (let i = 0; i < 3; i++) { const q = transformed(t.v[i], tex); uv[at + i * 2] = q[0]; uv[at + i * 2 + 1] = q[1]; if (!(q[0] >= -eps && q[0] <= 1 + eps && q[1] >= -eps && q[1] <= 1 + eps)) within = false; }
      const uvArea = Math.abs((uv[at + 2] - uv[at]) * (uv[at + 5] - uv[at + 1]) - (uv[at + 3] - uv[at + 1]) * (uv[at + 4] - uv[at]));
      eligible = uvArea > 1e-14 && sameLinear(t.v[1].linear, t.v[0].linear) && sameLinear(t.v[2].linear, t.v[0].linear) && within;
    }
    groups.set(t.group, (groups.get(t.group) ?? true) && eligible);
  }
  const polys = [], fallback = []; let traced = 0, regions = 0, work = 0;
  // Marks along a shared triangle edge are keyed by welded vertex ids; marks along a
  // raster line inside one face by (face, axis, line number).
  const ids = faceVertexIds(input), boundary = new EdgeIndex(input.length * 2), boundaryMarks = [], interiorMarks = new Map();
  function edge(face, a, b, w, h) {
    const zero = Math.abs(a.bary[0]) < eps && Math.abs(b.bary[0]) < eps ? 0 : Math.abs(a.bary[1]) < eps && Math.abs(b.bary[1]) < eps ? 1 : Math.abs(a.bary[2]) < eps && Math.abs(b.bary[2]) < eps ? 2 : -1;
    if (zero >= 0) {
      const i = (zero + 1) % 3, j = (zero + 2) % 3, forward = ids[face * 3 + i] < ids[face * 3 + j], id = boundary.id(ids[face * 3 + i], ids[face * 3 + j]);
      return { marks: boundaryMarks[id] ??= [], a: forward ? a.bary[j] : a.bary[i], b: forward ? b.bary[j] : b.bary[i] };
    }
    const axis = Math.abs(a.q[0] - b.q[0]) < eps ? 0 : 1, key = (face * 2 + axis) * 2097152 + Math.round(a.q[axis] * (axis ? h : w));
    let marks = interiorMarks.get(key); if (!marks) interiorMarks.set(key, marks = []);
    return { marks, a: a.q[1 - axis], b: b.q[1 - axis] };
  }
  let lastMaterial = -1, lastLinear = null, cache = null;
  for (let face = 0; face < input.length; face++) {
    const t = input[face];
    if (!groups.get(t.group)) { fallback.push(t); continue; }
    const mat = materials[t.material], tex = mat.texture, at = face * 6, q = [[uv[at], uv[at + 1]], [uv[at + 2], uv[at + 3]], [uv[at + 4], uv[at + 5]]];
    const determinant = (q[1][0] - q[0][0]) * (q[2][1] - q[0][1]) - (q[1][1] - q[0][1]) * (q[2][0] - q[0][0]);
    // Zero-area UVs carry a constant sample, not a drawable footprint.
    if (Math.abs(determinant) < 1e-14) { fallback.push(t); continue; }
    const linear = t.v[0].linear;
    if (t.material !== lastMaterial || !lastLinear || linear[0] !== lastLinear[0] || linear[1] !== lastLinear[1] || linear[2] !== lastLinear[2]) {
      const key = `${t.material}|${linear.join(',')}`; cache = caches.get(key);
      if (!cache) {
        const w = Math.min(resolution, tex.width), h = Math.max(1, Math.round(tex.height * w / tex.width));
        if ((pixelBudget += w * h) > 1048576) throw new Error('Contour raster budget exceeded; lower detail');
        const labels = new Uint8Array(w * h);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const px = Math.min(tex.width - 1, Math.floor((x + 0.5) * tex.width / w)), py = Math.min(tex.height - 1, Math.floor((y + 0.5) * tex.height / h)), offset = (py * tex.width + px) * 4;
          if (tex.data[offset + 3] < 253) throw new Error('Opaque paint tracing cannot process transparency');
          const rgb = [0, 1, 2].map(c => linearToSrgb((tex.srgb ? srgbToLinear(tex.data[offset + c] / 255) : tex.data[offset + c] / 255) * mat.linear[c] * linear[c]));
          labels[y * w + x] = nearest(rgbToLab(rgb), labPalette);
        }
        cache = { ...rectangles(labels, w, h), w, h }; cache.stamp = new Int32Array(cache.rects.length); caches.set(key, cache); regions += cache.rects.length;
      }
      lastMaterial = t.material; lastLinear = linear;
    }
    const { w, h, rects, rows, stamp } = cache, minY = Math.max(0, Math.floor(Math.min(q[0][1], q[1][1], q[2][1]) * h)), maxY = Math.min(h - 1, Math.floor(Math.max(q[0][1], q[1][1], q[2][1]) * h));
    const minX = Math.min(q[0][0], q[1][0], q[2][0]) * w, maxX = Math.max(q[0][0], q[1][0], q[2][0]) * w;
    for (let y = minY; y <= maxY; y++) {
      // Runs in a row are sorted and disjoint: bisect to the first that reaches minX.
      const row = rows[y]; let from = 0, to = row.length;
      while (from < to) { const mid = (from + to) >> 1; if (rects[row[mid]].x1 >= minX) to = mid; else from = mid + 1; }
      for (let k = from; k < row.length; k++) {
        const id = row[k], r = rects[id]; if (r.x0 > maxX) break;
        if (++work > maxWork) throw new Error('Contour intersection budget exceeded; lower detail');
        if (stamp[id] === face + 1) continue; stamp[id] = face + 1;
        let poly = [{ q: q[0], bary: corners[0] }, { q: q[1], bary: corners[1] }, { q: q[2], bary: corners[2] }];
        const bounds = [r.x0 / w, r.x1 / w, r.y0 / h, r.y1 / h];
        for (let side = 0; side < 4; side++) { poly = clip(poly, side >> 1, bounds[side], side & 1 ? -1 : 1); if (poly.length < 3) break; }
        if (poly.length < 3) continue;
        if (Math.hypot(poly[0].q[0] - poly.at(-1).q[0], poly[0].q[1] - poly.at(-1).q[1]) < 1e-12) poly.pop();
        let signed = 0; for (let i = 0; i < poly.length; i++) { const p = poly[i], n = poly[(i + 1) % poly.length]; signed += p.q[0] * n.q[1] - p.q[1] * n.q[0]; }
        if (Math.abs(signed) < 1e-16) continue;
        if (polys.length >= maxTriangles) throw new Error('Contour output budget exceeded; lower detail');
        const edges = [];
        for (let i = 0; i < poly.length; i++) { const e = edge(face, poly[i], poly[(i + 1) % poly.length], w, h); e.marks.push(quant(e.a), quant(e.b)); edges.push(e); }
        polys.push({ t, poly, edges, label: r.color });
      }
    }
    traced++;
  }
  const order = list => { list.sort((a, b) => a - b); let n = 0; for (let i = 0; i < list.length; i++) if (!i || list[i] !== list[i - 1]) list[n++] = list[i]; list.length = n; };
  for (const list of boundaryMarks) if (list) order(list);
  for (const list of interiorMarks.values()) order(list);
  // Position snapping is relative to model extent, only for numerical edge equality.
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const t of input) for (const v of t.v) for (let j = 0; j < 3; j++) { const p = v.p[j]; lo[j] = Math.min(lo[j], p); hi[j] = Math.max(hi[j], p); }
  const step = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-6) * 1e-12, snap = (x, j) => Math.round((x - lo[j]) / step) * step + lo[j];
  const output = [];
  for (const { t, poly, edges, label } of polys) {
    const ring = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length], e = edges[i]; ring.push(a);
      if (Math.abs(e.b - e.a) < 1e-12) continue;
      const [from, to] = between(e.marks, Math.min(e.a, e.b) + eps, Math.max(e.a, e.b) - eps), down = e.b < e.a;
      for (let k = down ? to - 1 : from; down ? k >= from : k < to; k += down ? -1 : 1) {
        const f = (e.marks[k] - e.a) / (e.b - e.a);
        ring.push({ q: [a.q[0] + (b.q[0] - a.q[0]) * f, a.q[1] + (b.q[1] - a.q[1]) * f], bary: [a.bary[0] + (b.bary[0] - a.bary[0]) * f, a.bary[1] + (b.bary[1] - a.bary[1]) * f, a.bary[2] + (b.bary[2] - a.bary[2]) * f] });
      }
    }
    const [v0, v1, v2] = t.v, shared = v0.linear[0] === v1.linear[0] && v0.linear[0] === v2.linear[0] && v0.linear[1] === v1.linear[1] && v0.linear[1] === v2.linear[1] && v0.linear[2] === v1.linear[2] && v0.linear[2] === v2.linear[2];
    const blend = (b, x, y, z, j) => 0 + b[0] * x[j] + b[1] * y[j] + b[2] * z[j];
    const vertex = ({ bary }) => ({
      p: [snap(blend(bary, v0.p, v1.p, v2.p, 0), 0), snap(blend(bary, v0.p, v1.p, v2.p, 1), 1), snap(blend(bary, v0.p, v1.p, v2.p, 2), 2)],
      uv: [blend(bary, v0.uv, v1.uv, v2.uv, 0), blend(bary, v0.uv, v1.uv, v2.uv, 1)],
      // A face with one constant factor keeps that array instead of re-deriving it per vertex.
      linear: shared ? v0.linear : [blend(bary, v0.linear, v1.linear, v2.linear, 0), blend(bary, v0.linear, v1.linear, v2.linear, 1), blend(bary, v0.linear, v1.linear, v2.linear, 2)]
    });
    const made = ring.map(vertex);
    if (made.length === 3) output.push({ ...t, v: made, paintLabel: label });
    else {
      const center = [0, 0, 0]; for (const p of ring) for (let j = 0; j < 3; j++) center[j] += p.bary[j] / ring.length;
      const c = vertex({ bary: center });
      for (let i = 0; i < made.length; i++) output.push({ ...t, v: [c, made[i], made[(i + 1) % made.length]], paintLabel: label });
    }
    if (output.length + fallback.length > maxTriangles) throw new Error(`Conforming paint mesh exceeds ${maxTriangles.toLocaleString('en-US')} triangles; lower detail`);
  }
  return { triangles: output, fallback, report: { tracedFaces: traced, fallbackFaces: fallback.length, rectangles: regions, resolution, positionSnap: step } };
}
