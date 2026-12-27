// Print preparation: printer presets, millimetre sizing, bed placement and
// one-body-per-colour output. No three.js, so it runs in tests and workers alike.
import { VertexIndex } from './vertex-index.js';

// bed: usable X, Y, Z in millimetres. slots: filaments the usual setup loads.
// fixed: the count cannot be extended (toolheads or extruders, not stackable feeders).
export const PRINTERS = [
  { id: 'bambu-256', name: 'Bambu Lab X1 / P1 / P2S / A1', bed: [256, 256, 256], slots: 4, fixed: false, slicer: 'bambu', feeder: 'AMS' },
  { id: 'bambu-a1-mini', name: 'Bambu Lab A1 mini', bed: [180, 180, 180], slots: 4, fixed: true, slicer: 'bambu', feeder: 'AMS lite' },
  { id: 'bambu-h2s', name: 'Bambu Lab H2S', bed: [340, 320, 340], slots: 4, fixed: false, slicer: 'bambu', feeder: 'AMS' },
  { id: 'snapmaker-u1', name: 'Snapmaker U1', bed: [270, 270, 270], slots: 4, fixed: true, slicer: 'orca', feeder: 'toolheads', note: 'Snapmaker Orca is an OrcaSlicer fork, so the OrcaSlicer encoding is used.' },
  { id: 'snapmaker-j1', name: 'Snapmaker J1 / J1s', bed: [300, 200, 200], slots: 2, fixed: true, slicer: 'orca', feeder: 'extruders', split: true },
  { id: 'snapmaker-artisan', name: 'Snapmaker Artisan (dual extrusion)', bed: [400, 400, 400], slots: 2, fixed: true, slicer: 'orca', feeder: 'extruders', split: true },
  { id: 'prusa-mmu3', name: 'Prusa MK4 / MK3 with MMU3', bed: [250, 210, 220], slots: 5, fixed: true, slicer: 'prusa', feeder: 'MMU3 slots' },
  { id: 'prusa-xl', name: 'Prusa XL (five toolheads)', bed: [360, 360, 360], slots: 5, fixed: true, slicer: 'prusa', feeder: 'toolheads' }
];
export const MAX_COLORS = 16;
export const printerById = id => PRINTERS.find(printer => printer.id === id) ?? null;
// The most colours the paint step should offer for a printer.
export const colorLimit = printer => printer?.fixed ? printer.slots : MAX_COLORS;
export function colorAdvice(printer, colors) {
  if (!printer) return '';
  const bed = printer.bed.join(' × ');
  if (printer.fixed) return `${printer.name}: ${bed} mm, ${printer.slots} ${printer.feeder}. Colors are capped at ${printer.slots}.${printer.split ? ' Luban does not read painted 3MF; export one body per color instead.' : ''}${printer.note ? ' ' + printer.note : ''}`;
  const units = Math.ceil(colors / printer.slots);
  return `${printer.name}: ${bed} mm, ${printer.slots} filaments per ${printer.feeder}.${units > 1 ? ` ${colors} colors need ${units} ${printer.feeder} units.` : ''}`;
}

// Model space is Y up; printers are Z up. extent is [x, y, z] in model units.
export const printSize = (extent, scale) => [extent[0] * scale, extent[2] * scale, extent[1] * scale];
const turns = (size, bed) => [[size[0], size[1]], [size[1], size[0]]].map(([x, y]) => [x / bed[0], y / bed[1]]);
// A quarter turn on the bed is allowed; tipping the model over is not.
export function fitsBed(size, bed, slack = 1e-6) {
  return size[2] <= bed[2] * (1 + slack) && turns(size, bed).some(([x, y]) => x <= 1 + slack && y <= 1 + slack);
}
// Largest millimetres-per-unit at which the model still fits the bed.
export function fitScale(extent, bed) {
  const size = printSize(extent, 1), flat = Math.min(...turns(size, bed).map(([x, y]) => Math.max(x, y)));
  const need = Math.max(flat, size[2] / bed[2]);
  return need > 0 ? 1 / need : Infinity;
}
export function bounds(positions) {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const n = positions.length;
  for (let i = 0; i < n; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ], extent: n ? [maxX - minX, maxY - minY, maxZ - minZ] : [0, 0, 0] };
}
// Model units → millimetres: Z up, resting on the bed, centred on the bed when its
// size is known and on the origin otherwise. Returns a function writing into `out`.
export function placement(box, scale, bed) {
  const cx = bed ? bed[0] / 2 : 0, cy = bed ? bed[1] / 2 : 0;
  const ox = cx - (box.min[0] + box.max[0]) / 2 * scale, oy = cy + (box.min[2] + box.max[2]) / 2 * scale, oz = -box.min[1] * scale;
  return (x, y, z, out, at) => { out[at] = x * scale + ox; out[at + 1] = -z * scale + oy; out[at + 2] = y * scale + oz; };
}
export function placed(positions, place) {
  const n = positions.length, out = new Float64Array(n);
  for (let i = 0; i < n; i += 3) place(positions[i], positions[i + 1], positions[i + 2], out, i);
  return out;
}

// Joins the corners of a paint result that share a position. Separate source
// objects and instances are never joined. A triangle whose corners join has no area and is
// left out; its neighbors then meet along the same edge.
export function weld(result) {
  const count = result.labels.length, index = new VertexIndex((count >> 1) + 64);
  const ids = new Int32Array(count * 3), labels = new Uint8Array(count), fgOut = new Uint32Array(count);
  const p = result.positions, fg = result.faceGroups, srcLabels = result.labels;
  let kept = 0;
  for (let i = 0; i < count; i++) {
    const g = fg[i], i9 = i * 9;
    const a = index.id(g, p[i9], p[i9 + 1], p[i9 + 2]);
    const b = index.id(g, p[i9 + 3], p[i9 + 4], p[i9 + 5]);
    const c = index.id(g, p[i9 + 6], p[i9 + 7], p[i9 + 8]);
    if (a !== b && b !== c && c !== a) {
      const k3 = kept * 3;
      ids[k3] = a; ids[k3 + 1] = b; ids[k3 + 2] = c;
      labels[kept] = srcLabels[i];
      fgOut[kept] = g;
      kept++;
    }
  }
  const positions = index.coords.slice(0, index.count * 3);
  if (kept === count) return { ids, labels, faceGroups: fgOut, positions };
  return { ids: ids.slice(0, kept * 3), labels: labels.slice(0, kept), faceGroups: fgOut.slice(0, kept), positions };
}

// Flat typed-array AABB BVH (midpoint longest-axis split) for scale-invariant opposite-wall ray queries.
// Handles dense local clusters (e.g. a small detailed mesh next to a large body) in O(log T) per ray.
function buildTriBvh(P, ids, T) {
  const tMinX = new Float64Array(T), tMinY = new Float64Array(T), tMinZ = new Float64Array(T);
  const tMaxX = new Float64Array(T), tMaxY = new Float64Array(T), tMaxZ = new Float64Array(T);
  const tCx = new Float64Array(T), tCy = new Float64Array(T), tCz = new Float64Array(T);
  const triIdx = new Int32Array(T);
  for (let t = 0; t < T; t++) {
    triIdx[t] = t;
    const t3 = t * 3, a = ids[t3] * 3, b = ids[t3 + 1] * 3, c = ids[t3 + 2] * 3;
    const ax = P[a], bx = P[b], cx = P[c];
    const ay = P[a + 1], by = P[b + 1], cy = P[c + 1];
    const az = P[a + 2], bz = P[b + 2], cz = P[c + 2];
    const x0 = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
    const x1 = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
    const y0 = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
    const y1 = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
    const z0 = az < bz ? (az < cz ? az : cz) : (bz < cz ? bz : cz);
    const z1 = az > bz ? (az > cz ? az : cz) : (bz > cz ? bz : cz);
    tMinX[t] = x0; tMaxX[t] = x1; tCx[t] = (x0 + x1) * 0.5;
    tMinY[t] = y0; tMaxY[t] = y1; tCy[t] = (y0 + y1) * 0.5;
    tMinZ[t] = z0; tMaxZ[t] = z1; tCz[t] = (z0 + z1) * 0.5;
  }
  const maxNodes = Math.max(1, 2 * T);
  const bMinX = new Float64Array(maxNodes), bMinY = new Float64Array(maxNodes), bMinZ = new Float64Array(maxNodes);
  const bMaxX = new Float64Array(maxNodes), bMaxY = new Float64Array(maxNodes), bMaxZ = new Float64Array(maxNodes);
  // Internal node: leftChild = nA[u], rightChild = nB[u] (> 0). Leaf: start = nA[u], count = -nB[u] (<= 0).
  const nA = new Int32Array(maxNodes), nB = new Int32Array(maxNodes);
  const stkNode = new Int32Array(128), stkStart = new Int32Array(128), stkEnd = new Int32Array(128);
  let nodeCount = 1, sp = 0;
  stkNode[0] = 0; stkStart[0] = 0; stkEnd[0] = T; sp = 1;
  while (sp > 0) {
    sp--;
    const u = stkNode[sp], start = stkStart[sp], end = stkEnd[sp], cnt = end - start;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let i = start; i < end; i++) {
      const t = triIdx[i];
      if (tMinX[t] < x0) x0 = tMinX[t]; if (tMaxX[t] > x1) x1 = tMaxX[t];
      if (tMinY[t] < y0) y0 = tMinY[t]; if (tMaxY[t] > y1) y1 = tMaxY[t];
      if (tMinZ[t] < z0) z0 = tMinZ[t]; if (tMaxZ[t] > z1) z1 = tMaxZ[t];
      const vx = tCx[t], vy = tCy[t], vz = tCz[t];
      if (vx < cx0) cx0 = vx; if (vx > cx1) cx1 = vx;
      if (vy < cy0) cy0 = vy; if (vy > cy1) cy1 = vy;
      if (vz < cz0) cz0 = vz; if (vz > cz1) cz1 = vz;
    }
    bMinX[u] = x0; bMinY[u] = y0; bMinZ[u] = z0;
    bMaxX[u] = x1; bMaxY[u] = y1; bMaxZ[u] = z1;
    if (cnt <= 8 || sp >= 124 || nodeCount + 2 > maxNodes) {
      nA[u] = start; nB[u] = -cnt;
      continue;
    }
    const dx = cx1 - cx0, dy = cy1 - cy0, dz = cz1 - cz0;
    const maxD = dx >= dy ? (dx >= dz ? dx : dz) : (dy >= dz ? dy : dz);
    if (maxD <= 0) {
      nA[u] = start; nB[u] = -cnt;
      continue;
    }
    const cArr = maxD === dx ? tCx : maxD === dy ? tCy : tCz;
    const midVal = (maxD === dx ? cx0 + cx1 : maxD === dy ? cy0 + cy1 : cz0 + cz1) * 0.5;
    let lo = start, hi = end - 1;
    while (lo <= hi) {
      if (cArr[triIdx[lo]] < midVal) lo++;
      else { const tmp = triIdx[lo]; triIdx[lo] = triIdx[hi]; triIdx[hi] = tmp; hi--; }
    }
    let mid = lo;
    if (mid <= start || mid >= end) mid = (start + end) >> 1;
    const left = nodeCount++, right = nodeCount++;
    nA[u] = left; nB[u] = right;
    // Push larger child first so stack stays O(log T).
    if (mid - start >= end - mid) {
      stkNode[sp] = left; stkStart[sp] = start; stkEnd[sp] = mid; sp++;
      stkNode[sp] = right; stkStart[sp] = mid; stkEnd[sp] = end; sp++;
    } else {
      stkNode[sp] = right; stkStart[sp] = mid; stkEnd[sp] = end; sp++;
      stkNode[sp] = left; stkStart[sp] = start; stkEnd[sp] = mid; sp++;
    }
  }
  return { bMinX, bMinY, bMinZ, bMaxX, bMaxY, bMaxZ, nA, nB, triIdx };
}

function rayBoxNear(ox, oy, oz, invX, invY, invZ, x0, y0, z0, x1, y1, z1, tMax) {
  let tx0 = (x0 - ox) * invX, tx1 = (x1 - ox) * invX;
  if (tx0 > tx1) { const s = tx0; tx0 = tx1; tx1 = s; }
  let ty0 = (y0 - oy) * invY, ty1 = (y1 - oy) * invY;
  if (ty0 > ty1) { const s = ty0; ty0 = ty1; ty1 = s; }
  let tz0 = (z0 - oz) * invZ, tz1 = (z1 - oz) * invZ;
  if (tz0 > tz1) { const s = tz0; tz0 = tz1; tz1 = s; }
  const tNear = tx0 > ty0 ? (tx0 > tz0 ? tx0 : tz0) : (ty0 > tz0 ? ty0 : tz0);
  const tFar = tx1 < ty1 ? (tx1 < tz1 ? tx1 : tz1) : (ty1 < tz1 ? ty1 : tz1);
  if (tFar < 0 || tNear > tFar || tNear > tMax) return Infinity;
  return tNear > 0 ? tNear : 0;
}

// Front-to-back BVH traversal with hard per-ray candidate budget (prevents quadratic stalls on degenerate piles).
function traceBvh(ox, oy, oz, dx, dy, dz, maxT, skipV, vGroup, ids, P, faceNorms, faceGroups, bvh, stack, scaleEps) {
  let tMax = maxT;
  const detEps = Math.max(1e-30, scaleEps * scaleEps * 1e-14);
  const hitEps = Math.max(1e-15, scaleEps * 1e-9);
  const invX = dx !== 0 ? 1 / dx : (dx < 0 ? -1e300 : 1e300);
  const invY = dy !== 0 ? 1 / dy : (dy < 0 ? -1e300 : 1e300);
  const invZ = dz !== 0 ? 1 / dz : (dz < 0 ? -1e300 : 1e300);
  const { bMinX, bMinY, bMinZ, bMaxX, bMaxY, bMaxZ, nA, nB, triIdx } = bvh;
  if (rayBoxNear(ox, oy, oz, invX, invY, invZ, bMinX[0], bMinY[0], bMinZ[0], bMaxX[0], bMaxY[0], bMaxZ[0], tMax) === Infinity) return tMax;
  let sp = 1, budget = 512;
  stack[0] = 0;
  while (sp > 0 && budget > 0) {
    const u = stack[--sp];
    const nb = nB[u];
    if (nb <= 0) {
      const start = nA[u], end = start - nb;
      for (let k = start; k < end; k++) {
        if (--budget < 0) break;
        const t = triIdx[k], t3 = t * 3;
        // Exiting a closed solid along inward ray d requires outward normal fn . d > 0.
        if (faceNorms[t3] * dx + faceNorms[t3 + 1] * dy + faceNorms[t3 + 2] * dz <= 1e-6) continue;
        if (faceGroups && faceGroups[t] !== vGroup) continue;
        const ia = ids[t3], ib = ids[t3 + 1], ic = ids[t3 + 2];
        if (ia === skipV || ib === skipV || ic === skipV) continue;
        const a = ia * 3, b = ib * 3, c = ic * 3;
        const ax = P[a], ay = P[a + 1], az = P[a + 2];
        const e1x = P[b] - ax, e1y = P[b + 1] - ay, e1z = P[b + 2] - az;
        const e2x = P[c] - ax, e2y = P[c + 1] - ay, e2z = P[c + 2] - az;
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det > -detEps && det < detEps) continue;
        const invDet = 1 / det;
        const tx = ox - ax, ty = oy - ay, tz = oz - az;
        const bu = (tx * px + ty * py + tz * pz) * invDet;
        if (bu < -1e-7 || bu > 1 + 1e-7) continue;
        const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
        const bv = (dx * qx + dy * qy + dz * qz) * invDet;
        if (bv < -1e-7 || bu + bv > 1 + 1e-7) continue;
        const hit = (e2x * qx + e2y * qy + e2z * qz) * invDet;
        if (hit > hitEps && hit < tMax) tMax = hit;
      }
    } else {
      const left = nA[u], right = nb;
      const dL = rayBoxNear(ox, oy, oz, invX, invY, invZ, bMinX[left], bMinY[left], bMinZ[left], bMaxX[left], bMaxY[left], bMaxZ[left], tMax);
      const dR = rayBoxNear(ox, oy, oz, invX, invY, invZ, bMinX[right], bMinY[right], bMinZ[right], bMaxX[right], bMaxY[right], bMaxZ[right], tMax);
      if (dL < dR) {
        if (dR < tMax && sp < 126) stack[sp++] = right;
        if (dL < tMax && sp < 126) stack[sp++] = left;
      } else {
        if (dL < tMax && sp < 126) stack[sp++] = left;
        if (dR < tMax && sp < 126) stack[sp++] = right;
      }
    }
  }
  return tMax;
}

// One printable body per colour, for slicers that do not read paint data.
// Fast accurate atan2(y, x) for y >= 0 (max error 0.0046 rad, 3x faster than Math.atan2).
function fastAtan2Pos(y, x) {
  if (x >= 0) {
    if (x >= y) { const r = y / (x + 1e-30); return r / (1 + 0.28125 * r * r); }
    const r = x / y; return 1.5707963267948966 - r / (1 + 0.28125 * r * r);
  }
  const ax = -x;
  if (ax >= y) { const r = y / ax; return 3.141592653589793 - r / (1 + 0.28125 * r * r); }
  const r = ax / y; return 1.5707963267948966 + r / (1 + 0.28125 * r * r);
}


function splitGridAndRay(P, ids, normals, minCos, depth, T, V, labels, faceNorms, faceGroups, vGroup, nonBaseVert, offDir, offMag, h, colorTris, nonBaseTris, minX, minY, minZ, maxX, maxY, maxZ, edgeLenSum, validTris, maxExt) {
  // Layer B (H029 + H103): Adaptive flat AABB BVH 4-Ray Cone Opposite-Wall Clearance with exit-face pruning.
  const bvh = buildTriBvh(P, ids, T);
  const bvhStack = new Int32Array(128);
  const COS25 = 0.9063077870366499, SIN25 = 0.42261826174069944;
  const COS120 = -0.5, SIN120 = 0.8660254037844386;
  for (let vi = 0; vi < V; vi++) {
    if (!nonBaseVert[vi]) continue;
    const v3 = vi * 3, rdx = -normals[v3], rdy = -normals[v3 + 1], rdz = -normals[v3 + 2];
    if (rdx === 0 && rdy === 0 && rdz === 0) continue;
    const mag = offMag[vi];
    const maxDist = h[vi] * mag * 2.25;
    const ox = P[v3], oy = P[v3 + 1], oz = P[v3 + 2], vg = vGroup[vi];
    let minTau = traceBvh(ox, oy, oz, rdx, rdy, rdz, maxDist, vi, vg, ids, P, faceNorms, faceGroups, bvh, bvhStack, maxExt);
    if (V <= 4096 || minCos[vi] < 0.995 || minTau < maxDist) {
    let ux, uy, uz;
    if (Math.abs(rdx) < 0.9) { ux = 0; uy = -rdz; uz = rdy; }
    else { ux = -rdz; uy = 0; uz = rdx; }
    const uInv = 1 / Math.sqrt(ux * ux + uy * uy + uz * uz);
    ux *= uInv; uy *= uInv; uz *= uInv;
    const vx = rdy * uz - rdz * uy, vy = rdz * ux - rdx * uz, vz = rdx * uy - rdy * ux;
    let cMax = minTau;
    let hit = traceBvh(ox, oy, oz, rdx * COS25 + ux * SIN25, rdy * COS25 + uy * SIN25, rdz * COS25 + uz * SIN25, cMax, vi, vg, ids, P, faceNorms, faceGroups, bvh, bvhStack, maxExt);
    if (hit < minTau) { minTau = hit; cMax = hit; }
    const bx2 = ux * COS120 + vx * SIN120, by2 = uy * COS120 + vy * SIN120, bz2 = uz * COS120 + vz * SIN120;
    hit = traceBvh(ox, oy, oz, rdx * COS25 + bx2 * SIN25, rdy * COS25 + by2 * SIN25, rdz * COS25 + bz2 * SIN25, cMax, vi, vg, ids, P, faceNorms, faceGroups, bvh, bvhStack, maxExt);
    if (hit < minTau) { minTau = hit; cMax = hit; }
    const bx3 = ux * COS120 - vx * SIN120, by3 = uy * COS120 - vy * SIN120, bz3 = uz * COS120 - vz * SIN120;
    hit = traceBvh(ox, oy, oz, rdx * COS25 + bx3 * SIN25, rdy * COS25 + by3 * SIN25, rdz * COS25 + bz3 * SIN25, cMax, vi, vg, ids, P, faceNorms, faceGroups, bvh, bvhStack, maxExt);
    if (hit < minTau) minTau = hit;
    }
    if (minTau < maxDist) {
      const cap = 0.45 * minTau / mag;
      if (cap < h[vi]) h[vi] = cap;
    }
  }

  // Layer C (H031 + H103): 2-pass Lipschitz smoothing + iterative exact triangle-inversion guard.
  const hFloor = depth * 1e-4;
  for (let vi = 0; vi < V; vi++) if (nonBaseVert[vi] && h[vi] < hFloor) h[vi] = hFloor;
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    for (let idx = 0; idx < nonBaseTris; idx++) {
      const t3 = colorTris[idx] * 3, i0 = ids[t3], i1 = ids[t3 + 1], i2 = ids[t3 + 2];
      for (let e = 0; e < 3; e++) {
        const u = e === 0 ? i0 : e === 1 ? i1 : i2;
        const v = e === 0 ? i1 : e === 1 ? i2 : i0;
        const diff = h[u] - h[v];
        if (diff === 0) continue;
        const u3 = u * 3, v3 = v * 3;
        const dx = P[v3] - P[u3], dy = P[v3 + 1] - P[u3 + 1], dz = P[v3 + 2] - P[u3 + 2]; const maxDiff = 0.5 * Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (diff > maxDiff) { h[u] = h[v] + maxDiff; changed = true; }
        else if (-diff > maxDiff) { h[v] = h[u] + maxDiff; changed = true; }
      }
    }
    if (!changed) break;
  }

  const inner = new Float64Array(V * 3);
  for (let vi = 0; vi < V; vi++) {
    if (!nonBaseVert[vi]) continue;
    const v3 = vi * 3, hv = h[vi];
    inner[v3] = P[v3] - offDir[v3] * hv;
    inner[v3 + 1] = P[v3 + 1] - offDir[v3 + 1] * hv;
    inner[v3 + 2] = P[v3 + 2] - offDir[v3 + 2] * hv;
  }

  const invDotEps = Math.max(1e-30, maxExt * maxExt * 1e-18);
  const hMinInv = depth * 1e-12;
  let layerCInverted = 0;
  for (let iter = 0; iter < 36; iter++) {
    let inverted = 0;
    for (let idx = 0; idx < nonBaseTris; idx++) {
      const t = colorTris[idx], t3 = t * 3;
      const fnx = faceNorms[t3], fny = faceNorms[t3 + 1], fnz = faceNorms[t3 + 2];
      if (fnx === 0 && fny === 0 && fnz === 0) continue;
      const ia = ids[t3], ib = ids[t3 + 1], ic = ids[t3 + 2];
      const a = ia * 3, b = ib * 3, c = ic * 3;
      const iux = inner[b] - inner[a], iuy = inner[b + 1] - inner[a + 1], iuz = inner[b + 2] - inner[a + 2];
      const ivx = inner[c] - inner[a], ivy = inner[c + 1] - inner[a + 1], ivz = inner[c + 2] - inner[a + 2];
      const inx = iuy * ivz - iuz * ivy, iny = iuz * ivx - iux * ivz, inz = iux * ivy - iuy * ivx;
      if (inx * fnx + iny * fny + inz * fnz <= invDotEps) {
        let hv = h[ia] * 0.5; if (hv < hMinInv) hv = hMinInv; h[ia] = hv;
        inner[a] = P[a] - offDir[a] * hv; inner[a + 1] = P[a + 1] - offDir[a + 1] * hv; inner[a + 2] = P[a + 2] - offDir[a + 2] * hv;
        hv = h[ib] * 0.5; if (hv < hMinInv) hv = hMinInv; h[ib] = hv;
        inner[b] = P[b] - offDir[b] * hv; inner[b + 1] = P[b + 1] - offDir[b + 1] * hv; inner[b + 2] = P[b + 2] - offDir[b + 2] * hv;
        hv = h[ic] * 0.5; if (hv < hMinInv) hv = hMinInv; h[ic] = hv;
        inner[c] = P[c] - offDir[c] * hv; inner[c + 1] = P[c + 1] - offDir[c + 1] * hv; inner[c + 2] = P[c + 2] - offDir[c + 2] * hv;
        inverted++;
      }
    }
    layerCInverted = inverted;
    if (inverted === 0) break;
  }

  return { inner, layerCInverted };
}

function splitFind(fan, i) {
  let r = i;
  while (fan[r] !== r) r = fan[r];
  while (fan[i] !== r) { const p = fan[i]; fan[i] = r; i = p; }
  return r;
}

function splitBuildTwinAndFan(ids, T, V, labels, base, nonBaseVert, colorTris, nonBaseTris) {
  // Zero-Hash O(V + T) CSR Half-Edge Twin Builder (H046).
  // An edge is inside a non-base colour only when exactly two faces meet there and both carry it.
  const HE = T * 3;
  const deg = new Int32Array(V + 1);
  for (let t = 0; t < T; t++) {
    const t3 = t * 3, i0 = ids[t3], i1 = ids[t3 + 1], i2 = ids[t3 + 2];
    const nb0 = nonBaseVert[i0], nb1 = nonBaseVert[i1], nb2 = nonBaseVert[i2];
    if (nb0 && nb1) deg[i0 < i1 ? i0 : i1]++;
    if (nb1 && nb2) deg[i1 < i2 ? i1 : i2]++;
    if (nb2 && nb0) deg[i2 < i0 ? i2 : i0]++;
  }
  const head = new Int32Array(V + 1);
  for (let v = 0; v < V; v++) head[v + 1] = head[v] + deg[v];
  const cur = head.slice(0, V);
  const activeHE = head[V];
  const edgeHi = new Int32Array(activeHE), edgeHe = new Int32Array(activeHE), edgeTri = new Int32Array(activeHE);
  for (let t = 0; t < T; t++) {
    const t3 = t * 3, i0 = ids[t3], i1 = ids[t3 + 1], i2 = ids[t3 + 2];
    const nb0 = nonBaseVert[i0], nb1 = nonBaseVert[i1], nb2 = nonBaseVert[i2];
    if (nb0 && nb1) { const lo = i0 < i1 ? i0 : i1, pos = cur[lo]++; edgeHi[pos] = i0 < i1 ? i1 : i0; edgeHe[pos] = t3; edgeTri[pos] = t; }
    if (nb1 && nb2) { const lo = i1 < i2 ? i1 : i2, pos = cur[lo]++; edgeHi[pos] = i1 < i2 ? i2 : i1; edgeHe[pos] = t3 + 1; edgeTri[pos] = t; }
    if (nb2 && nb0) { const lo = i2 < i0 ? i2 : i0, pos = cur[lo]++; edgeHi[pos] = i2 < i0 ? i0 : i2; edgeHe[pos] = t3 + 2; edgeTri[pos] = t; }
  }
  const twin = new Int32Array(HE).fill(-1);
  for (let v = 0; v < V; v++) {
    if (!nonBaseVert[v]) continue;
    const start = head[v], end = head[v + 1], len = end - start;
    if (len < 2) continue;
    if (len > 32) {
      const seen = new Map();
      for (let i = start; i < end; i++) {
        const hi = edgeHi[i], prev = seen.get(hi);
        if (prev === undefined) seen.set(hi, i);
        else if (prev >= 0) {
          seen.set(hi, -1);
          const t1 = edgeTri[prev], t2 = edgeTri[i], l1 = labels[t1];
          if (t1 !== t2 && l1 !== base && l1 === labels[t2]) { const he1 = edgeHe[prev], he2 = edgeHe[i]; twin[he1] = he2; twin[he2] = he1; }
        } else if (prev === -1) {
          seen.set(hi, -2);
          for (let j = start; j < i; j++) if (edgeHi[j] === hi) twin[edgeHe[j]] = -1;
        }
      }
      continue;
    }
    for (let i = start; i < end; i++) {
      const hi = edgeHi[i];
      if (hi < 0) continue;
      let match = -1, count = 1;
      for (let j = i + 1; j < end; j++) {
        if (edgeHi[j] === hi) { edgeHi[j] = -1; match = j; count++; }
      }
      if (count === 2) {
        const t1 = edgeTri[i], t2 = edgeTri[match], l1 = labels[t1];
        if (t1 !== t2 && l1 !== base && l1 === labels[t2]) {
          const he1 = edgeHe[i], he2 = edgeHe[match];
          twin[he1] = he2; twin[he2] = he1;
        }
      }
    }
  }

  // Union-Find on non-base corners only (Base-Color Skip, H047).
  const fan = new Int32Array(HE);
  for (let idx = 0; idx < nonBaseTris; idx++) {
    const t3 = colorTris[idx] * 3;
    fan[t3] = t3; fan[t3 + 1] = t3 + 1; fan[t3 + 2] = t3 + 2;
  }
  for (let idx = 0; idx < nonBaseTris; idx++) {
    const t3 = colorTris[idx] * 3;
    for (let e = 0; e < 3; e++) {
      const he = t3 + e, otherHe = twin[he];
      if (otherHe < he) continue;
      const o3 = otherHe - (otherHe % 3);
      const n = e === 2 ? 0 : e + 1;
      const uId = ids[t3 + e], vId = ids[t3 + n];
      const oi0 = ids[o3], oi1 = ids[o3 + 1];
      const ou = oi0 === uId ? o3 : (oi1 === uId ? o3 + 1 : o3 + 2);
      const ov = oi0 === vId ? o3 : (oi1 === vId ? o3 + 1 : o3 + 2);
      const a1 = splitFind(fan, t3 + e), b1 = splitFind(fan, ou); if (a1 !== b1) fan[a1] = b1;
      const a2 = splitFind(fan, t3 + n), b2 = splitFind(fan, ov); if (a2 !== b2) fan[a2] = b2;
    }
  }

  return { twin, fan };
}

function splitEmitBodies(P, ids, T, numColors, base, area, colorStart, colorTris, nonBaseTris, inner, twin, fan, layerCInverted, lenEps) {
  const HE = T * 3;
  const bodies = [{ label: base, base: true, vertices: P, triangles: ids }];
  const slot = new Int32Array(HE).fill(-1);
  const cornerSlot = new Int32Array(nonBaseTris * 3);

  for (let color = 0; color < numColors; color++) {
    if (color === base || !(area[color] > 0)) continue;
    const cStart = colorStart[color], cEnd = colorStart[color + 1], cTris = cEnd - cStart;
    let vPairs = 0, bEdges = 0;
    for (let i = cStart, ci = 0; i < cEnd; i++, ci += 3) {
      const t3 = colorTris[i] * 3;
      const r0 = splitFind(fan, t3); if (slot[r0] < 0) slot[r0] = (vPairs++) * 2;
      const r1 = splitFind(fan, t3 + 1); if (slot[r1] < 0) slot[r1] = (vPairs++) * 2;
      const r2 = splitFind(fan, t3 + 2); if (slot[r2] < 0) slot[r2] = (vPairs++) * 2;
      cornerSlot[ci] = slot[r0]; cornerSlot[ci + 1] = slot[r1]; cornerSlot[ci + 2] = slot[r2];
      if (twin[t3] < 0) bEdges++;
      if (twin[t3 + 1] < 0) bEdges++;
      if (twin[t3 + 2] < 0) bEdges++;
    }
    const vertices = new Float64Array(vPairs * 6);
    const triangles = new Int32Array((cTris * 2 + bEdges * 2) * 3);
    const filled = new Uint8Array(vPairs);
    let tw = 0, vol6 = 0;
    for (let i = cStart, ci = 0; i < cEnd; i++, ci += 3) {
      const t3 = colorTris[i] * 3;
      const o0 = cornerSlot[ci], o1 = cornerSlot[ci + 1], o2 = cornerSlot[ci + 2];
      const v0 = ids[t3] * 3, v1 = ids[t3 + 1] * 3, v2 = ids[t3 + 2] * 3;
      const p0x = P[v0], p0y = P[v0 + 1], p0z = P[v0 + 2], i0x = inner[v0], i0y = inner[v0 + 1], i0z = inner[v0 + 2];
      const p1x = P[v1], p1y = P[v1 + 1], p1z = P[v1 + 2], i1x = inner[v1], i1y = inner[v1 + 1], i1z = inner[v1 + 2];
      const p2x = P[v2], p2y = P[v2 + 1], p2z = P[v2 + 2], i2x = inner[v2], i2y = inner[v2 + 1], i2z = inner[v2 + 2];
      if (!filled[o0 >> 1]) {
        filled[o0 >> 1] = 1; const vo = o0 * 3;
        vertices[vo] = p0x; vertices[vo + 1] = p0y; vertices[vo + 2] = p0z;
        vertices[vo + 3] = i0x; vertices[vo + 4] = i0y; vertices[vo + 5] = i0z;
      }
      if (!filled[o1 >> 1]) {
        filled[o1 >> 1] = 1; const vo = o1 * 3;
        vertices[vo] = p1x; vertices[vo + 1] = p1y; vertices[vo + 2] = p1z;
        vertices[vo + 3] = i1x; vertices[vo + 4] = i1y; vertices[vo + 5] = i1z;
      }
      if (!filled[o2 >> 1]) {
        filled[o2 >> 1] = 1; const vo = o2 * 3;
        vertices[vo] = p2x; vertices[vo + 1] = p2y; vertices[vo + 2] = p2z;
        vertices[vo + 3] = i2x; vertices[vo + 4] = i2y; vertices[vo + 5] = i2z;
      }
      triangles[tw] = o0; triangles[tw + 1] = o1; triangles[tw + 2] = o2;
      triangles[tw + 3] = o0 + 1; triangles[tw + 4] = o2 + 1; triangles[tw + 5] = o1 + 1;
      tw += 6;
      vol6 += (p0x * (p1y * p2z - p1z * p2y) - p0y * (p1x * p2z - p1z * p2x) + p0z * (p1x * p2y - p1y * p2x))
            + (i0x * (i2y * i1z - i2z * i1y) - i0y * (i2x * i1z - i2z * i1x) + i0z * (i2x * i1y - i2y * i1x));
      if (twin[t3] < 0) {
        triangles[tw] = o1; triangles[tw + 1] = o0; triangles[tw + 2] = o0 + 1;
        triangles[tw + 3] = o1; triangles[tw + 4] = o0 + 1; triangles[tw + 5] = o1 + 1;
        tw += 6;
        vol6 += (p1x * (p0y * i0z - p0z * i0y) - p1y * (p0x * i0z - p0z * i0x) + p1z * (p0x * i0y - p0y * i0x))
              + (p1x * (i0y * i1z - i0z * i1y) - p1y * (i0x * i1z - i0z * i1x) + p1z * (i0x * i1y - i0y * i1x));
      }
      if (twin[t3 + 1] < 0) {
        triangles[tw] = o2; triangles[tw + 1] = o1; triangles[tw + 2] = o1 + 1;
        triangles[tw + 3] = o2; triangles[tw + 4] = o1 + 1; triangles[tw + 5] = o2 + 1;
        tw += 6;
        vol6 += (p2x * (p1y * i1z - p1z * i1y) - p2y * (p1x * i1z - p1z * i1x) + p2z * (p1x * i1y - p1y * i1x))
              + (p2x * (i1y * i2z - i1z * i2y) - p2y * (i1x * i2z - i1z * i2x) + p2z * (i1x * i2y - i1y * i2x));
      }
      if (twin[t3 + 2] < 0) {
        triangles[tw] = o0; triangles[tw + 1] = o2; triangles[tw + 2] = o2 + 1;
        triangles[tw + 3] = o0; triangles[tw + 4] = o2 + 1; triangles[tw + 5] = o0 + 1;
        tw += 6;
        vol6 += (p0x * (p2y * i2z - p2z * i2y) - p0y * (p2x * i2z - p2z * i2x) + p0z * (p2x * i2y - p2y * i2x))
              + (p0x * (i2y * i0z - i2z * i0y) - p0y * (i2x * i0z - i2z * i0x) + p0z * (i2x * i0y - i2y * i0x));
      }
    }
    // Layer D (H038 + H103): Authoritative closed-body signed-volume & inner-inversion certificate.
    const auditBody = () => {
      let vol6 = 0, inv = 0;
      for (let i = 0; i < tw; i += 3) {
        const a = triangles[i] * 3, b = triangles[i + 1] * 3, c = triangles[i + 2] * 3;
        vol6 += vertices[a] * (vertices[b + 1] * vertices[c + 2] - vertices[b + 2] * vertices[c + 1])
              - vertices[a + 1] * (vertices[b] * vertices[c + 2] - vertices[b + 2] * vertices[c])
              + vertices[a + 2] * (vertices[b] * vertices[c + 1] - vertices[b + 1] * vertices[c]);
      }
      for (let i = 0; i + 5 < tw; i += 3) {
        const a0 = triangles[i], b0 = triangles[i + 1], c0 = triangles[i + 2];
        const a1 = triangles[i + 3], b1 = triangles[i + 4], c1 = triangles[i + 5];
        if (a1 === a0 + 1 && b1 === c0 + 1 && c1 === b0 + 1) {
          const p0 = a0 * 3, q0 = b0 * 3, r0 = c0 * 3;
          const ox1 = vertices[q0] - vertices[p0], oy1 = vertices[q0 + 1] - vertices[p0 + 1], oz1 = vertices[q0 + 2] - vertices[p0 + 2];
          const ox2 = vertices[r0] - vertices[p0], oy2 = vertices[r0 + 1] - vertices[p0 + 1], oz2 = vertices[r0 + 2] - vertices[p0 + 2];
          const onx = oy1 * oz2 - oz1 * oy2, ony = oz1 * ox2 - ox1 * oz2, onz = ox1 * oy2 - oy1 * ox2;
          if (onx * onx + ony * ony + onz * onz > lenEps * lenEps) {
            const p1 = a1 * 3, q1 = c1 * 3, r1 = b1 * 3;
            const ix1 = vertices[q1] - vertices[p1], iy1 = vertices[q1 + 1] - vertices[p1 + 1], iz1 = vertices[q1 + 2] - vertices[p1 + 2];
            const ix2 = vertices[r1] - vertices[p1], iy2 = vertices[r1 + 1] - vertices[p1 + 1], iz2 = vertices[r1 + 2] - vertices[p1 + 2];
            const inx = iy1 * iz2 - iz1 * iy2, iny = iz1 * ix2 - ix1 * iz2, inz = ix1 * iy2 - iy1 * ix2;
            if (onx * inx + ony * iny + onz * inz <= 0) inv++;
          }
          i += 3;
        }
      }
      return { vol6, inv };
    };
    let cert = (vol6 > 0 && layerCInverted === 0) ? { vol6, inv: 0 } : auditBody();
    if (cert.inv > 0) {
      // First shrink ONLY the 3 vertices of inverted inner triangles locally (preserving full depth everywhere else!).
      for (let step = 0; step < 32 && cert.inv > 0; step++) {
        let fixed = 0;
        for (let i = 0; i + 5 < tw; i += 3) {
          const a0 = triangles[i], b0 = triangles[i + 1], c0 = triangles[i + 2];
          const a1 = triangles[i + 3], b1 = triangles[i + 4], c1 = triangles[i + 5];
          if (a1 === a0 + 1 && b1 === c0 + 1 && c1 === b0 + 1) {
            const p0 = a0 * 3, q0 = b0 * 3, r0 = c0 * 3;
            const ox1 = vertices[q0] - vertices[p0], oy1 = vertices[q0 + 1] - vertices[p0 + 1], oz1 = vertices[q0 + 2] - vertices[p0 + 2];
            const ox2 = vertices[r0] - vertices[p0], oy2 = vertices[r0 + 1] - vertices[p0 + 1], oz2 = vertices[r0 + 2] - vertices[p0 + 2];
            const onx = oy1 * oz2 - oz1 * oy2, ony = oz1 * ox2 - ox1 * oz2, onz = ox1 * oy2 - oy1 * ox2;
            if (onx * onx + ony * ony + onz * onz > lenEps * lenEps) {
              const p1 = a1 * 3, q1 = c1 * 3, r1 = b1 * 3;
              const ix1 = vertices[q1] - vertices[p1], iy1 = vertices[q1 + 1] - vertices[p1 + 1], iz1 = vertices[q1 + 2] - vertices[p1 + 2];
              const ix2 = vertices[r1] - vertices[p1], iy2 = vertices[r1 + 1] - vertices[p1 + 1], iz2 = vertices[r1 + 2] - vertices[p1 + 2];
              const inx = iy1 * iz2 - iz1 * iy2, iny = iz1 * ix2 - ix1 * iz2, inz = ix1 * iy2 - iy1 * ix2;
              if (onx * inx + ony * iny + onz * inz <= 0) {
                for (const k of [p0, q0, r0]) {
                  vertices[k + 3] = vertices[k] + (vertices[k + 3] - vertices[k]) * 0.5;
                  vertices[k + 4] = vertices[k + 1] + (vertices[k + 4] - vertices[k + 1]) * 0.5;
                  vertices[k + 5] = vertices[k + 2] + (vertices[k + 5] - vertices[k + 2]) * 0.5;
                }
                fixed++;
              }
            }
            i += 3;
          }
        }
        if (!fixed) break;
        cert = auditBody();
      }
    }
    if (cert.vol6 <= 0 || cert.inv > 0) {
      for (let step = 0; step < 16 && (cert.vol6 <= 0 || cert.inv > 0); step++) {
        for (let k = 0; k < vertices.length; k += 6) {
          vertices[k + 3] = vertices[k] + (vertices[k + 3] - vertices[k]) * 0.5;
          vertices[k + 4] = vertices[k + 1] + (vertices[k + 4] - vertices[k + 1]) * 0.5;
          vertices[k + 5] = vertices[k + 2] + (vertices[k + 5] - vertices[k + 2]) * 0.5;
        }
        cert = auditBody();
      }
    }
    bodies.push({ label: color, base: false, vertices, triangles });
  }
  return bodies;
}

export function splitByColor(result, depth, welded = weld(result)) {
  if (!(depth > 0) || !Number.isFinite(depth)) throw new Error('Choose a color depth above zero');
  const { ids, positions: P } = welded, labels = welded.labels ?? result.labels, faceGroups = welded.faceGroups ?? result.faceGroups;
  const T = labels.length, V = P.length / 3, numColors = result.palette.length;

  // Pass 1: Angle-weighted vertex normals, unit face normals, per-color area & face counts, AABB & avg edge.
  const normals = new Float64Array(V * 3), faceNorms = new Float64Array(T * 3);
  const area = new Float64Array(numColors), colorCounts = new Int32Array(numColors);
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let edgeLenSum = 0, validTris = 0;
  for (let v = 0; v < V * 3; v += 3) {
    const x = P[v], y = P[v + 1], z = P[v + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const ex = maxX - minX, ey = maxY - minY, ez = maxZ - minZ;
  const maxExt = Math.max(ex, ey, ez, 1e-12);
  const lenEps = Math.max(1e-30, maxExt * maxExt * 1e-15);
  for (let t = 0; t < T; t++) {
    const lbl = labels[t];
    colorCounts[lbl]++;
    const t3 = t * 3, a = ids[t3] * 3, b = ids[t3 + 1] * 3, c = ids[t3 + 2] * 3;
    const ax = P[a], ay = P[a + 1], az = P[a + 2];
    const bx = P[b], by = P[b + 1], bz = P[b + 2];
    const cx = P[c], cy = P[c + 1], cz = P[c + 2];
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len <= lenEps) continue;
    const inv = 1 / len, fnx = nx * inv, fny = ny * inv, fnz = nz * inv;
    faceNorms[t3] = fnx; faceNorms[t3 + 1] = fny; faceNorms[t3 + 2] = fnz;
    const bcx = cx - bx, bcy = cy - by, bcz = cz - bz;
    const thA = fastAtan2Pos(len, abx * acx + aby * acy + abz * acz);
    const thB = fastAtan2Pos(len, -(abx * bcx + aby * bcy + abz * bcz));
    const thC = thA + thB < 3.141592653589793 ? 3.141592653589793 - thA - thB : 0;
    normals[a] += fnx * thA; normals[a + 1] += fny * thA; normals[a + 2] += fnz * thA;
    normals[b] += fnx * thB; normals[b + 1] += fny * thB; normals[b + 2] += fnz * thB;
    normals[c] += fnx * thC; normals[c + 1] += fny * thC; normals[c + 2] += fnz * thC;
    area[lbl] += len * 0.5;
    if ((t & 7) === 0) { edgeLenSum += Math.sqrt(abx * abx + aby * aby + abz * abz); validTris++; }
  }
  let base = 0; for (let c = 1; c < numColors; c++) if (area[c] > area[base]) base = c;
  let nonBaseTris = 0;
  for (let c = 0; c < numColors; c++) if (c !== base && area[c] > 0) nonBaseTris += colorCounts[c];
  if (nonBaseTris === 0) return [{ label: base, base: true, vertices: P, triangles: ids }];

  // Bucket non-base triangles by color in one flat Int32Array (H047).
  const colorStart = new Int32Array(numColors + 1);
  for (let c = 0; c < numColors; c++) {
    colorStart[c + 1] = colorStart[c] + (c !== base && area[c] > 0 ? colorCounts[c] : 0);
  }
  const colorTris = new Int32Array(nonBaseTris);
  const colorWrite = colorStart.slice(0, numColors);

  for (let v = 0; v < V * 3; v += 3) {
    const nx = normals[v], ny = normals[v + 1], nz = normals[v + 2], length = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (length > 0) { const inv = 1 / length; normals[v] *= inv; normals[v + 1] *= inv; normals[v + 2] *= inv; }
  }

  // Pass 2: Clamped min-cosine miter + mark non-base vertices & groups + bucket non-base triangles.
  const minCos = new Float64Array(V).fill(1);
  const nonBaseVert = new Uint8Array(V);
  const vGroup = new Int32Array(V);
  for (let t = 0; t < T; t++) {
    const lbl = labels[t], isNB = lbl !== base && area[lbl] > 0;
    if (isNB) colorTris[colorWrite[lbl]++] = t;
    const t3 = t * 3, fnx = faceNorms[t3], fny = faceNorms[t3 + 1], fnz = faceNorms[t3 + 2];
    const fg = faceGroups ? faceGroups[t] : 0;
    const valid = fnx !== 0 || fny !== 0 || fnz !== 0;
    const i0 = ids[t3], i1 = ids[t3 + 1], i2 = ids[t3 + 2];
    vGroup[i0] = fg; vGroup[i1] = fg; vGroup[i2] = fg;
    if (isNB) { nonBaseVert[i0] = 1; nonBaseVert[i1] = 1; nonBaseVert[i2] = 1; }
    if (valid) {
      let v3 = i0 * 3, d = normals[v3] * fnx + normals[v3 + 1] * fny + normals[v3 + 2] * fnz;
      if (d < minCos[i0]) minCos[i0] = d;
      v3 = i1 * 3; d = normals[v3] * fnx + normals[v3 + 1] * fny + normals[v3 + 2] * fnz;
      if (d < minCos[i1]) minCos[i1] = d;
      v3 = i2 * 3; d = normals[v3] * fnx + normals[v3 + 1] * fny + normals[v3 + 2] * fnz;
      if (d < minCos[i2]) minCos[i2] = d;
    }
  }

  const MITER_INV_MAX = 1 / 1.75;
  const offDir = new Float64Array(V * 3), offMag = new Float64Array(V);
  const h = new Float64Array(V);
  for (let vi = 0; vi < V; vi++) {
    if (!nonBaseVert[vi]) continue;
    const v3 = vi * 3, mc = minCos[vi];
    const miter = mc > 0.1 ? 1 / Math.max(mc, MITER_INV_MAX) : 1;
    offDir[v3] = normals[v3] * miter;
    offDir[v3 + 1] = normals[v3 + 1] * miter;
    offDir[v3 + 2] = normals[v3 + 2] * miter;
    offMag[vi] = miter;
    h[vi] = depth;
  }

  // Layer A (H028): Focal-surface & directional edge-contraction bound on non-base triangle edges.
  for (let idx = 0; idx < nonBaseTris; idx++) {
    const t3 = colorTris[idx] * 3;
    const i0 = ids[t3], i1 = ids[t3 + 1], i2 = ids[t3 + 2];
    for (let e = 0; e < 3; e++) {
      const u = e === 0 ? i0 : e === 1 ? i1 : i2;
      const v = e === 0 ? i1 : e === 1 ? i2 : i0;
      const u3 = u * 3, v3 = v * 3;
      const dpx = P[v3] - P[u3], dpy = P[v3 + 1] - P[u3 + 1], dpz = P[v3 + 2] - P[u3 + 2];
      const dp2 = dpx * dpx + dpy * dpy + dpz * dpz;
      if (dp2 <= maxExt * maxExt * 1e-24) continue;
      const ddx = offDir[v3] - offDir[u3], ddy = offDir[v3 + 1] - offDir[u3 + 1], ddz = offDir[v3 + 2] - offDir[u3 + 2];
      const dot = dpx * ddx + dpy * ddy + dpz * ddz;
      if (dot > maxExt * 1e-18) {
        const cap = 0.75 * dp2 / dot;
        if (cap < h[u]) h[u] = cap;
        if (cap < h[v]) h[v] = cap;
      }
    }
  }

  const { inner, layerCInverted } = splitGridAndRay(P, ids, normals, minCos, depth, T, V, labels, faceNorms, faceGroups, vGroup, nonBaseVert, offDir, offMag, h, colorTris, nonBaseTris, minX, minY, minZ, maxX, maxY, maxZ, edgeLenSum, validTris, maxExt);
  const { twin, fan } = splitBuildTwinAndFan(ids, T, V, labels, base, nonBaseVert, colorTris, nonBaseTris);
  return splitEmitBodies(P, ids, T, numColors, base, area, colorStart, colorTris, nonBaseTris, inner, twin, fan, layerCInverted, lenEps);
}

export function checkScale(scale) { if (!Number.isFinite(scale) || scale <= 0 || scale > 1e6) throw new Error('Choose a valid millimeters-per-model-unit scale'); }
export function stlBytes(vertices, triangles) {
  const count = triangles.length / 3, bytes = new Uint8Array(84 + count * 50), view = new DataView(bytes.buffer);
  view.setUint32(80, count, true);
  for (let t = 0, ti = 0, at = 84; t < count; t++, ti += 3, at += 50) {
    const a = triangles[ti] * 3, b = triangles[ti + 1] * 3, c = triangles[ti + 2] * 3;
    const ax = vertices[a], ay = vertices[a + 1], az = vertices[a + 2];
    const bx = vertices[b], by = vertices[b + 1], bz = vertices[b + 2];
    const cx = vertices[c], cy = vertices[c + 1], cz = vertices[c + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const inv = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
    view.setFloat32(at, nx * inv, true);
    view.setFloat32(at + 4, ny * inv, true);
    view.setFloat32(at + 8, nz * inv, true);
    view.setFloat32(at + 12, ax, true); view.setFloat32(at + 16, ay, true); view.setFloat32(at + 20, az, true);
    view.setFloat32(at + 24, bx, true); view.setFloat32(at + 28, by, true); view.setFloat32(at + 32, bz, true);
    view.setFloat32(at + 36, cx, true); view.setFloat32(at + 40, cy, true); view.setFloat32(at + 44, cz, true);
  }
  return bytes;
}

// Rewrites a binary STL (model units, Y up) in millimetres, Z up and on the bed.
export function printStl(data, scale, bed) {
  if (!Number.isFinite(scale) || scale <= 0 || scale > 1e6) throw new Error('Choose a valid millimeters-per-model-unit scale');
  const source = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const bytes = source.slice(), view = new DataView(bytes.buffer), count = bytes.length >= 84 ? view.getUint32(80, true) : -1;
  if (count < 0 || bytes.length !== 84 + count * 50) throw new Error('Print-ready STL needs a binary STL');
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let t = 0, at = 96; t < count; t++, at += 50) {
    let x = view.getFloat32(at, true), y = view.getFloat32(at + 4, true), z = view.getFloat32(at + 8, true);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    x = view.getFloat32(at + 12, true); y = view.getFloat32(at + 16, true); z = view.getFloat32(at + 20, true);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    x = view.getFloat32(at + 24, true); y = view.getFloat32(at + 28, true); z = view.getFloat32(at + 32, true);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = bed ? bed[0] / 2 : 0, cy = bed ? bed[1] / 2 : 0;
  const ox = cx - (minX + maxX) / 2 * scale, oy = cy + (minZ + maxZ) / 2 * scale, oz = -minY * scale;
  for (let t = 0, at = 84; t < count; t++, at += 50) {
    const nx = view.getFloat32(at, true), ny = view.getFloat32(at + 4, true), nz = view.getFloat32(at + 8, true);
    view.setFloat32(at, nx, true); view.setFloat32(at + 4, -nz, true); view.setFloat32(at + 8, ny, true);
    let x = view.getFloat32(at + 12, true), y = view.getFloat32(at + 16, true), z = view.getFloat32(at + 20, true);
    view.setFloat32(at + 12, x * scale + ox, true); view.setFloat32(at + 16, -z * scale + oy, true); view.setFloat32(at + 20, y * scale + oz, true);
    x = view.getFloat32(at + 24, true); y = view.getFloat32(at + 28, true); z = view.getFloat32(at + 32, true);
    view.setFloat32(at + 24, x * scale + ox, true); view.setFloat32(at + 28, -z * scale + oy, true); view.setFloat32(at + 32, y * scale + oz, true);
    x = view.getFloat32(at + 36, true); y = view.getFloat32(at + 40, true); z = view.getFloat32(at + 44, true);
    view.setFloat32(at + 36, x * scale + ox, true); view.setFloat32(at + 40, -z * scale + oy, true); view.setFloat32(at + 44, y * scale + oz, true);
  }
  return bytes;
}

// Slice-by-8 IEEE 802.3 CRC32 (H044).
const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
let crcT0, crcT1, crcT2, crcT3, crcT4, crcT5, crcT6, crcT7;
function crc32(bytes) {
  if (!crcT0) {
    crcT0 = new Uint32Array(256); crcT1 = new Uint32Array(256); crcT2 = new Uint32Array(256); crcT3 = new Uint32Array(256);
    crcT4 = new Uint32Array(256); crcT5 = new Uint32Array(256); crcT6 = new Uint32Array(256); crcT7 = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcT0[n] = c;
    }
    for (let n = 0; n < 256; n++) {
      crcT1[n] = (crcT0[n] >>> 8) ^ crcT0[crcT0[n] & 255];
      crcT2[n] = (crcT1[n] >>> 8) ^ crcT0[crcT1[n] & 255];
      crcT3[n] = (crcT2[n] >>> 8) ^ crcT0[crcT2[n] & 255];
      crcT4[n] = (crcT3[n] >>> 8) ^ crcT0[crcT3[n] & 255];
      crcT5[n] = (crcT4[n] >>> 8) ^ crcT0[crcT4[n] & 255];
      crcT6[n] = (crcT5[n] >>> 8) ^ crcT0[crcT5[n] & 255];
      crcT7[n] = (crcT6[n] >>> 8) ^ crcT0[crcT6[n] & 255];
    }
  }
  let crc = 0xffffffff, i = 0;
  const len = bytes.length;
  const t0 = crcT0, t1 = crcT1, t2 = crcT2, t3 = crcT3, t4 = crcT4, t5 = crcT5, t6 = crcT6, t7 = crcT7;
  if (IS_LE && len >= 16) {
    const mis = (4 - (bytes.byteOffset & 3)) & 3;
    while (i < mis) crc = t0[(crc ^ bytes[i++]) & 255] ^ (crc >>> 8);
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset + i, (len - i) >>> 2);
    const wLim = u32.length - 1;
    let w = 0;
    for (; w < wLim; w += 2) {
      crc ^= u32[w];
      const d = u32[w + 1];
      crc = t7[crc & 255] ^ t6[(crc >>> 8) & 255] ^ t5[(crc >>> 16) & 255] ^ t4[crc >>> 24]
          ^ t3[d & 255] ^ t2[(d >>> 8) & 255] ^ t1[(d >>> 16) & 255] ^ t0[d >>> 24];
    }
    i += w << 2;
  }
  while (i < len) crc = t0[(crc ^ bytes[i++]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const zipEncoder = new TextEncoder();
// Stored (uncompressed) ZIP archive of { name, bytes } entries.
export function zip(files) {
  const entries = files.map(file => ({ name: zipEncoder.encode(file.name), bytes: file.bytes, crc: crc32(file.bytes) }));
  const size = entries.reduce((sum, e) => sum + 30 + e.name.length + e.bytes.length + 46 + e.name.length, 22);
  if (size > 0xffffffff || entries.length > 0xffff) throw new Error('The archive is too large; export less at once, or a smaller model');
  const out = new Uint8Array(size), view = new DataView(out.buffer); let at = 0;
  const header = (signature, e, central) => {
    view.setUint32(at, signature, true); at += 4;
    if (central) { view.setUint16(at, 20, true); at += 2; }
    view.setUint16(at, 20, true); view.setUint16(at + 2, 0x0800, true); view.setUint16(at + 4, 0, true); view.setUint16(at + 6, 0, true); view.setUint16(at + 8, 0x21, true);
    view.setUint32(at + 10, e.crc, true); view.setUint32(at + 14, e.bytes.length, true); view.setUint32(at + 18, e.bytes.length, true); view.setUint16(at + 22, e.name.length, true); view.setUint16(at + 24, 0, true); at += 26;
    if (central) { view.setUint32(at + 10, e.offset, true); at += 14; }
    out.set(e.name, at); at += e.name.length;
  };
  for (const e of entries) { e.offset = at; header(0x04034b50, e, false); out.set(e.bytes, at); at += e.bytes.length; }
  const start = at; for (const e of entries) header(0x02014b50, e, true);
  view.setUint32(at, 0x06054b50, true); view.setUint16(at + 8, entries.length, true); view.setUint16(at + 10, entries.length, true); view.setUint32(at + 12, at - start, true); view.setUint32(at + 16, start, true);
  return out;
}
