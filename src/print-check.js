// Overhangs and thin walls of a closed mesh at a given print size. Model space is Y up.
import { bounds, printSize } from './print.js';

const LEAF = 4, DRAW_LIMIT = 500000, MAX_SPLIT = 32;
// Bounding boxes over triangles in Morton order: a complete binary tree with node n's
// children at 2n + 1 and 2n + 2, and LEAF consecutive triangles under each leaf.
function boxTree(corners, box) {
  const count = corners.length / 9, keys = new Float64Array(count), size = Math.max(...box.extent) || 1;
  const spread = v => { v = (v | v << 16) & 0x30000ff; v = (v | v << 8) & 0x300f00f; v = (v | v << 4) & 0x30c30c3; return (v | v << 2) & 0x9249249; };
  for (let t = 0; t < count; t++) {
    const cell = k => Math.min(1023, ((corners[t * 9 + k] + corners[t * 9 + 3 + k] + corners[t * 9 + 6 + k]) / 3 - box.min[k]) / size * 1024 | 0);
    keys[t] = (spread(cell(0)) + spread(cell(1)) * 2 + spread(cell(2)) * 4) * 8388608 + t;
  }
  keys.sort(); const order = Uint32Array.from(keys, key => key % 8388608);
  let leaves = 1; while (leaves * LEAF < count) leaves *= 2;
  const low = new Float64Array((leaves * 2 - 1) * 3).fill(Infinity), high = new Float64Array(low.length).fill(-Infinity);
  for (let i = 0; i < count; i++) { const n = (leaves - 1 + (i / LEAF | 0)) * 3; for (let c = 0; c < 9; c++) { const v = corners[order[i] * 9 + c], k = n + c % 3; if (v < low[k]) low[k] = v; if (v > high[k]) high[k] = v; } }
  for (let n = leaves - 2; n >= 0; n--) for (let k = 0; k < 3; k++) { const a = (n * 2 + 1) * 3 + k, b = a + 3; low[n * 3 + k] = Math.min(low[a], low[b]); high[n * 3 + k] = Math.max(high[a], high[b]); }
  return { order, leaves, low, high };
}

// What rests on the bed, and which faces need support: those tilted more than 45° past vertical.
export const bedLevel = (low, scale) => low + 0.2 / scale;
export const needsSupport = (rise, top, bed) => rise < -Math.SQRT1_2 - 1e-6 && top > bed;

// Nine coordinates, the unit normal and the area of every triangle.
export function triangleFaces(meshes) {
  const corners = new Float64Array(meshes.reduce((sum, mesh) => sum + mesh.indices.length, 0) * 3); let write = 0;
  for (const { positions: p, indices } of meshes) for (const i of indices) { corners[write++] = p[i * 3]; corners[write++] = p[i * 3 + 1]; corners[write++] = p[i * 3 + 2]; }
  const count = corners.length / 9, normals = new Float64Array(count * 3), areas = new Float64Array(count);
  for (let t = 0; t < count; t++) {
    const o = t * 9, ux = corners[o + 3] - corners[o], uy = corners[o + 4] - corners[o + 1], uz = corners[o + 5] - corners[o + 2], vx = corners[o + 6] - corners[o], vy = corners[o + 7] - corners[o + 1], vz = corners[o + 8] - corners[o + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, length = Math.hypot(x, y, z); if (!length) continue;
    normals[t * 3] = x / length; normals[t * 3 + 1] = y / length; normals[t * 3 + 2] = z / length; areas[t] = length / 2;
  }
  return { corners, normals, areas, count };
}
export const squareCm = value => `${value < 0.1 ? 'under 0.1' : value.toFixed(1)} cm²`;

// meshes: [{ positions, indices }] in world space, closed and facing outward. scale:
// millimeters per unit. minWall: millimeters. Faces tilted more than 45° past vertical
// need support unless they rest on the bed. Areas are in cm² at the print size.
export function checkPrint(meshes, { scale, minWall }) {
  if (!(scale > 0) || !(minWall > 0)) throw new Error('Choose a print size and a wall thickness above zero');
  const { corners, normals, areas, count } = triangleFaces(meshes), box = bounds(corners), bed = bedLevel(box.min[1], scale), reach = minWall / scale;
  const found = { area: 0, overhangArea: 0, thinArea: 0 }, overhang = [], thin = [], unit = scale * scale / 100;
  for (let t = 0, o = 0; t < count; t++, o += 9) {
    areas[t] *= unit; found.area += areas[t];
    if (areas[t] && needsSupport(normals[t * 3 + 1], Math.max(corners[o + 1], corners[o + 4], corners[o + 7]), bed)) { found.overhangArea += areas[t]; if (overhang.length < DRAW_LIMIT) overhang.push(t); }
  }
  const { order, leaves, low, high } = boxTree(corners, box), stack = new Int32Array(64);
  // Is there an opposite wall within reach, straight in from point o on face t?
  const backed = (t, o) => {
    const d = [-normals[t * 3], -normals[t * 3 + 1], -normals[t * 3 + 2]];
    let top = 0; stack[top++] = 0;
    while (top) {
      const n = stack[--top]; if (low[n * 3] > high[n * 3]) continue; // padding, holds no triangle
      let near = 0, far = reach;
      for (let k = 0; k < 3 && near <= far; k++) {
        if (d[k] === 0) { if (o[k] < low[n * 3 + k] || o[k] > high[n * 3 + k]) near = Infinity; continue; }
        const a = (low[n * 3 + k] - o[k]) / d[k], b = (high[n * 3 + k] - o[k]) / d[k]; near = Math.max(near, Math.min(a, b)); far = Math.min(far, Math.max(a, b));
      }
      if (near > far) continue;
      if (n < leaves - 1) { stack[top++] = n * 2 + 1; stack[top++] = n * 2 + 2; continue; }
      const start = (n - leaves + 1) * LEAF;
      for (let i = start; i < Math.min(start + LEAF, count); i++) {
        const s = order[i], q = s * 9; if (normals[s * 3] * d[0] + normals[s * 3 + 1] * d[1] + normals[s * 3 + 2] * d[2] < 0.5) continue;
        const e1 = [corners[q + 3] - corners[q], corners[q + 4] - corners[q + 1], corners[q + 5] - corners[q + 2]], e2 = [corners[q + 6] - corners[q], corners[q + 7] - corners[q + 1], corners[q + 8] - corners[q + 2]];
        const p = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]], det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2]; if (!det) continue;
        const r = [o[0] - corners[q], o[1] - corners[q + 1], o[2] - corners[q + 2]], u = (r[0] * p[0] + r[1] * p[1] + r[2] * p[2]) / det; if (u < -1e-9 || u > 1 + 1e-9) continue;
        const c = [r[1] * e1[2] - r[2] * e1[1], r[2] * e1[0] - r[0] * e1[2], r[0] * e1[1] - r[1] * e1[0]], v = (d[0] * c[0] + d[1] * c[1] + d[2] * c[2]) / det; if (v < -1e-9 || u + v > 1 + 1e-9) continue;
        const distance = (e2[0] * c[0] + e2[1] * c[1] + e2[2] * c[2]) / det; if (distance > reach * 1e-4 && distance < reach) return true;
      }
    }
    return false;
  };
  for (let t = 0; t < count; t++) {
    if (!areas[t]) continue;
    // A large face is tested at the middle of equal parts about two walls wide, so that one tapering
    // to a thin edge is found.
    const [a, b, c] = [0, 3, 6].map(k => corners.subarray(t * 9 + k, t * 9 + k + 3)), side = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    const split = Math.min(MAX_SPLIT, Math.ceil(Math.max(side(a, b), side(b, c), side(c, a)) / (reach * 2))); let hits = 0;
    for (let i = 0; i < split; i++) for (let j = 0; j < split - i; j++) for (const third of i + j < split - 1 ? [1 / 3, 2 / 3] : [1 / 3]) {
      const u = (i + third) / split, v = (j + third) / split; if (backed(t, [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * u + (c[k] - a[k]) * v))) hits++;
    }
    if (hits) { found.thinArea += areas[t] * hits / split ** 2; if (thin.length < DRAW_LIMIT) thin.push(t); }
  }
  // Relative to the box's corner, as in checkMesh.
  const draw = list => { const out = new Float32Array(list.length * 9); list.forEach((t, i) => { for (let c = 0; c < 9; c++) out[i * 9 + c] = corners[t * 9 + c] - box.min[c % 3]; }); return out; };
  return { ...found, origin: [...box.min], size: printSize(box.extent, scale), minWall, overhangFaces: draw(overhang), thinFaces: draw(thin) };
}

export function describePrint({ size, area, overhangArea, thinArea, minWall }) {
  const at = `At ${size.map(v => v.toFixed(v < 10 ? 1 : 0)).join(' × ')} mm`, amount = value => `${squareCm(value)} (${value / area < 0.01 ? 'under 1' : Math.round(value / area * 100)}% of the surface)`;
  const found = [overhangArea && `${amount(overhangArea)} overhangs by more than 45° and may need support`, thinArea && `${amount(thinArea)} belongs to walls thinner than ${minWall} mm`].filter(Boolean);
  return `${at}: ${found.length ? found.join('; ') : `no overhangs past 45° and no walls thinner than ${minWall} mm`}.`;
}
