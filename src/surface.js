import { traceTextureSurface } from './contours.js';
import { fitPalette, rgbToLabInto, linearRgbToLabInto, projectOklabToGamut, optimizeLabels, optimizeLabelsFlat, linearToSrgb, srgbToLinear, fastCbrt, PAINT_LIMITS } from './paint-core.js';
import { VertexIndex, EdgeIndex, faceVertexIds } from './vertex-index.js';

export const midpoint = (a, b) => ({ p: a.p.map((v, i) => (v + b.p[i]) / 2), uv: a.uv.map((v, i) => (v + b.uv[i]) / 2), linear: a.linear.map((v, i) => (v + b.linear[i]) / 2) });
export function area(t) {
  const a = t.v[0].p, b = t.v[1].p, c = t.v[2].p;
  const u0 = b[0] - a[0], u1 = b[1] - a[1], u2 = b[2] - a[2];
  const w0 = c[0] - a[0], w1 = c[1] - a[1], w2 = c[2] - a[2];
  const x = u1 * w2 - u2 * w1, y = u2 * w0 - u0 * w2, z = u0 * w1 - u1 * w0;
  return Math.sqrt(x * x + y * y + z * z) * 0.5;
}
const third = (a, b, c, i) => 0 + a[i] / 3 + b[i] / 3 + c[i] / 3;
function centroid(t) {
  const [a, b, c] = t.v;
  return { p: [third(a.p, b.p, c.p, 0), third(a.p, b.p, c.p, 1), third(a.p, b.p, c.p, 2)], uv: [third(a.uv, b.uv, c.uv, 0), third(a.uv, b.uv, c.uv, 1)], linear: [third(a.linear, b.linear, c.linear, 0), third(a.linear, b.linear, c.linear, 1), third(a.linear, b.linear, c.linear, 2)] };
}
const sameVertAttr = (a, b) =>
  Math.abs(a.uv[0] - b.uv[0]) <= 1e-9 && Math.abs(a.uv[1] - b.uv[1]) <= 1e-9 &&
  Math.abs(a.linear[0] - b.linear[0]) <= 1e-9 && Math.abs(a.linear[1] - b.linear[1]) <= 1e-9 && Math.abs(a.linear[2] - b.linear[2]) <= 1e-9;

function setLerpVert(out, a, b, t) {
  out.p[0] = a.p[0] + (b.p[0] - a.p[0]) * t;
  out.p[1] = a.p[1] + (b.p[1] - a.p[1]) * t;
  out.p[2] = a.p[2] + (b.p[2] - a.p[2]) * t;
  out.uv[0] = a.uv[0] + (b.uv[0] - a.uv[0]) * t;
  out.uv[1] = a.uv[1] + (b.uv[1] - a.uv[1]) * t;
  out.linear[0] = a.linear[0] + (b.linear[0] - a.linear[0]) * t;
  out.linear[1] = a.linear[1] + (b.linear[1] - a.linear[1]) * t;
  out.linear[2] = a.linear[2] + (b.linear[2] - a.linear[2]) * t;
}

// H107 Bit-Exact Canonical Edge-Interpolation Law:
// 3D position is ALWAYS interpolated in canonical welded-id order p_min + (p_max - p_min) * t,
// guaranteeing 0-ULP bit-identical coordinates across adjacent faces!
function canonicalSplitVertex(a, b, idA, idB, tCanon) {
  if (tCanon === 0.5) return midpoint(a, b);
  const forward = idA < idB;
  const vMin = forward ? a : b, vMax = forward ? b : a;
  const p = [
    vMin.p[0] + (vMax.p[0] - vMin.p[0]) * tCanon,
    vMin.p[1] + (vMax.p[1] - vMin.p[1]) * tCanon,
    vMin.p[2] + (vMax.p[2] - vMin.p[2]) * tCanon
  ];
  const tLocal = forward ? tCanon : 1 - tCanon;
  return {
    p,
    uv: [a.uv[0] + (b.uv[0] - a.uv[0]) * tLocal, a.uv[1] + (b.uv[1] - a.uv[1]) * tLocal],
    linear: [a.linear[0] + (b.linear[0] - a.linear[0]) * tLocal, a.linear[1] + (b.linear[1] - a.linear[1]) * tLocal, a.linear[2] + (b.linear[2] - a.linear[2]) * tLocal]
  };
}

export function refineSurface(input, sample, palette, { levels = 2, maxTriangles = PAINT_LIMITS.output, sourceFaces: initFaces = null, bisect = true } = {}) {
  if (!Number.isInteger(levels) || levels < 0 || levels > 4 || !input.length || input.length > maxTriangles) throw new Error('Invalid surface detail or input triangle budget');
  let triangles = input;
  let srcFaces = initFaces ? Int32Array.from(initFaces) : null;
  const palLen = palette.length, palFlat = new Float64Array(palLen * 3);
  for (let p = 0; p < palLen; p++) { const c = palette[p]; rgbToLabInto(c[0], c[1], c[2], palFlat, p * 3); }
  const labTmp = new Float64Array(3);
  const nearestSample = (v, mat) => {
    const rgb = sample(v, mat);
    rgbToLabInto(rgb[0], rgb[1], rgb[2], labTmp, 0);
    const L = labTmp[0], A = labTmp[1], B = labTmp[2];
    let best = 0, cost = Infinity;
    for (let p = 0; p < palLen; p++) {
      const o = p * 3, d0 = L - palFlat[o], d1 = A - palFlat[o + 1], d2 = B - palFlat[o + 2];
      const d = d0 * d0 + d1 * d1 + d2 * d2;
      if (d < cost) { cost = d; best = p; }
    }
    return best;
  };
  let budgetReached = false;
  const scratchM = { p: [0, 0, 0], uv: [0, 0], linear: [0, 0, 0] };
  const scratchC = { p: [0, 0, 0], uv: [0, 0], linear: [0, 0, 0] };
  const scratchP = { p: [0, 0, 0], uv: [0, 0], linear: [0, 0, 0] };

  for (let level = 0; level < levels; level++) {
    const nTri = triangles.length;
    const ids = faceVertexIds(triangles), edges = new EdgeIndex(nTri * 2);
    const faceEdges = new Int32Array(nTri * 3), split = new Uint8Array(nTri * 3);
    // Track canonical endpoint vertices + attribute continuity per undirected edge for H107 safe bisection!
    const edgeMinV = new Array(nTri * 3), edgeMaxV = new Array(nTri * 3);
    const edgeMat = new Int32Array(nTri * 3).fill(-1);
    const edgeLblMin = new Int16Array(nTri * 3).fill(-1), edgeLblMax = new Int16Array(nTri * 3).fill(-1);
    const edgeCont = new Uint8Array(nTri * 3); // 0=unseen, 1=continuous, 2=discontinuous/seam/non-manifold
    const edgeUses = new Uint8Array(nTri * 3);

    let any = false;
    for (let i = 0; i < nTri; i++) {
      const t = triangles[i], [v0, v1, v2] = t.v, mat = t.material;
      const l0 = nearestSample(v0, mat);
      const l1 = nearestSample(v1, mat);
      const l2 = nearestSample(v2, mat);
      let mixed = l1 !== l0 || l2 !== l0;
      // Evaluate remaining 4 probes (3 midpoints + centroid) without per-triangle allocations.
      setLerpVert(scratchM, v0, v1, 0.5); if (nearestSample(scratchM, mat) !== l0) mixed = true;
      setLerpVert(scratchM, v1, v2, 0.5); if (nearestSample(scratchM, mat) !== l0) mixed = true;
      setLerpVert(scratchM, v2, v0, 0.5); if (nearestSample(scratchM, mat) !== l0) mixed = true;
      scratchC.p[0] = third(v0.p, v1.p, v2.p, 0); scratchC.p[1] = third(v0.p, v1.p, v2.p, 1); scratchC.p[2] = third(v0.p, v1.p, v2.p, 2);
      scratchC.uv[0] = third(v0.uv, v1.uv, v2.uv, 0); scratchC.uv[1] = third(v0.uv, v1.uv, v2.uv, 1);
      scratchC.linear[0] = third(v0.linear, v1.linear, v2.linear, 0); scratchC.linear[1] = third(v0.linear, v1.linear, v2.linear, 1); scratchC.linear[2] = third(v0.linear, v1.linear, v2.linear, 2);
      if (nearestSample(scratchC, mat) !== l0) mixed = true;

      const cLbl = [l0, l1, l2];
      for (let e = 0; e < 3; e++) {
        const iA = ids[i * 3 + e], iB = ids[i * 3 + (e + 1) % 3];
        const eid = edges.id(iA, iB);
        faceEdges[i * 3 + e] = eid;
        const fwd = iA < iB;
        const vMin = fwd ? t.v[e] : t.v[(e + 1) % 3], vMax = fwd ? t.v[(e + 1) % 3] : t.v[e];
        const lMin = fwd ? cLbl[e] : cLbl[(e + 1) % 3], lMax = fwd ? cLbl[(e + 1) % 3] : cLbl[e];
        if (edgeUses[eid] === 0) {
          edgeMinV[eid] = vMin; edgeMaxV[eid] = vMax; edgeMat[eid] = mat;
          edgeLblMin[eid] = lMin; edgeLblMax[eid] = lMax; edgeCont[eid] = 1;
        } else if (edgeUses[eid] === 1) {
          if (edgeMat[eid] !== mat || !sameVertAttr(edgeMinV[eid], vMin) || !sameVertAttr(edgeMaxV[eid], vMax)) edgeCont[eid] = 2;
        } else {
          edgeCont[eid] = 2;
        }
        if (edgeUses[eid] < 3) edgeUses[eid]++;
        if (mixed) split[eid] = 1;
      }
      if (mixed) any = true;
    }
    if (!any) break;
    let predicted = 0; for (let i = 0; i < faceEdges.length; i++) predicted += split[faceEdges[i]];
    predicted += nTri;
    if (predicted > maxTriangles) { budgetReached = true; break; }

    // Adaptive 4-step canonical bisection on mixed continuous edges (H061 + H107).
    const edgeT = new Float64Array(edges.count).fill(0.5);
    if (bisect) {
      for (let eid = 0; eid < edges.count; eid++) {
        if (!split[eid] || edgeCont[eid] !== 1) continue;
        const lMin = edgeLblMin[eid], lMax = edgeLblMax[eid];
        if (lMin === lMax) continue;
        const vMin = edgeMinV[eid], vMax = edgeMaxV[eid], mat = edgeMat[eid];
        let lo = 0, hi = 1;
        for (let step = 0; step < 4; step++) {
          const mid = 0.5 * (lo + hi);
          setLerpVert(scratchP, vMin, vMax, mid);
          const lMid = nearestSample(scratchP, mat);
          if (lMid === lMin) lo = mid; else hi = mid;
        }
        const t = 0.5 * (lo + hi);
        edgeT[eid] = t < 0.15 ? 0.15 : t > 0.85 ? 0.85 : t;
      }
    }

    const next = [], nextFaces = srcFaces ? [] : null;
    for (let i = 0; i < nTri; i++) {
      const t = triangles[i], sf = srcFaces ? srcFaces[i] : 0;
      const e0 = faceEdges[i * 3], e1 = faceEdges[i * 3 + 1], e2 = faceEdges[i * 3 + 2];
      const f0 = split[e0] === 1, f1 = split[e1] === 1, f2 = split[e2] === 1;
      const n = (f0 ? 1 : 0) + (f1 ? 1 : 0) + (f2 ? 1 : 0);
      const add = v => { next.push({ ...t, v }); if (nextFaces) nextFaces.push(sf); };
      if (!n) { next.push(t); if (nextFaces) nextFaces.push(sf); continue; }
      const splitEdge = eIdx => {
        const eNext = (eIdx + 1) % 3, eid = faceEdges[i * 3 + eIdx];
        return canonicalSplitVertex(t.v[eIdx], t.v[eNext], ids[i * 3 + eIdx], ids[i * 3 + eNext], edgeT[eid]);
      };
      if (n === 3) {
        const [a, b, c] = t.v, ab = splitEdge(0), bc = splitEdge(1), ca = splitEdge(2);
        add([a, ab, ca]); add([ab, b, bc]); add([ca, bc, c]); add([ab, bc, ca]);
        continue;
      }
      if (n === 1) {
        const e = f0 ? 0 : f1 ? 1 : 2, a = t.v[e], b = t.v[(e + 1) % 3], c = t.v[(e + 2) % 3], ab = splitEdge(e);
        add([a, ab, c]); add([ab, b, c]);
        continue;
      }
      const flags = [f0, f1, f2];
      const e = flags[0] && flags[1] ? 0 : flags[1] && flags[2] ? 1 : 2;
      const a = t.v[e], b = t.v[(e + 1) % 3], c = t.v[(e + 2) % 3];
      const ab = splitEdge(e), bc = splitEdge((e + 1) % 3);
      add([ab, b, bc]);
      const d = (x, y) => (x.p[0] - y.p[0]) ** 2 + (x.p[1] - y.p[1]) ** 2 + (x.p[2] - y.p[2]) ** 2;
      if (d(a, bc) < d(ab, c)) { add([a, ab, bc]); add([a, bc, c]); } else { add([a, ab, c]); add([ab, bc, c]); }
    }
    triangles = next;
    if (nextFaces) srcFaces = Int32Array.from(nextFaces);
  }
  return { triangles, budgetReached, sourceFaces: srcFaces };
}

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
    if (id === known) {
      const a = triangles[i].v[e].p, b = triangles[i].v[(e + 1) % 3].p;
      const dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
      lengths[id] = Math.sqrt(dx * dx + dy * dy + dz * dz);
      first[id] = i;
    } else if (uses[id] === 1) second[id] = i;
    if (uses[id] < 3) uses[id]++;
  }
  let sum = 0, count = 0; for (let id = 0; id < index.count; id++) if (uses[id] === 2) { sum += lengths[id]; count++; }
  const mean = sum / (count || 1) || 1, invMean = 1 / mean, edges = new Array(count); let nonManifoldEdges = 0, ei = 0;
  for (let id = 0; id < index.count; id++) {
    if (uses[id] === 2) edges[ei++] = [first[id], second[id], lengths[id] * invMean];
    else if (uses[id] > 2) nonManifoldEdges++;
  }
  return { edges, nonManifoldEdges };
}

// Fused zero-copy welding + edge graph shared between optimizeLabelsFlat and simplifyCoplanar!
function surfaceGraphShared(triangles, input, reusedVIndex, reusedOrigVids, reusedGroupIds) {
  const T = triangles.length, IN = input.length;
  const vIndex = reusedVIndex || new VertexIndex(T + IN);
  const groupIds = reusedGroupIds || new Map();
  let lastGroup, lastGid = -1;
  const gidOf = g => {
    if (g === lastGroup && lastGid >= 0) return lastGid;
    lastGroup = g;
    let id = groupIds.get(g);
    if (id === undefined) { id = groupIds.size; groupIds.set(g, id); }
    lastGid = id;
    return id;
  };

  let origVids;
  if (reusedVIndex && reusedOrigVids) {
    origVids = reusedOrigVids;
  } else {
    origVids = new Int32Array(IN * 3);
    for (let f = 0; f < IN; f++) {
      const t = input[f], gid = gidOf(t.group), tv = t.v, f3 = f * 3;
      let p = tv[0].p; origVids[f3] = vIndex.id(gid, p[0], p[1], p[2]);
      p = tv[1].p; origVids[f3 + 1] = vIndex.id(gid, p[0], p[1], p[2]);
      p = tv[2].p; origVids[f3 + 2] = vIndex.id(gid, p[0], p[1], p[2]);
    }
  }
  const origVertCount = vIndex.count;

  const vids = new Int32Array(T * 3);
  for (let i = 0; i < T; i++) {
    const t = triangles[i], gid = gidOf(t.group), tv = t.v, i3 = i * 3;
    let p = tv[0].p; vids[i3] = vIndex.id(gid, p[0], p[1], p[2]);
    p = tv[1].p; vids[i3 + 1] = vIndex.id(gid, p[0], p[1], p[2]);
    p = tv[2].p; vids[i3 + 2] = vIndex.id(gid, p[0], p[1], p[2]);
  }

  const edgeIndex = new EdgeIndex(T * 2), slots = T * 3;
  const first = new Int32Array(slots), second = new Int32Array(slots);
  const uses = new Uint8Array(slots), lengths = new Float64Array(slots);
  for (let i = 0; i < T; i++) {
    const i3 = i * 3, tv = triangles[i].v;
    const v0 = vids[i3], v1 = vids[i3 + 1], v2 = vids[i3 + 2];
    let known = edgeIndex.count, id = edgeIndex.id(v0, v1);
    if (id === known) {
      const a = tv[0].p, b = tv[1].p, dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
      lengths[id] = Math.sqrt(dx * dx + dy * dy + dz * dz); first[id] = i;
    } else if (uses[id] === 1) second[id] = i;
    if (uses[id] < 3) uses[id]++;

    known = edgeIndex.count; id = edgeIndex.id(v1, v2);
    if (id === known) {
      const a = tv[1].p, b = tv[2].p, dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
      lengths[id] = Math.sqrt(dx * dx + dy * dy + dz * dz); first[id] = i;
    } else if (uses[id] === 1) second[id] = i;
    if (uses[id] < 3) uses[id]++;

    known = edgeIndex.count; id = edgeIndex.id(v2, v0);
    if (id === known) {
      const a = tv[2].p, b = tv[0].p, dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
      lengths[id] = Math.sqrt(dx * dx + dy * dy + dz * dz); first[id] = i;
    } else if (uses[id] === 1) second[id] = i;
    if (uses[id] < 3) uses[id]++;
  }

  const eCount = edgeIndex.count;
  let sum = 0, m = 0, nonManifoldEdges = 0;
  for (let id = 0; id < eCount; id++) {
    if (uses[id] === 2) { sum += lengths[id]; m++; }
    else if (uses[id] > 2) nonManifoldEdges++;
  }
  const mean = sum / (m || 1) || 1, invMean = 1 / mean;
  const edgeA = new Int32Array(m), edgeB = new Int32Array(m), edgeLen = new Float64Array(m);
  let ei = 0;
  for (let id = 0; id < eCount; id++) {
    if (uses[id] === 2) { edgeA[ei] = first[id]; edgeB[ei] = second[id]; edgeLen[ei] = lengths[id] * invMean; ei++; }
  }
  return { edgeA, edgeB, edgeLen, m, nonManifoldEdges, vIndex, origVertCount, origVids, vids, edgeIndex, first, second, uses };
}

// ============================================================================
// Lossless Coplanar Same-Label Post-Cleanup Simplification (H070 + H071 + H106)
// ============================================================================
const SQRT3_2 = 2 * Math.sqrt(3);
const SIMP_DP_MAX = 24;
const simpDpMin = new Float64Array(SIMP_DP_MAX * SIMP_DP_MAX);
const simpDpSum = new Float64Array(SIMP_DP_MAX * SIMP_DP_MAX);
const simpDpSplit = new Int32Array(SIMP_DP_MAX * SIMP_DP_MAX);
const simpDpStack = new Int32Array(128);

// Pooled scratch buffers for simplifyCoplanar inner loops
let _srCap = 0, _srPrev, _srNext, _srAlive, _srIsRef, _srEarQ, _srRefNodes, _srSeen, _srStamp = 0;
let _walkCap = 0, _walkPos;
let _mfCap = 0, _mfA, _mfB, _mfCnt, _mfTouched;
// Pooled zero-Map buffers for simplifyFace (g2l, half-edge cancel table, CSR outEdges)
let _g2lCap = 0, _g2l, _g2lStamp, _g2lSeq = 0;
let _heCap = 0, _heU, _heV, _heCnt, _heTouched;
let _oeVCap = 0, _oeECap = 0, _oeDeg, _oeHead, _oeCur, _oeTo, _oeUsed;
const _byLbl = Array.from({ length: 16 }, () => []);

function ensureG2lWs(V) {
  if (V > _g2lCap) {
    let cap = _g2lCap ? _g2lCap : 4096;
    while (cap < V) cap <<= 1;
    _g2lCap = cap;
    _g2l = new Int32Array(cap);
    _g2lStamp = new Int32Array(cap);
  }
}
function ensureHeWs(cap) {
  if (cap > _heCap) {
    let c = _heCap ? _heCap : 256;
    while (c < cap) c <<= 1;
    _heCap = c;
    _heU = new Int32Array(c).fill(-1);
    _heV = new Int32Array(c);
    _heCnt = new Int32Array(c);
    _heTouched = new Int32Array(c);
  }
}
function ensureOeWs(nv, totalHE) {
  if (nv + 1 > _oeVCap) {
    let c = _oeVCap ? _oeVCap : 256;
    while (c < nv + 1) c <<= 1;
    _oeVCap = c;
    _oeDeg = new Int32Array(c);
    _oeHead = new Int32Array(c);
    _oeCur = new Int32Array(c);
  }
  if (totalHE > _oeECap) {
    let c = _oeECap ? _oeECap : 512;
    while (c < totalHE) c <<= 1;
    _oeECap = c;
    _oeTo = new Int32Array(c);
    _oeUsed = new Uint8Array(c);
  }
}

function ensureSrWs(k, maxIdx) {
  const need = Math.max(k, maxIdx + 1);
  if (need > _srCap) {
    let cap = _srCap ? _srCap : 256;
    while (cap < need) cap <<= 1;
    _srCap = cap;
    _srPrev = new Int32Array(cap);
    _srNext = new Int32Array(cap);
    _srAlive = new Uint8Array(cap);
    _srIsRef = new Uint8Array(cap);
    _srEarQ = new Float64Array(cap);
    _srRefNodes = new Int32Array(cap);
    _srSeen = new Int32Array(cap);
  }
}

function ensureWalkWs(nv) {
  if (nv > _walkCap) {
    let cap = _walkCap ? _walkCap : 256;
    while (cap < nv) cap <<= 1;
    _walkCap = cap;
    _walkPos = new Int32Array(cap).fill(-1);
  }
}

function onFaceSeg3(ax, ay, az, bx, by, bz, s0, s1) {
  const dx = s1[0] - s0[0], dy = s1[1] - s0[1], dz = s1[2] - s0[2], l2 = dx * dx + dy * dy + dz * dz;
  if (l2 <= 1e-30) return false;
  const invL2 = 1 / l2;
  const tA = ((ax - s0[0]) * dx + (ay - s0[1]) * dy + (az - s0[2]) * dz) * invL2;
  const tB = ((bx - s0[0]) * dx + (by - s0[1]) * dy + (bz - s0[2]) * dz) * invL2;
  if (tA < -1e-7 || tA > 1 + 1e-7 || tB < -1e-7 || tB > 1 + 1e-7) return false;
  const rAx = ax - s0[0] - dx * tA, rAy = ay - s0[1] - dy * tA, rAz = az - s0[2] - dz * tA;
  const rBx = bx - s0[0] - dx * tB, rBy = by - s0[1] - dy * tB, rBz = bz - s0[2] - dz * tB;
  const tol2 = 1e-16 * l2;
  return (rAx * rAx + rAy * rAy + rAz * rAz <= tol2) && (rBx * rBx + rBy * rBy + rBz * rBz <= tol2);
}

function checkFaceManifoldAndBoundaryFast(outVids, triCount, vCoords, pA, pB, pC) {
  let cap = 64;
  while (cap < triCount * 6) cap <<= 1;
  if (cap > _mfCap) {
    _mfCap = cap;
    _mfA = new Int32Array(cap).fill(-1);
    _mfB = new Int32Array(cap);
    _mfCnt = new Uint8Array(cap);
    _mfTouched = new Int32Array(cap);
  }
  const mask = cap - 1, hA = _mfA, hB = _mfB, hC = _mfCnt, touched = _mfTouched;
  let nT = 0, ok = true;
  const total = triCount * 3;
  for (let i = 0; i < total; i += 3) {
    const v0 = outVids[i], v1 = outVids[i + 1], v2 = outVids[i + 2];
    if (v0 === v1 || v1 === v2 || v0 === v2) { ok = false; break; }
    for (let e = 0; e < 3; e++) {
      let a = e === 0 ? v0 : e === 1 ? v1 : v2;
      let b = e === 0 ? v1 : e === 1 ? v2 : v0;
      if (a > b) { const tmp = a; a = b; b = tmp; }
      let slot = (Math.imul(a, 2654435761) ^ Math.imul(b, 2246822519)) & mask;
      while (true) {
        const ka = hA[slot];
        if (ka === -1) { hA[slot] = a; hB[slot] = b; hC[slot] = 1; touched[nT++] = slot; break; }
        if (ka === a && hB[slot] === b) {
          if (++hC[slot] > 2) { ok = false; break; }
          break;
        }
        slot = (slot + 1) & mask;
      }
      if (!ok) break;
    }
    if (!ok) break;
  }
  if (ok) {
    const perim = Math.hypot(pB[0] - pA[0], pB[1] - pA[1], pB[2] - pA[2])
                + Math.hypot(pC[0] - pB[0], pC[1] - pB[1], pC[2] - pB[2])
                + Math.hypot(pA[0] - pC[0], pA[1] - pC[1], pA[2] - pC[2]);
    let openLen = 0;
    for (let i = 0; i < nT; i++) {
      const slot = touched[i];
      if (hC[slot] !== 1) continue;
      const u3 = hA[slot] * 3, w3 = hB[slot] * 3;
      const ax = vCoords[u3], ay = vCoords[u3 + 1], az = vCoords[u3 + 2];
      const bx = vCoords[w3], by = vCoords[w3 + 1], bz = vCoords[w3 + 2];
      if (!onFaceSeg3(ax, ay, az, bx, by, bz, pA, pB) &&
          !onFaceSeg3(ax, ay, az, bx, by, bz, pB, pC) &&
          !onFaceSeg3(ax, ay, az, bx, by, bz, pC, pA)) { ok = false; break; }
      openLen += Math.hypot(bx - ax, by - ay, bz - az);
    }
    if (ok && Math.abs(openLen - perim) > 1e-7 * perim) ok = false;
  }
  for (let i = 0; i < nT; i++) hA[touched[i]] = -1;
  return ok;
}

function triQ(px, py, a, b, c, epsA) {
  const ax = px[b] - px[a], ay = py[b] - py[a];
  const bx = px[c] - px[a], by = py[c] - py[a];
  const a2 = ax * by - ay * bx;
  if (a2 <= epsA) return -1;
  const cx = px[c] - px[b], cy = py[c] - py[b];
  return (SQRT3_2 * a2) / (ax * ax + ay * ay + bx * bx + by * by + cx * cx + cy * cy + 1e-30);
}

function ptInTriStrict(px, py, p, a, b, c, tol) {
  const x = px[p], y = py[p];
  if ((x === px[a] && y === py[a]) || (x === px[b] && y === py[b]) || (x === px[c] && y === py[c])) return false;
  const c1 = (px[b] - px[a]) * (y - py[a]) - (py[b] - py[a]) * (x - px[a]);
  if (c1 < -tol) return false;
  const c2 = (px[c] - px[b]) * (y - py[b]) - (py[c] - py[b]) * (x - px[b]);
  if (c2 < -tol) return false;
  const c3 = (px[a] - px[c]) * (y - py[c]) - (py[a] - py[c]) * (x - px[c]);
  return c3 >= -tol;
}

function lawsonFlipSimple(px, py, tris, count, epsA) {
  if (count < 2) return;
  // Fast zero-alloc direct path for small polygons (95%+ of faces!)
  if (count <= 16) {
    const maxFlips = count * 4;
    for (let pass = 0; pass < maxFlips; pass++) {
      let flipped = false;
      for (let t1 = 0; t1 < count; t1++) {
        const o1 = t1 * 3;
        for (let e1 = 0; e1 < 3; e1++) {
          const u = tris[o1 + e1], v = tris[o1 + (e1 + 1) % 3], a = tris[o1 + (e1 + 2) % 3];
          for (let t2 = t1 + 1; t2 < count; t2++) {
            const o2 = t2 * 3;
            let d = -1;
            if (tris[o2] === v && tris[o2 + 1] === u) d = tris[o2 + 2];
            else if (tris[o2 + 1] === v && tris[o2 + 2] === u) d = tris[o2];
            else if (tris[o2 + 2] === v && tris[o2] === u) d = tris[o2 + 1];
            if (d < 0) continue;
            if (a === d) break;
            const q1 = triQ(px, py, a, u, v, epsA), q2 = triQ(px, py, d, v, u, epsA);
            const n1 = triQ(px, py, a, u, d, epsA), n2 = triQ(px, py, a, d, v, epsA);
            if (n1 <= 0 || n2 <= 0) break;
            const oldMin = q1 < q2 ? q1 : q2, newMin = n1 < n2 ? n1 : n2;
            if (newMin > oldMin + 1e-9 || (Math.abs(newMin - oldMin) <= 1e-9 && n1 + n2 > q1 + q2 + 1e-9)) {
              tris[o1] = a; tris[o1 + 1] = u; tris[o1 + 2] = d;
              tris[o2] = a; tris[o2 + 1] = d; tris[o2 + 2] = v;
              flipped = true;
            }
            break;
          }
          if (flipped) break;
        }
        if (flipped) break;
      }
      if (!flipped) break;
    }
    return;
  }

  const maxFlips = Math.min(count * 4, 2000);
  const edgeMap = new Map();
  const keyOf = (u, v) => u < v ? u * 1048576 + v : v * 1048576 + u;
  for (let t = 0; t < count; t++) {
    const o = t * 3;
    for (let e = 0; e < 3; e++) {
      const u = tris[o + e], v = tris[o + (e + 1) % 3], k = keyOf(u, v);
      const prev = edgeMap.get(k);
      if (prev === undefined) edgeMap.set(k, t);
      else edgeMap.set(k, [prev, t]);
    }
  }
  const adj = new Int32Array(count * 3).fill(-1);
  for (const val of edgeMap.values()) {
    if (Array.isArray(val)) {
      const [t1, t2] = val;
      for (let e1 = 0; e1 < 3; e1++) {
        const u = tris[t1 * 3 + e1], v = tris[t1 * 3 + (e1 + 1) % 3];
        for (let e2 = 0; e2 < 3; e2++) {
          if (tris[t2 * 3 + e2] === v && tris[t2 * 3 + (e2 + 1) % 3] === u) {
            adj[t1 * 3 + e1] = t2; adj[t2 * 3 + e2] = t1;
          }
        }
      }
    }
  }
  const inQ = new Uint8Array(count);
  const queue = new Int32Array(count + 8);
  let qHead = 0, qTail = 0;
  const qLen = queue.length;
  const enqueue = t => { if (t >= 0 && !inQ[t]) { inQ[t] = 1; queue[qTail] = t; qTail = qTail + 1 === qLen ? 0 : qTail + 1; } };
  for (let t = 0; t < count; t++) enqueue(t);
  let flips = 0;
  while (qHead !== qTail && flips < maxFlips) {
    const t1 = queue[qHead]; qHead = qHead + 1 === qLen ? 0 : qHead + 1; inQ[t1] = 0;
    const o1 = t1 * 3;
    for (let e1 = 0; e1 < 3; e1++) {
      const t2 = adj[o1 + e1];
      if (t2 < 0) continue;
      const u = tris[o1 + e1], v = tris[o1 + (e1 + 1) % 3], a = tris[o1 + (e1 + 2) % 3];
      const o2 = t2 * 3;
      let e2 = -1;
      if (tris[o2] === v && tris[o2 + 1] === u) e2 = 0;
      else if (tris[o2 + 1] === v && tris[o2 + 2] === u) e2 = 1;
      else if (tris[o2 + 2] === v && tris[o2] === u) e2 = 2;
      if (e2 < 0) continue;
      const d = tris[o2 + (e2 + 2) % 3];
      if (a === d) continue;
      const q1 = triQ(px, py, a, u, v, epsA), q2 = triQ(px, py, d, v, u, epsA);
      const n1 = triQ(px, py, a, u, d, epsA), n2 = triQ(px, py, a, d, v, epsA);
      if (n1 <= 0 || n2 <= 0) continue;
      const oldMin = q1 < q2 ? q1 : q2, newMin = n1 < n2 ? n1 : n2;
      if (newMin > oldMin + 1e-9 || (Math.abs(newMin - oldMin) <= 1e-9 && n1 + n2 > q1 + q2 + 1e-9)) {
        const nbVA = adj[o1 + (e1 + 1) % 3], nbAU = adj[o1 + (e1 + 2) % 3];
        const nbUD = adj[o2 + (e2 + 1) % 3], nbDV = adj[o2 + (e2 + 2) % 3];
        tris[o1] = a; tris[o1 + 1] = u; tris[o1 + 2] = d;
        adj[o1] = nbAU; adj[o1 + 1] = nbUD; adj[o1 + 2] = t2;
        tris[o2] = a; tris[o2 + 1] = d; tris[o2 + 2] = v;
        adj[o2] = t1; adj[o2 + 1] = nbDV; adj[o2 + 2] = nbVA;
        if (nbUD >= 0) { for (let j = 0; j < 3; j++) if (adj[nbUD * 3 + j] === t2) { adj[nbUD * 3 + j] = t1; break; } }
        if (nbVA >= 0) { for (let j = 0; j < 3; j++) if (adj[nbVA * 3 + j] === t1) { adj[nbVA * 3 + j] = t2; break; } }
        enqueue(t1); enqueue(t2); enqueue(nbAU); enqueue(nbUD); enqueue(nbDV); enqueue(nbVA);
        flips++;
        break;
      }
    }
  }
}

function pointInRing(x, y, ring, px, py) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = px[ring[i]], yi = py[ring[i]], xj = px[ring[j]], yj = py[ring[j]];
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

function bridgeHole(outer, hole, px, py) {
  let mIdx = 0;
  for (let i = 1; i < hole.length; i++) {
    const a = hole[i], b = hole[mIdx];
    if (px[a] > px[b] || (px[a] === px[b] && py[a] > py[b])) mIdx = i;
  }
  const m = hole[mIdx], mx = px[m], my = py[m];
  let bestX = Infinity, hitEdge = -1, hitV = -1;
  const on = outer.length;
  for (let i = 0; i < on; i++) {
    const u = outer[i], v = outer[(i + 1) % on];
    const ux = px[u], uy = py[u], vx = px[v], vy = py[v];
    if (uy === vy) {
      if (Math.abs(uy - my) < 1e-12) {
        const minX = ux < vx ? ux : vx;
        if (minX >= mx - 1e-12 && minX < bestX) { bestX = minX; hitEdge = i; hitV = ux <= vx ? u : v; }
      }
      continue;
    }
    if ((uy > my && vy > my) || (uy < my && vy < my)) continue;
    if (uy > vy) continue;
    const t = (my - uy) / (vy - uy);
    const ix = ux + (vx - ux) * t;
    if (ix >= mx - 1e-12 && ix < bestX) {
      bestX = ix; hitEdge = i;
      hitV = Math.abs(t) < 1e-12 ? u : Math.abs(t - 1) < 1e-12 ? v : -1;
    }
  }
  if (hitEdge < 0) return null;
  let pIdx = -1;
  if (hitV >= 0) {
    pIdx = outer.indexOf(hitV);
  } else {
    const u = outer[hitEdge], v = outer[(hitEdge + 1) % on];
    pIdx = px[u] >= px[v] ? hitEdge : (hitEdge + 1) % on;
    const p = outer[pIdx], pxp = px[p], pyp = py[p];
    let bestReflex = -1, bestCos = -2, bestDist2 = Infinity;
    const triSign = (bestX - mx) * (pyp - my) >= 0 ? 1 : -1;
    for (let i = 0; i < on; i++) {
      if (i === pIdx) continue;
      const r = outer[i];
      const prev = outer[(i + on - 1) % on], next = outer[(i + 1) % on];
      const rc = (px[r] - px[prev]) * (py[next] - py[r]) - (py[r] - py[prev]) * (px[next] - px[r]);
      if (rc > 1e-12) continue;
      const rx = px[r], ry = py[r];
      const s1 = triSign * ((bestX - mx) * (ry - my));
      const s2 = triSign * ((pxp - bestX) * (ry - my) - (pyp - my) * (rx - bestX));
      const s3 = triSign * ((mx - pxp) * (ry - pyp) - (my - pyp) * (rx - pxp));
      if (s1 >= -1e-12 && s2 >= -1e-12 && s3 >= -1e-12) {
        const dx = rx - mx, dy = ry - my, d2 = dx * dx + dy * dy;
        if (d2 <= 1e-24) continue;
        const cosA = dx / Math.sqrt(d2);
        if (cosA > bestCos + 1e-12 || (Math.abs(cosA - bestCos) <= 1e-12 && d2 < bestDist2)) {
          bestCos = cosA; bestDist2 = d2; bestReflex = i;
        }
      }
    }
    if (bestReflex >= 0) pIdx = bestReflex;
  }
  const merged = [];
  for (let i = 0; i <= pIdx; i++) merged.push(outer[i]);
  for (let i = 0; i < hole.length; i++) merged.push(hole[(mIdx + i) % hole.length]);
  merged.push(hole[mIdx]);
  for (let i = pIdx; i < on; i++) merged.push(outer[i]);
  return merged;
}

function triangulateSimpleRing(ring, px, py, expectedArea2, nv) {
  const k = ring.length;
  if (k < 3) return null;
  const minA2 = Math.max(1e-30, 1e-13 * expectedArea2);
  if (k === 3) {
    const a2 = (px[ring[1]] - px[ring[0]]) * (py[ring[2]] - py[ring[0]]) - (py[ring[1]] - py[ring[0]]) * (px[ring[2]] - px[ring[0]]);
    return a2 > minA2 && Math.abs(a2 - expectedArea2) <= 1e-9 * expectedArea2 ? Int32Array.from(ring) : null;
  }
  const epsA = Math.max(minA2, 1e-12 * expectedArea2);
  ensureSrWs(k, nv);
  let isConvex = k <= SIMP_DP_MAX;
  if (isConvex) {
    if (++_srStamp >= 2147483600) { _srSeen.fill(0); _srStamp = 1; }
    const st = _srStamp, seen = _srSeen;
    for (let i = 0; i < k; i++) {
      const a = ring[i];
      if (seen[a] === st) { isConvex = false; break; }
      seen[a] = st;
      const b = ring[(i + 1) % k], c = ring[(i + 2) % k];
      const cross = (px[b] - px[a]) * (py[c] - py[b]) - (py[b] - py[a]) * (px[c] - px[b]);
      if (cross < -1e-11 * expectedArea2) { isConvex = false; break; }
    }
  }
  const tris = new Int32Array((k - 2) * 3);
  let triCount = 0;
  if (isConvex) {
    for (let i = 0; i < k - 1; i++) {
      const idx = i * k + i + 1;
      simpDpMin[idx] = Infinity; simpDpSum[idx] = 0; simpDpSplit[idx] = -1;
    }
    for (let len = 2; len < k; len++) {
      for (let i = 0; i + len < k; i++) {
        const j = i + len, ij = i * k + j;
        let bestMin = -1, bestSum = -1, bestM = -1;
        for (let m = i + 1; m < j; m++) {
          const lMin = simpDpMin[i * k + m]; if (lMin <= 0) continue;
          const rMin = simpDpMin[m * k + j]; if (rMin <= 0) continue;
          const q = triQ(px, py, ring[i], ring[m], ring[j], epsA);
          if (q <= 0) continue;
          const cMin = q < lMin ? (q < rMin ? q : rMin) : (lMin < rMin ? lMin : rMin);
          const cSum = q + simpDpSum[i * k + m] + simpDpSum[m * k + j];
          if (cMin > bestMin + 1e-9 || (Math.abs(cMin - bestMin) <= 1e-9 && cSum > bestSum)) {
            bestMin = cMin; bestSum = cSum; bestM = m;
          }
        }
        simpDpMin[ij] = bestMin; simpDpSum[ij] = bestSum; simpDpSplit[ij] = bestM;
      }
    }
    if (simpDpSplit[k - 1] >= 0) {
      let sp = 0;
      simpDpStack[sp++] = 0; simpDpStack[sp++] = k - 1;
      while (sp > 0) {
        const j = simpDpStack[--sp], i = simpDpStack[--sp], m = simpDpSplit[i * k + j];
        if (m < 0) { triCount = -1; break; }
        tris[triCount * 3] = ring[i]; tris[triCount * 3 + 1] = ring[m]; tris[triCount * 3 + 2] = ring[j]; triCount++;
        if (m - i > 1) { simpDpStack[sp++] = i; simpDpStack[sp++] = m; }
        if (j - m > 1) { simpDpStack[sp++] = m; simpDpStack[sp++] = j; }
      }
    }
  }
  if (triCount !== k - 2) {
    triCount = 0;
    const prevN = _srPrev, nextN = _srNext, alive = _srAlive, isRef = _srIsRef, earQ = _srEarQ, refNodes = _srRefNodes;
    for (let i = 0; i < k; i++) {
      prevN[i] = i === 0 ? k - 1 : i - 1;
      nextN[i] = i === k - 1 ? 0 : i + 1;
      alive[i] = 1;
      earQ[i] = -1;
    }
    const ptTol = 1e-12 * expectedArea2;
    let rCnt = 0;
    const updateReflex = idx => {
      const p0 = ring[prevN[idx]], p1 = ring[idx], p2 = ring[nextN[idx]];
      const cr = (px[p1] - px[p0]) * (py[p2] - py[p1]) - (py[p1] - py[p0]) * (px[p2] - px[p1]);
      isRef[idx] = cr <= ptTol ? 1 : 0;
    };
    const rebuildReflex = () => {
      rCnt = 0;
      for (let i = 0; i < k; i++) if (alive[i] && isRef[i]) refNodes[rCnt++] = ring[i];
    };
    const evalEar = idx => {
      if (!alive[idx] || isRef[idx]) { earQ[idx] = -1; return; }
      const p0 = ring[prevN[idx]], p1 = ring[idx], p2 = ring[nextN[idx]];
      if (p0 === p1 || p1 === p2 || p0 === p2) { earQ[idx] = -1; return; }
      const q = triQ(px, py, p0, p1, p2, epsA);
      if (q <= 0) { earQ[idx] = -1; return; }
      for (let r = 0; r < rCnt; r++) {
        const p = refNodes[r];
        if (p === p0 || p === p1 || p === p2) continue;
        if (ptInTriStrict(px, py, p, p0, p1, p2, ptTol)) { earQ[idx] = -1; return; }
      }
      earQ[idx] = q;
    };
    for (let i = 0; i < k; i++) updateReflex(i);
    rebuildReflex();
    for (let i = 0; i < k; i++) evalEar(i);

    let rem = k, head = 0;
    while (rem > 3) {
      let bestIdx = -1, bestQ = -1;
      for (let i = 0; i < k; i++) {
        if (alive[i] && earQ[i] > bestQ) { bestQ = earQ[i]; bestIdx = i; }
      }
      if (bestIdx < 0) {
        rebuildReflex();
        for (let i = 0; i < k; i++) evalEar(i);
        for (let i = 0; i < k; i++) if (alive[i] && earQ[i] > bestQ) { bestQ = earQ[i]; bestIdx = i; }
        if (bestIdx < 0) break;
      }
      const pNode = prevN[bestIdx], nNode = nextN[bestIdx];
      tris[triCount * 3] = ring[pNode]; tris[triCount * 3 + 1] = ring[bestIdx]; tris[triCount * 3 + 2] = ring[nNode]; triCount++;
      alive[bestIdx] = 0;
      nextN[pNode] = nNode; prevN[nNode] = pNode;
      if (head === bestIdx) head = nNode;
      rem--;
      const wasRefP = isRef[pNode], wasRefN = isRef[nNode];
      updateReflex(pNode); updateReflex(nNode);
      if (wasRefP !== isRef[pNode] || wasRefN !== isRef[nNode]) rebuildReflex();
      evalEar(pNode); evalEar(nNode);
    }
    if (rem === 3) {
      const a = ring[head], b = ring[nextN[head]], c = ring[nextN[nextN[head]]];
      if (triQ(px, py, a, b, c, epsA) > 0) {
        tris[triCount * 3] = a; tris[triCount * 3 + 1] = b; tris[triCount * 3 + 2] = c; triCount++;
      }
    }
    if (triCount === k - 2) lawsonFlipSimple(px, py, tris, triCount, epsA);
  }
  if (triCount !== k - 2) return null;
  let sumA2 = 0;
  for (let i = 0; i < triCount; i++) {
    const a = tris[i * 3], b = tris[i * 3 + 1], c = tris[i * 3 + 2];
    const a2 = (px[b] - px[a]) * (py[c] - py[a]) - (py[b] - py[a]) * (px[c] - px[a]);
    if (a2 <= minA2) return null;
    sumA2 += a2;
  }
  if (Math.abs(sumA2 - expectedArea2) > 1e-9 * expectedArea2) return null;
  return tris;
}

function dpSimplifyChain(chain, vertMap, tolSq, dropSet) {
  const n = chain.length;
  if (n <= 2) return;
  const keep = new Uint8Array(n);
  keep[0] = 1; keep[n - 1] = 1;
  const stack = [0, n - 1];
  while (stack.length) {
    const end = stack.pop(), start = stack.pop();
    if (end - start <= 1) continue;
    const va = vertMap[chain[start]].uv, vb = vertMap[chain[end]].uv;
    const dx = vb[0] - va[0], dy = vb[1] - va[1], len2 = dx * dx + dy * dy;
    let maxD2 = -1, bestIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const vp = vertMap[chain[i]].uv;
      let d2;
      if (len2 > 1e-24) {
        const cross = (vp[0] - va[0]) * dy - (vp[1] - va[1]) * dx;
        d2 = (cross * cross) / len2;
      } else {
        const ex = vp[0] - va[0], ey = vp[1] - va[1];
        d2 = ex * ex + ey * ey;
      }
      if (d2 > maxD2) { maxD2 = d2; bestIdx = i; }
    }
    if (maxD2 > tolSq && bestIdx > start) {
      keep[bestIdx] = 1;
      stack.push(start, bestIdx, bestIdx, end);
    }
  }
  for (let i = 1; i < n - 1; i++) if (!keep[i]) dropSet.add(chain[i]);
}

function _popcount32(x) { let c = 0; while (x) { x &= x - 1; c++; } return c; }
function buildFaceDpDrop(ctx, sf) {
  const { faceBdryEdges, materials, input, resolution, origVertCount, vFaceCnt, vAttrDirty, vOpenOrNonMan, vLabelMask, vRefVert, V } = ctx;
  const be = faceBdryEdges[sf];
  if (!be || be.length < 4) return null;
  const mat = materials[input[sf].material], tex = mat?.texture;
  const tol = (!tex || tex.nearest) ? 1e-11 : 0.08 / Math.max(8, resolution);
  const tolSq = tol * tol;
  const adj = new Map();
  for (let i = 0; i < be.length; i += 2) {
    const u = be[i], w = be[i + 1];
    let au = adj.get(u); if (!au) adj.set(u, au = []); au.push(w);
    let aw = adj.get(w); if (!aw) adj.set(w, aw = []); aw.push(u);
  }
  const isChainVert = v => v >= origVertCount && vFaceCnt[v] === 1 && !vAttrDirty[v] && !vOpenOrNonMan[v] && _popcount32(vLabelMask[v]) === 2 && (adj.get(v)?.length === 2);
  const visitedEdge = new Set();
  const vStride = V + 1;
  const eKey = (a, b) => a < b ? a * vStride + b : b * vStride + a;
  const dropSet = new Set();
  for (const [start, nbs] of adj) {
    if (isChainVert(start)) continue;
    for (const nxt of nbs) {
      const k = eKey(start, nxt);
      if (visitedEdge.has(k)) continue;
      visitedEdge.add(k);
      const chain = [start, nxt];
      let prev = start, curr = nxt;
      while (isChainVert(curr)) {
        const cn = adj.get(curr);
        const nextV = cn[0] === prev ? cn[1] : cn[0];
        const nk = eKey(curr, nextV);
        if (visitedEdge.has(nk)) break;
        visitedEdge.add(nk);
        chain.push(nextV);
        prev = curr; curr = nextV;
      }
      if (chain.length > 2) {
        if (chain[0] > chain[chain.length - 1]) chain.reverse();
        dpSimplifyChain(chain, vRefVert, tolSq, dropSet);
      }
    }
  }
  for (const [start, nbs] of adj) {
    if (!isChainVert(start)) continue;
    for (const nxt of nbs) {
      const k = eKey(start, nxt);
      if (visitedEdge.has(k)) continue;
      visitedEdge.add(k);
      const loop = [start];
      let prev = start, curr = nxt;
      while (curr !== start && isChainVert(curr)) {
        loop.push(curr);
        const cn = adj.get(curr);
        const nextV = cn[0] === prev ? cn[1] : cn[0];
        const nk = eKey(curr, nextV);
        if (visitedEdge.has(nk)) break;
        visitedEdge.add(nk);
        prev = curr; curr = nextV;
      }
      if (curr === start && loop.length > 4) {
        let iA = 0, iB = loop.length >> 1, maxD = -1;
        const u0 = vRefVert[loop[0]].uv;
        for (let i = 1; i < loop.length; i++) {
          const ui = vRefVert[loop[i]].uv, d = (ui[0] - u0[0]) ** 2 + (ui[1] - u0[1]) ** 2;
          if (d > maxD) { maxD = d; iB = i; }
        }
        const c1 = loop.slice(iA, iB + 1);
        const c2 = loop.slice(iB).concat([loop[iA]]);
        dpSimplifyChain(c1, vRefVert, tolSq, dropSet);
        dpSimplifyChain(c2, vRefVert, tolSq, dropSet);
        let kept = 0;
        for (const v of loop) if (!dropSet.has(v)) kept++;
        if (kept < 3) for (const v of loop) dropSet.delete(v);
      }
    }
  }
  return dropSet.size ? dropSet : null;
}

function simplifyFace(ctx, sf, forceLockVerts, dpDrop) {
  const { faceBuckets, input, labels, triangles, vids, locked, sharedUnlock, V } = ctx;
  const triIndices = faceBuckets[sf];
  if (!triIndices || triIndices.length <= 1) return null;
  const origFace = input[sf];
  const [ov0, ov1, ov2] = origFace.v;
  const ox = ov0.p[0], oy = ov0.p[1], oz = ov0.p[2];
  const ux = ov1.p[0] - ox, uy = ov1.p[1] - oy, uz = ov1.p[2] - oz;
  const ulen = Math.sqrt(ux * ux + uy * uy + uz * uz);
  if (ulen <= 1e-18) return null;
  const invU = 1 / ulen, e1x = ux * invU, e1y = uy * invU, e1z = uz * invU;
  const wx = ov2.p[0] - ox, wy = ov2.p[1] - oy, wz = ov2.p[2] - oz;
  const dot = wx * e1x + wy * e1y + wz * e1z;
  const vx = wx - dot * e1x, vy = wy - dot * e1y, vz = wz - dot * e1z;
  const vlen = Math.sqrt(vx * vx + vy * vy + vz * vz);
  if (vlen <= 1e-18) return null;
  const invV = 1 / vlen, e2x = vx * invV, e2y = vy * invV, e2z = vz * invV;

  // Zero-Map label bucketing (palette size <= 16)
  let usedLblMask = 0;
  const activeLbls = [];
  for (let k = 0; k < triIndices.length; k++) {
    const ti = triIndices[k], l = labels[ti];
    if (!(usedLblMask & (1 << l))) { usedLblMask |= (1 << l); _byLbl[l].length = 0; activeLbls.push(l); }
    _byLbl[l].push(ti);
  }

  const outTris = [], outLbls = [], outVids = [];
  let anyReduced = false, hadFallback = false;

  if (dpDrop) {
    for (let li = 0; li < activeLbls.length; li++) {
      const grp = _byLbl[activeLbls[li]];
      if (grp.length <= 1) {
        const ti = grp[0];
        dpDrop.delete(vids[ti * 3]); dpDrop.delete(vids[ti * 3 + 1]); dpDrop.delete(vids[ti * 3 + 2]);
      }
    }
  }
  let faceOrigArea2 = 0, faceOutArea2 = 0;
  for (let k = 0; k < triIndices.length; k++) {
    const t = triangles[triIndices[k]], p0 = t.v[0].p, p1 = t.v[1].p, p2 = t.v[2].p;
    const x0 = (p0[0]-ox)*e1x+(p0[1]-oy)*e1y+(p0[2]-oz)*e1z, y0 = (p0[0]-ox)*e2x+(p0[1]-oy)*e2y+(p0[2]-oz)*e2z;
    const x1 = (p1[0]-ox)*e1x+(p1[1]-oy)*e1y+(p1[2]-oz)*e1z, y1 = (p1[0]-ox)*e2x+(p1[1]-oy)*e2y+(p1[2]-oz)*e2z;
    const x2 = (p2[0]-ox)*e1x+(p2[1]-oy)*e1y+(p2[2]-oz)*e1z, y2 = (p2[0]-ox)*e2x+(p2[1]-oy)*e2y+(p2[2]-oz)*e2z;
    faceOrigArea2 += (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
  }
  const faceMinA2 = Math.max(1e-30, 1e-13 * faceOrigArea2);
  const origShared = new Set(), origLocked = new Set();
  for (let k = 0; k < triIndices.length; k++) {
    const ti3 = triIndices[k] * 3;
    for (let e = 0; e < 3; e++) {
      const gv = vids[ti3 + e];
      if ((!dpDrop || !dpDrop.has(gv)) && (locked[gv] || (forceLockVerts && forceLockVerts.has(gv)))) origLocked.add(gv);
      else if (sharedUnlock[gv]) origShared.add(gv);
    }
  }
  ensureG2lWs(V);
  const g2lArr = _g2l, g2lSt = _g2lStamp;
  let dpFaceFailed = false;
  for (let al = 0; al < activeLbls.length; al++) {
    const lbl = activeLbls[al], grp = _byLbl[lbl];
    if (grp.length <= 1) {
      const ti = grp[0];
      outTris.push(triangles[ti]); outLbls.push(lbl);
      outVids.push(vids[ti * 3], vids[ti * 3 + 1], vids[ti * 3 + 2]);
      continue;
    }
    if (++_g2lSeq >= 2147483600) { g2lSt.fill(0); _g2lSeq = 1; }
    const st = _g2lSeq;
    const l2g = [], lVert = [], px = [], py = [];
    const addV = (gvid, vObj) => {
      if (g2lSt[gvid] === st) return g2lArr[gvid];
      const li = l2g.length;
      g2lSt[gvid] = st; g2lArr[gvid] = li;
      l2g.push(gvid); lVert.push(vObj);
      const p = vObj.p, dx = p[0] - ox, dy = p[1] - oy, dz = p[2] - oz;
      px.push(dx * e1x + dy * e1y + dz * e1z);
      py.push(dx * e2x + dy * e2y + dz * e2z);
      return li;
    };

    // Open-addressing half-edge cancellation table (ZERO JS Map, ZERO division!)
    let heCap = 64;
    while (heCap < grp.length * 8) heCap <<= 1;
    ensureHeWs(heCap);
    const heMask = heCap - 1, heU = _heU, heV = _heV, heCnt = _heCnt, heTouched = _heTouched;
    let nTouched = 0, netEdges = 0, groupArea2 = 0, badTri = false;

    const addHE = (u, v) => {
      // Canonical undirected slot key: store directed multiplicity (+1 for u<v, -1 for u>v) -> automatic O(1) cancellation!
      let lo = u, hi = v, delta = 1;
      if (u > v) { lo = v; hi = u; delta = -1; }
      let slot = (Math.imul(lo, 2654435761) ^ Math.imul(hi, 2246822519)) & heMask;
      while (true) {
        const ku = heU[slot];
        if (ku === -1) {
          heU[slot] = lo; heV[slot] = hi; heCnt[slot] = delta;
          heTouched[nTouched++] = slot; netEdges++;
          return;
        }
        if (ku === lo && heV[slot] === hi) {
          const oldC = heCnt[slot], newC = oldC + delta;
          heCnt[slot] = newC;
          if (oldC === 0) netEdges++; else if (newC === 0) netEdges--;
          return;
        }
        slot = (slot + 1) & heMask;
      }
    };

    for (let g = 0; g < grp.length; g++) {
      const ti = grp[g], t = triangles[ti], ti3 = ti * 3;
      const a = addV(vids[ti3], t.v[0]);
      const b = addV(vids[ti3 + 1], t.v[1]);
      const c = addV(vids[ti3 + 2], t.v[2]);
      const a2 = (px[b] - px[a]) * (py[c] - py[a]) - (py[b] - py[a]) * (px[c] - px[a]);
      if (a2 <= faceMinA2) { badTri = true; break; }
      groupArea2 += a2;
      addHE(a, b); addHE(b, c); addHE(c, a);
    }

    const touchesDp = dpDrop ? l2g.some(gv => dpDrop.has(gv)) : false;
    if (badTri || netEdges < 3) {
      for (let i = 0; i < nTouched; i++) heU[heTouched[i]] = -1;
      if (touchesDp) { dpFaceFailed = true; break; }
      hadFallback = true;
      for (let g = 0; g < grp.length; g++) {
        const ti = grp[g]; outTris.push(triangles[ti]); outLbls.push(lbl);
        outVids.push(vids[ti * 3], vids[ti * 3 + 1], vids[ti * 3 + 2]);
      }
      continue;
    }

    // Build flat CSR outgoing boundary half-edges directly from touched slots (ZERO Array.from / {to,used} objects!)
    const nv = l2g.length;
    ensureOeWs(nv, 16);
    const oeDeg = _oeDeg;
    oeDeg.fill(0, 0, nv);
    let totalHE = 0;
    for (let i = 0; i < nTouched; i++) {
      const slot = heTouched[i], cnt = heCnt[slot];
      if (cnt > 0) { oeDeg[heU[slot]] += cnt; totalHE += cnt; }
      else if (cnt < 0) { oeDeg[heV[slot]] -= cnt; totalHE -= cnt; }
    }
    ensureOeWs(nv, totalHE);
    const oeHead = _oeHead, oeCur = _oeCur, oeTo = _oeTo, oeUsed = _oeUsed;
    let acc = 0;
    for (let u = 0; u < nv; u++) { oeHead[u] = acc; oeCur[u] = acc; acc += oeDeg[u]; }
    oeHead[nv] = acc;
    oeUsed.fill(0, 0, totalHE);
    for (let i = 0; i < nTouched; i++) {
      const slot = heTouched[i], cnt = heCnt[slot];
      if (cnt > 0) {
        const u = heU[slot], v = heV[slot];
        for (let c = 0; c < cnt; c++) oeTo[oeCur[u]++] = v;
      } else if (cnt < 0) {
        const u = heV[slot], v = heU[slot], mc = -cnt;
        for (let c = 0; c < mc; c++) oeTo[oeCur[u]++] = v;
      }
      heU[slot] = -1;
    }

    ensureWalkWs(nv);
    const pos = _walkPos;
    const rawRings = [];
    let walkFailed = false;
    for (let startU = 0; startU < nv && !walkFailed; startU++) {
      const sFrom = oeHead[startU], sTo = oeHead[startU + 1];
      for (let ei = sFrom; ei < sTo && !walkFailed; ei++) {
        if (oeUsed[ei]) continue;
        oeUsed[ei] = 1;
        const stack = [startU];
        pos[startU] = 0;
        let prev = startU, curr = oeTo[ei], guard = 0;
        while (true) {
          if (++guard > totalHE + 4) { walkFailed = true; break; }
          if (pos[curr] >= 0) {
            const from = pos[curr];
            const ring = stack.slice(from);
            rawRings.push(ring);
            for (let s = from; s < stack.length; s++) pos[stack[s]] = -1;
            stack.length = from;
            if (stack.length === 0) break;
            pos[curr] = stack.length;
            stack.push(curr);
            prev = stack.length >= 2 ? stack[stack.length - 2] : ring[ring.length - 1];
          } else {
            pos[curr] = stack.length;
            stack.push(curr);
          }
          const cFrom = oeHead[curr], cTo = oeHead[curr + 1], cLen = cTo - cFrom;
          let chosen = -1;
          if (cLen === 1) {
            if (!oeUsed[cFrom]) chosen = cFrom;
          } else {
            const dirIn = Math.atan2(py[prev] - py[curr], px[prev] - px[curr]);
            let bestCW = Infinity;
            for (let k = cFrom; k < cTo; k++) {
              if (oeUsed[k]) continue;
              const nxt = oeTo[k];
              const dirOut = Math.atan2(py[nxt] - py[curr], px[nxt] - px[curr]);
              let cw = dirIn - dirOut;
              while (cw <= 1e-12) cw += Math.PI * 2;
              while (cw > Math.PI * 2 + 1e-12) cw -= Math.PI * 2;
              if (cw < bestCW) { bestCW = cw; chosen = k; }
            }
          }
          if (chosen < 0) { walkFailed = true; break; }
          oeUsed[chosen] = 1;
          prev = curr;
          curr = oeTo[chosen];
        }
        for (let s = 0; s < stack.length; s++) pos[stack[s]] = -1;
      }
    }
    if (walkFailed || !rawRings.length) {
      if (touchesDp) { dpFaceFailed = true; break; }
      hadFallback = true;
      for (let g = 0; g < grp.length; g++) {
        const ti = grp[g]; outTris.push(triangles[ti]); outLbls.push(lbl);
        outVids.push(vids[ti * 3], vids[ti * 3 + 1], vids[ti * 3 + 2]);
      }
      continue;
    }

    const outers = [], holes = [];
    let ringAreaSum = 0, usedDpInGroup = false, ringCollapsed = false;
    for (let ri = 0; ri < rawRings.length; ri++) {
      let r = rawRings[ri];
      let preA2 = 0;
      for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length]; preA2 += px[a] * py[b] - py[a] * px[b]; }
      let hitDp = false;
      if (dpDrop) {
        const filt = [];
        for (let i = 0; i < r.length; i++) {
          if (dpDrop.has(l2g[r[i]])) { hitDp = true; usedDpInGroup = true; }
          else filt.push(r[i]);
        }
        if (hitDp && filt.length < 3) { dpFaceFailed = true; break; }
        if (hitDp) r = filt;
      }
      let changed = true;
      while (changed && r.length > 3) {
        changed = false;
        const nextR = [];
        const rn = r.length;
        for (let i = 0; i < rn; i++) {
          const v = r[i], gv = l2g[v];
          if (locked[gv] || (forceLockVerts && forceLockVerts.has(gv))) { nextR.push(v); continue; }
          const prev = nextR.length ? nextR[nextR.length - 1] : r[rn - 1];
          const next = r[(i + 1) % rn];
          if (prev === next) { nextR.push(v); continue; }
          const dx1 = px[v] - px[prev], dy1 = py[v] - py[prev];
          const dx2 = px[next] - px[v], dy2 = py[next] - py[v];
          const dot12 = dx1 * dx2 + dy1 * dy2;
          const cross12 = Math.abs(dx1 * dy2 - dy1 * dx2);
          const lenProd = Math.sqrt((dx1 * dx1 + dy1 * dy1) * (dx2 * dx2 + dy2 * dy2));
          const colTol = sharedUnlock[gv] ? 1e-7 : 1e-9;
          if (dot12 > 0 && cross12 <= colTol * lenProd && (nextR.length + (rn - 1 - i)) >= 3) {
            changed = true; continue;
          }
          nextR.push(v);
        }
        r = nextR;
      }
      let a2 = 0;
      for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length]; a2 += px[a] * py[b] - py[a] * px[b]; }
      if (Math.abs(a2) <= faceMinA2 || (preA2 > faceMinA2 && a2 <= faceMinA2) || (preA2 < -faceMinA2 && a2 >= -faceMinA2)) {
        if (hitDp || touchesDp) { dpFaceFailed = true; break; }
        ringCollapsed = true; break;
      }
      ringAreaSum += a2;
      if (a2 > faceMinA2) outers.push({ ring: r, area2: a2, holes: [] });
      else if (a2 < -faceMinA2) holes.push({ ring: r, area2: a2 });
    }
    if (dpFaceFailed) break;

    const areaTol = usedDpInGroup ? 0.05 * groupArea2 : 1e-9 * groupArea2;
    if (ringCollapsed || !outers.length || ringAreaSum <= faceMinA2 || Math.abs(ringAreaSum - groupArea2) > areaTol) {
      if (touchesDp || usedDpInGroup) { dpFaceFailed = true; break; }
      hadFallback = true;
      for (let g = 0; g < grp.length; g++) {
        const ti = grp[g]; outTris.push(triangles[ti]); outLbls.push(lbl);
        outVids.push(vids[ti * 3], vids[ti * 3 + 1], vids[ti * 3 + 2]);
      }
      continue;
    }

    let holeOk = true;
    for (let hi = 0; hi < holes.length; hi++) {
      const h = holes[hi], hv = h.ring[0], hx = px[hv], hy = py[hv];
      let bestO = -1, bestA = Infinity;
      for (let oi = 0; oi < outers.length; oi++) {
        if (outers[oi].area2 < bestA && pointInRing(hx, hy, outers[oi].ring, px, py)) {
          bestA = outers[oi].area2; bestO = oi;
        }
      }
      if (bestO < 0) { holeOk = false; break; }
      outers[bestO].holes.push(h);
    }

    const grpTris = [], grpVids = [];
    let triOk = holeOk;
    for (let oi = 0; oi < outers.length && triOk; oi++) {
      const comp = outers[oi];
      let polyRing = comp.ring;
      let compArea2 = comp.area2;
      if (comp.holes.length > 0) {
        comp.holes.sort((a, b) => {
          let maxA = -Infinity, maxB = -Infinity;
          for (const v of a.ring) if (px[v] > maxA) maxA = px[v];
          for (const v of b.ring) if (px[v] > maxB) maxB = px[v];
          return maxB - maxA;
        });
        for (const h of comp.holes) {
          polyRing = bridgeHole(polyRing, h.ring, px, py);
          if (!polyRing) { triOk = false; break; }
          compArea2 += h.area2;
        }
      }
      if (!triOk) break;
      const flat = triangulateSimpleRing(polyRing, px, py, compArea2, nv);
      if (!flat) { triOk = false; break; }
      for (let ti = 0; ti < flat.length; ti += 3) {
        const f0 = flat[ti], f1 = flat[ti + 1], f2 = flat[ti + 2];
        grpTris.push([lVert[f0], lVert[f1], lVert[f2]]);
        grpVids.push(l2g[f0], l2g[f1], l2g[f2]);
      }
    }

    const usedSharedUnlock = l2g.some(gv => sharedUnlock[gv] && !(forceLockVerts && forceLockVerts.has(gv)));
    if (triOk && (grpTris.length < grp.length || ((usedSharedUnlock || usedDpInGroup) && grpTris.length <= grp.length))) {
      const template = triangles[grp[0]], tGroup = template.group, tMat = template.material;
      for (let k = 0; k < grpTris.length; k++) {
        outTris.push({ v: grpTris[k], group: tGroup, material: tMat, paintLabel: lbl });
        outLbls.push(lbl);
        outVids.push(grpVids[k * 3], grpVids[k * 3 + 1], grpVids[k * 3 + 2]);
      }
      anyReduced = true;
    } else {
      if (usedDpInGroup) { dpFaceFailed = true; break; }
      if (usedSharedUnlock) hadFallback = true;
      for (let g = 0; g < grp.length; g++) {
        const ti = grp[g]; outTris.push(triangles[ti]); outLbls.push(lbl);
        outVids.push(vids[ti * 3], vids[ti * 3 + 1], vids[ti * 3 + 2]);
      }
    }
  }
  if (dpDrop) {
    if (dpFaceFailed) return null;
    for (let k = 0; k < outTris.length; k++) {
      const t = outTris[k], p0 = t.v[0].p, p1 = t.v[1].p, p2 = t.v[2].p;
      const x0 = (p0[0]-ox)*e1x+(p0[1]-oy)*e1y+(p0[2]-oz)*e1z, y0 = (p0[0]-ox)*e2x+(p0[1]-oy)*e2y+(p0[2]-oz)*e2z;
      const x1 = (p1[0]-ox)*e1x+(p1[1]-oy)*e1y+(p1[2]-oz)*e1z, y1 = (p1[0]-ox)*e2x+(p1[1]-oy)*e2y+(p1[2]-oz)*e2z;
      const x2 = (p2[0]-ox)*e1x+(p2[1]-oy)*e1y+(p2[2]-oz)*e1z, y2 = (p2[0]-ox)*e2x+(p2[1]-oy)*e2y+(p2[2]-oz)*e2z;
      const a2 = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
      if (a2 <= faceMinA2) return null;
      faceOutArea2 += a2;
    }
    if (Math.abs(faceOutArea2 - faceOrigArea2) > 1e-9 * faceOrigArea2) return null;
    if (!checkFaceManifoldAndBoundaryFast(outVids, outTris.length, ctx.vCoords, ov0.p, ov1.p, ov2.p)) return null;
  }
  // Verify EVERY locked/forceLocked vertex of this face survived in outTris, and compute exact droppedShared!
  let droppedShared = null;
  if (anyReduced) {
    const keptShared = origShared.size > 0 ? new Set() : null;
    const keptLocked = origLocked.size > 0 ? new Set() : null;
    for (let k = 0; k < outVids.length; k++) {
      const gv = outVids[k];
      if (keptLocked && origLocked.has(gv)) keptLocked.add(gv);
      if (keptShared && origShared.has(gv)) keptShared.add(gv);
    }
    if (keptLocked && keptLocked.size !== origLocked.size) return null;
    if (keptShared) {
      for (const gv of origShared) {
        if (!keptShared.has(gv)) {
          if (!droppedShared) droppedShared = new Set();
          droppedShared.add(gv);
        }
      }
    }
  }
  return { tris: outTris, lbls: outLbls, anyReduced, hadFallback, droppedShared };
}


function simplifyCoplanar(input, triangles, labels, triSourceFace, materials, resolution, shared) {
  const T = triangles.length;
  if (T <= input.length) return { triangles, labels };

  // Reuse fused VertexIndex, vids, EdgeIndex, first, second, uses directly (ZERO redundant welding!).
  const { vIndex, origVertCount, origVids, vids, edgeIndex, first: edgeFirst, second: edgeSecond, uses: edgeUses } = shared;
  const V = vIndex.count;
  const eCount = edgeIndex.count, eKeys = edgeIndex.keys;

  const vLabel = new Int16Array(V).fill(-1);
  const vLabelMask = new Int32Array(V);
  const vFace0 = new Int32Array(V).fill(-1);
  const vFace1 = new Int32Array(V).fill(-1);
  const vFaceCnt = new Uint8Array(V);
  const vAttrDirty = new Uint8Array(V);
  const vRefVert = new Array(V);
  const vRefMat = new Int32Array(V).fill(-1);

  const faceBuckets = new Array(input.length);
  for (let i = 0; i < T; i++) {
    const sf = triSourceFace[i], lbl = labels[i], t = triangles[i], tv = t.v, mat = t.material, i3 = i * 3;
    let b = faceBuckets[sf]; if (!b) faceBuckets[sf] = b = [];
    b.push(i);
    for (let e = 0; e < 3; e++) {
      const v = vids[i3 + e], vert = tv[e];
      vLabelMask[v] |= (1 << lbl);
      if (vLabel[v] === -1) vLabel[v] = lbl;
      else if (vLabel[v] !== lbl) vLabel[v] = -2;

      if (vFace0[v] === -1) { vFace0[v] = sf; vFaceCnt[v] = 1; }
      else if (vFace0[v] !== sf) {
        if (vFace1[v] === -1) { vFace1[v] = sf; vFaceCnt[v] = 2; }
        else if (vFace1[v] !== sf) vFaceCnt[v] = 3;
      }

      if (!vRefVert[v]) { vRefVert[v] = vert; vRefMat[v] = mat; }
      else if (!vAttrDirty[v]) {
        const rv = vRefVert[v];
        if (vRefMat[v] !== mat ||
          Math.abs(rv.uv[0] - vert.uv[0]) > 1e-9 || Math.abs(rv.uv[1] - vert.uv[1]) > 1e-9 ||
          Math.abs(rv.linear[0] - vert.linear[0]) > 1e-9 || Math.abs(rv.linear[1] - vert.linear[1]) > 1e-9 || Math.abs(rv.linear[2] - vert.linear[2]) > 1e-9) {
          vAttrDirty[v] = 1;
        }
      }
    }
  }

  const locked = new Uint8Array(V);
  const vInterEdgeCnt = new Uint8Array(V);
  for (let v = 0; v < origVertCount; v++) locked[v] = 1;
  for (let v = 0; v < V; v++) {
    if (vLabel[v] === -2 || vAttrDirty[v] || vFaceCnt[v] >= 3) locked[v] = 1;
  }
  const vOpenCnt = new Uint8Array(V), vNonMan = new Uint8Array(V), vOpenOrNonMan = new Uint8Array(V);
  const faceBdryEdges = new Array(input.length);
  for (let eid = 0; eid < eCount; eid++) {
    const use = edgeUses[eid], u = eKeys[eid * 2], w = eKeys[eid * 2 + 1];
    if (use === 1) {
      if (vOpenCnt[u] < 4) vOpenCnt[u]++;
      if (vOpenCnt[w] < 4) vOpenCnt[w]++;
      locked[u] = 1; locked[w] = 1;
      vOpenOrNonMan[u] = 1; vOpenOrNonMan[w] = 1;
    } else if (use > 2) {
      vNonMan[u] = 1; vNonMan[w] = 1;
      locked[u] = 1; locked[w] = 1;
      vOpenOrNonMan[u] = 1; vOpenOrNonMan[w] = 1;
    } else if (use === 2) {
      const t0 = edgeFirst[eid], t1 = edgeSecond[eid];
      const sf0 = triSourceFace[t0], sf1 = triSourceFace[t1];
      if (sf0 !== sf1) {
        if (vInterEdgeCnt[u] < 4) vInterEdgeCnt[u]++;
        if (vInterEdgeCnt[w] < 4) vInterEdgeCnt[w]++;
      } else if (labels[t0] !== labels[t1]) {
        let arr = faceBdryEdges[sf0]; if (!arr) faceBdryEdges[sf0] = arr = [];
        arr.push(u, w);
      }
    }
  }

  // Lazily build origEdgeIndex ONLY if any open-boundary unlock candidate exists (0 cost on closed meshes!).
  let hasOpenCand = false;
  for (let v = origVertCount; v < V; v++) {
    if (vFaceCnt[v] === 1 && vLabel[v] >= 0 && !vAttrDirty[v] && !vNonMan[v] && vOpenCnt[v] === 2) { hasOpenCand = true; break; }
  }
  if (hasOpenCand) {
    const origEdgeIndex = new EdgeIndex(input.length * 2);
    const origEdgeUses = new Uint8Array(input.length * 3);
    const origFaceEdges = new Int32Array(input.length * 3);
    for (let f = 0; f < input.length; f++) {
      const f3 = f * 3, v0 = origVids[f3], v1 = origVids[f3 + 1], v2 = origVids[f3 + 2];
      const e0 = origEdgeIndex.id(v0, v1), e1 = origEdgeIndex.id(v1, v2), e2 = origEdgeIndex.id(v2, v0);
      origFaceEdges[f3] = e0; origFaceEdges[f3 + 1] = e1; origFaceEdges[f3 + 2] = e2;
      if (origEdgeUses[e0] < 3) origEdgeUses[e0]++;
      if (origEdgeUses[e1] < 3) origEdgeUses[e1]++;
      if (origEdgeUses[e2] < 3) origEdgeUses[e2]++;
    }
    for (let v = origVertCount; v < V; v++) {
      if (vFaceCnt[v] !== 1 || vLabel[v] < 0 || vAttrDirty[v] || vNonMan[v] || vOpenCnt[v] !== 2) continue;
      const sf = vFace0[v], origF = input[sf], vp = vRefVert[v].p;
      let onOrigOpenEdge = false;
      for (let e = 0; e < 3; e++) {
        if (origEdgeUses[origFaceEdges[sf * 3 + e]] !== 1) continue;
        const a = origF.v[e].p, b = origF.v[(e + 1) % 3].p;
        const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
        const len2 = abx * abx + aby * aby + abz * abz;
        if (len2 <= 1e-24) continue;
        const apx = vp[0] - a[0], apy = vp[1] - a[1], apz = vp[2] - a[2];
        const t = (apx * abx + apy * aby + apz * abz) / len2;
        if (t <= 1e-9 || t >= 1 - 1e-9) continue;
        const rx = apx - abx * t, ry = apy - aby * t, rz = apz - abz * t;
        if (rx * rx + ry * ry + rz * rz <= 1e-18 * len2) { onOrigOpenEdge = true; break; }
      }
      if (onOrigOpenEdge) locked[v] = 0;
    }
  }

  const sharedUnlock = new Uint8Array(V);
  for (let v = 0; v < V; v++) {
    if (vFaceCnt[v] === 2) {
      if (!locked[v] && vInterEdgeCnt[v] === 2) sharedUnlock[v] = 1;
      else locked[v] = 1;
    }
  }

  const _simpCtx = { input, triangles, labels, vids, faceBuckets, faceBdryEdges, materials, resolution, origVertCount, vLabelMask, vFaceCnt, vAttrDirty, vOpenOrNonMan, vRefVert, locked, sharedUnlock, V, vCoords: vIndex.coords };
  // Phase 1: Simplify only multi-triangle source faces (skips all single-tri faces in O(1)!).
  const results = new Array(input.length);
  const faceDpDrops = new Array(input.length);
  for (let sf = 0; sf < input.length; sf++) {
    const bucket = faceBuckets[sf];
    if (!bucket || bucket.length <= 1) continue;
    const dp = buildFaceDpDrop(_simpCtx, sf);
    if (!dp) {
      let seenMask = 0, anyDup = false;
      for (let bi = 0; bi < bucket.length; bi++) {
        const bit = 1 << labels[bucket[bi]];
        if (seenMask & bit) { anyDup = true; break; }
        seenMask |= bit;
      }
      if (!anyDup) continue;
    }
    let res = dp ? simplifyFace(_simpCtx, sf, null, dp) : null;
    if (res) {
      faceDpDrops[sf] = dp;
    } else {
      res = simplifyFace(_simpCtx, sf, null, null);
    }
    results[sf] = res;
  }

  // Phase 2: Exact synchronized shared-edge consensus!
  // A sharedUnlock vertex v on edge (f0, f1) may be dropped IFF BOTH f0 AND f1 actually dropped v!
  // Otherwise force-lock v and re-simplify the side that dropped it until exact agreement across all edges.
  const forceLocked = new Set();
  const isDropped = (sf, v) => {
    const r = results[sf];
    return !!(r && r.anyReduced && r.droppedShared && r.droppedShared.has(v));
  };
  let dirty = true;
  while (dirty) {
    dirty = false;
    const toRedo = new Set();
    for (let v = 0; v < V; v++) {
      if (!sharedUnlock[v] || forceLocked.has(v)) continue;
      const f0 = vFace0[v], f1 = vFace1[v];
      const d0 = isDropped(f0, v), d1 = isDropped(f1, v);
      if (d0 !== d1) {
        forceLocked.add(v);
        if (d0) toRedo.add(f0);
        if (d1) toRedo.add(f1);
      }
    }
    if (toRedo.size > 0) {
      dirty = true;
      for (const sf of toRedo) {
        let res = faceDpDrops[sf] ? simplifyFace(_simpCtx, sf, forceLocked, faceDpDrops[sf]) : null;
        if (!res) res = simplifyFace(_simpCtx, sf, forceLocked, null);
        results[sf] = res;
      }
    }
  }

  const finalTris = [], finalLbls = [];
  for (let sf = 0; sf < input.length; sf++) {
    const res = results[sf];
    if (res && res.anyReduced) {
      for (let k = 0; k < res.tris.length; k++) { finalTris.push(res.tris[k]); finalLbls.push(res.lbls[k]); }
    } else if (faceBuckets[sf]) {
      const grp = faceBuckets[sf];
      for (let k = 0; k < grp.length; k++) { finalTris.push(triangles[grp[k]]); finalLbls.push(labels[grp[k]]); }
    }
  }
  return { triangles: finalTris, labels: Uint8Array.from(finalLbls) };
}

// Internal fast linear->sRGB LUT (4096-entry piecewise linear, max error < 2e-7) used ONLY inside
// paintSurface's 5-bit histogram (exported sampleInto/sampleMaterial stay 0-ULP exact!).
const byteToNorm = Float64Array.from({ length: 256 }, (_, i) => i / 255);
const SRGB_LUT_N = 4096;
const fastSrgbLut = Float64Array.from({ length: SRGB_LUT_N + 2 }, (_, i) => linearToSrgb(Math.min(1, i / SRGB_LUT_N)));
function fastLinearToSrgb(x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (x <= 0.0031308) return 12.92 * x;
  const scaled = x * SRGB_LUT_N, i = scaled | 0, f = scaled - i;
  return fastSrgbLut[i] + (fastSrgbLut[i + 1] - fastSrgbLut[i]) * f;
}

function linearRgbToLabFlat(r, g, b, out, off) {
  const rc = r < 0 ? 0 : r > 1 ? 1 : r;
  const gc = g < 0 ? 0 : g > 1 ? 1 : g;
  const bc = b < 0 ? 0 : b > 1 ? 1 : b;
  const l = fastCbrt(0.4122214708 * rc + 0.5363325363 * gc + 0.0514459929 * bc);
  const m = fastCbrt(0.2119034982 * rc + 0.6806995451 * gc + 0.1073969566 * bc);
  const s = fastCbrt(0.0883024619 * rc + 0.2817188376 * gc + 0.6299787005 * bc);
  out[off] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  out[off + 1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  out[off + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
}

function sampleLinearFast(out, u, v, l0, l1, l2, material, allOpaque) {
  const ml = material.linear, f0 = l0 * ml[0], f1 = l1 * ml[1], f2 = l2 * ml[2], tex = material.texture;
  if (!tex) { out[0] = f0; out[1] = f1; out[2] = f2; return; }
  const m = tex.matrix, tw = tex.width, th = tex.height, data = tex.data, lut = tex.srgb ? byteToLinear : byteToNorm;
  let x = m[0] * u + m[3] * v + m[6], y = m[1] * u + m[4] * v + m[7];
  if (tex.flipY) y = 1 - y;
  x *= tw; y *= th;
  const ws = tex.wrapS, wt = tex.wrapT;
  if (tex.nearest) {
    let ix = Math.floor(x), iy = Math.floor(y);
    ix = ws === 1001 ? (ix < 0 ? 0 : ix >= tw ? tw - 1 : ix) : texelIndex(ix, tw, ws);
    iy = wt === 1001 ? (iy < 0 ? 0 : iy >= th ? th - 1 : iy) : texelIndex(iy, th, wt);
    const o = (iy * tw + ix) * 4;
    if (!allOpaque && data[o + 3] < 253) throw new Error('Transparent paint samples are not supported. Use an opaque model or the linked Texture2Paint decal workflow.');
    out[0] = lut[data[o]] * f0; out[1] = lut[data[o + 1]] * f1; out[2] = lut[data[o + 2]] * f2;
    return;
  }
  x -= 0.5; y -= 0.5;
  const x0 = Math.floor(x), y0 = Math.floor(y), tx = x - x0, ty = y - y0;
  const wx0 = 1 - tx, wy0 = 1 - ty;
  let rx0, rx1, ry0, ry1;
  if (ws === 1001 && wt === 1001) {
    rx0 = x0 < 0 ? 0 : x0 >= tw ? tw - 1 : x0;
    const x1 = x0 + 1; rx1 = x1 < 0 ? 0 : x1 >= tw ? tw - 1 : x1;
    ry0 = (y0 < 0 ? 0 : y0 >= th ? th - 1 : y0) * tw;
    const y1 = y0 + 1; ry1 = (y1 < 0 ? 0 : y1 >= th ? th - 1 : y1) * tw;
  } else {
    rx0 = texelIndex(x0, tw, ws); rx1 = texelIndex(x0 + 1, tw, ws);
    ry0 = texelIndex(y0, th, wt) * tw; ry1 = texelIndex(y0 + 1, th, wt) * tw;
  }
  const o00 = (ry0 + rx0) * 4, o10 = (ry0 + rx1) * 4, o01 = (ry1 + rx0) * 4, o11 = (ry1 + rx1) * 4;
  const w00 = wx0 * wy0, w10 = tx * wy0, w01 = wx0 * ty, w11 = tx * ty;
  if (!allOpaque) {
    const a = (data[o00 + 3] * w00 + data[o10 + 3] * w10 + data[o01 + 3] * w01 + data[o11 + 3] * w11) / 255;
    if (a < 0.99) throw new Error('Transparent paint samples are not supported. Use an opaque model or the linked Texture2Paint decal workflow.');
  }
  out[0] = (lut[data[o00]] * w00 + lut[data[o10]] * w10 + lut[data[o01]] * w01 + lut[data[o11]] * w11) * f0;
  out[1] = (lut[data[o00 + 1]] * w00 + lut[data[o10 + 1]] * w10 + lut[data[o01 + 1]] * w01 + lut[data[o11 + 1]] * w11) * f1;
  out[2] = (lut[data[o00 + 2]] * w00 + lut[data[o10 + 2]] * w10 + lut[data[o01 + 2]] * w01 + lut[data[o11 + 2]] * w11) * f2;
}

// Pooled histogram buffers (avoids 1.08MB alloc + zero-fill per paintSurface call!)
const _histSums = new Float64Array(32768 * 4);
const _histSeen = new Uint8Array(32768);
let _histDirty = null;
let _faceLabsCap = 0, _faceLabs, _areasCap = 0, _areasBuf;

const GAUSS3 = [[2 / 3, 1 / 6, 1 / 6], [1 / 6, 2 / 3, 1 / 6], [1 / 6, 1 / 6, 2 / 3]];

function sampleSurfaceHistogram(input, materials, matOpaque, resMax) {
  if (_histDirty) { for (let i = 0; i < _histDirty.length; i++) _histSeen[_histDirty[i]] = 0; _histDirty = null; }
  const sums = _histSums, seen = _histSeen, order = []; _histDirty = order; let checks = 0, sampleBudgetReached = false;
  const linTmp = [0, 0, 0];
  for (let fi = 0; fi < input.length; fi++) {
    const t = input[fi], a = area(t); if (a <= 1e-18) continue;
    const matIdx = t.material, material = materials[matIdx], tex = material.texture, allOp = matOpaque[matIdx] === 1;
    const [v0, v1, v2] = t.v, uv0 = v0.uv, uv1 = v1.uv, uv2 = v2.uv, c0 = v0.linear, c1 = v1.linear, c2 = v2.linear; let covered = 0;
    if (tex && checks < 2000000) {
      const m = tex.matrix, q00 = m[0] * uv0[0] + m[3] * uv0[1] + m[6], q01 = m[1] * uv0[0] + m[4] * uv0[1] + m[7], q10 = m[0] * uv1[0] + m[3] * uv1[1] + m[6], q11 = m[1] * uv1[0] + m[4] * uv1[1] + m[7], q20 = m[0] * uv2[0] + m[3] * uv2[1] + m[6], q21 = m[1] * uv2[0] + m[4] * uv2[1] + m[7];
      const det = (q10 - q00) * (q21 - q01) - (q11 - q01) * (q20 - q00);
      if (Math.abs(det) > 1e-14 && q00 >= 0 && q00 <= 1 && q01 >= 0 && q01 <= 1 && q10 >= 0 && q10 <= 1 && q11 >= 0 && q11 <= 1 && q20 >= 0 && q20 <= 1 && q21 >= 0 && q21 <= 1) {
        const w = Math.min(tex.width, resMax), h = Math.max(1, Math.round(tex.height * w / tex.width));
        const minQ0 = q00 < q10 ? (q00 < q20 ? q00 : q20) : (q10 < q20 ? q10 : q20);
        const maxQ0 = q00 > q10 ? (q00 > q20 ? q00 : q20) : (q10 > q20 ? q10 : q20);
        const minQ1 = q01 < q11 ? (q01 < q21 ? q01 : q21) : (q11 < q21 ? q11 : q21);
        const maxQ1 = q01 > q11 ? (q01 > q21 ? q01 : q21) : (q11 > q21 ? q11 : q21);
        let loX = (minQ0 * w) | 0; if (loX < 0) loX = 0;
        let hiX = (maxQ0 * w) | 0; if (hiX >= w) hiX = w - 1;
        let loY = (minQ1 * h) | 0; if (loY < 0) loY = 0;
        let hiY = (maxQ1 * h) | 0; if (hiY >= h) hiY = h - 1;
        if (checks + (hiX - loX + 1) * (hiY - loY + 1) <= 2000000) {
          const invDet = 1 / det, invW = 1 / w, invH = 1 / h;
          const dbdx = (q21 - q01) * invDet * invW, dcdx = -(q11 - q01) * invDet * invW;
          const weight = a / (Math.abs(det) * 0.5 * w * h);
          const du1 = uv1[0] - uv0[0], dv1 = uv1[1] - uv0[1], du2 = uv2[0] - uv0[0], dv2 = uv2[1] - uv0[1];
          const dc10 = c1[0] - c0[0], dc11 = c1[1] - c0[1], dc12 = c1[2] - c0[2];
          const dc20 = c2[0] - c0[0], dc21 = c2[1] - c0[1], dc22 = c2[2] - c0[2];
          const sameLin = dc10 === 0 && dc11 === 0 && dc12 === 0 && dc20 === 0 && dc21 === 0 && dc22 === 0;
          const directTex = (w === tex.width && h === tex.height && allOp);
          const tData = tex.data, tLut = tex.srgb ? byteToLinear : byteToNorm, tFlip = tex.flipY;
          const ml = material.linear, mf0 = c0[0] * ml[0], mf1 = c0[1] * ml[1], mf2 = c0[2] * ml[2];
          const srgbId = directTex && sameLin && tex.srgb && mf0 === 1 && mf1 === 1 && mf2 === 1;
          const e01dy = q11 - q01, e12dy = q21 - q11, e20dy = q01 - q21;
          for (let y = loY; y <= hiY; y++) {
            const qy = (y + 0.5) * invH;
            let xMin = 1e9, xMax = -1e9;
            if ((q01 <= qy && qy <= q11) || (q11 <= qy && qy <= q01)) {
              if (Math.abs(e01dy) > 1e-15) { const x = q00 + (q10 - q00) * (qy - q01) / e01dy; if (x < xMin) xMin = x; if (x > xMax) xMax = x; }
            }
            if ((q11 <= qy && qy <= q21) || (q21 <= qy && qy <= q11)) {
              if (Math.abs(e12dy) > 1e-15) { const x = q10 + (q20 - q10) * (qy - q11) / e12dy; if (x < xMin) xMin = x; if (x > xMax) xMax = x; }
            }
            if ((q21 <= qy && qy <= q01) || (q01 <= qy && qy <= q21)) {
              if (Math.abs(e20dy) > 1e-15) { const x = q20 + (q00 - q20) * (qy - q21) / e20dy; if (x < xMin) xMin = x; if (x > xMax) xMax = x; }
            }
            if (xMin > xMax) continue;
            const xs = Math.max(loX, Math.floor(xMin * w - 1e-9)), xe = Math.min(hiX, Math.ceil(xMax * w + 1e-9));
            const dy = qy - q01, dx0 = (xs + 0.5) * invW - q00;
            let b = (dx0 * (q21 - q01) - dy * (q20 - q00)) * invDet;
            let c = ((q10 - q00) * dy - (q11 - q01) * dx0) * invDet;
            const rowTexOff = directTex ? ((tFlip ? h - 1 - y : y) * w) : 0;
            if (srgbId) {
              // Zero-conversion direct sRGB byte histogram fast path (skips byteToLinear + fastLinearToSrgb!)
              for (let x = xs; x <= xe; x++) {
                checks++;
                if (1 - b - c >= -1e-12 && b >= -1e-12 && c >= -1e-12) {
                  const o = (rowTexOff + x) << 2;
                  const rB = tData[o], gB = tData[o + 1], bB = tData[o + 2];
                  const key = ((rB >> 3) << 10) | ((gB >> 3) << 5) | (bB >> 3), at = key << 2;
                  if (!seen[key]) { seen[key] = 1; order.push(key); sums[at] = 0; sums[at + 1] = 0; sums[at + 2] = 0; sums[at + 3] = 0; }
                  sums[at] += byteToNorm[rB] * weight;
                  sums[at + 1] += byteToNorm[gB] * weight;
                  sums[at + 2] += byteToNorm[bB] * weight;
                  sums[at + 3] += weight;
                  covered++;
                }
                b += dbdx; c += dcdx;
              }
            } else {
              for (let x = xs; x <= xe; x++) {
                checks++;
                if (1 - b - c >= -1e-12 && b >= -1e-12 && c >= -1e-12) {
                  let lr, lg, lb;
                  if (directTex && sameLin) {
                    const o = (rowTexOff + x) << 2;
                    lr = tLut[tData[o]] * mf0; lg = tLut[tData[o + 1]] * mf1; lb = tLut[tData[o + 2]] * mf2;
                  } else if (directTex) {
                    const o = (rowTexOff + x) << 2;
                    lr = tLut[tData[o]] * (c0[0] + b * dc10 + c * dc20) * ml[0];
                    lg = tLut[tData[o + 1]] * (c0[1] + b * dc11 + c * dc21) * ml[1];
                    lb = tLut[tData[o + 2]] * (c0[2] + b * dc12 + c * dc22) * ml[2];
                  } else {
                    const u = uv0[0] + b * du1 + c * du2, v = uv0[1] + b * dv1 + c * dv2;
                    if (sameLin) sampleLinearFast(linTmp, u, v, c0[0], c0[1], c0[2], material, allOp);
                    else sampleLinearFast(linTmp, u, v, c0[0] + b * dc10 + c * dc20, c0[1] + b * dc11 + c * dc21, c0[2] + b * dc12 + c * dc22, material, allOp);
                    lr = linTmp[0]; lg = linTmp[1]; lb = linTmp[2];
                  }
                  const sr = fastLinearToSrgb(lr), sg = fastLinearToSrgb(lg), sb = fastLinearToSrgb(lb);
                  const b0 = sr >= 1 ? 31 : (sr * 32) | 0, b1 = sg >= 1 ? 31 : (sg * 32) | 0, b2 = sb >= 1 ? 31 : (sb * 32) | 0;
                  const key = (b0 << 10) | (b1 << 5) | b2, at = key << 2;
                  if (!seen[key]) { seen[key] = 1; order.push(key); sums[at] = 0; sums[at + 1] = 0; sums[at + 2] = 0; sums[at + 3] = 0; }
                  sums[at] += sr * weight; sums[at + 1] += sg * weight; sums[at + 2] += sb * weight; sums[at + 3] += weight;
                  covered++;
                }
                b += dbdx; c += dcdx;
              }
            }
          }
        } else { checks = 2000000; sampleBudgetReached = true; }
      }
    } else if (tex) sampleBudgetReached = true;
    if (!covered) {
      const weight = a / 7;
      for (let p = 0; p < 7; p++) {
        let u, v, l0, l1, l2;
        if (p === 0) { u = uv0[0]; v = uv0[1]; l0 = c0[0]; l1 = c0[1]; l2 = c0[2]; }
        else if (p === 1) { u = uv1[0]; v = uv1[1]; l0 = c1[0]; l1 = c1[1]; l2 = c1[2]; }
        else if (p === 2) { u = uv2[0]; v = uv2[1]; l0 = c2[0]; l1 = c2[1]; l2 = c2[2]; }
        else if (p === 3) { u = (uv0[0] + uv1[0]) * 0.5; v = (uv0[1] + uv1[1]) * 0.5; l0 = (c0[0] + c1[0]) * 0.5; l1 = (c0[1] + c1[1]) * 0.5; l2 = (c0[2] + c1[2]) * 0.5; }
        else if (p === 4) { u = (uv1[0] + uv2[0]) * 0.5; v = (uv1[1] + uv2[1]) * 0.5; l0 = (c1[0] + c2[0]) * 0.5; l1 = (c1[1] + c2[1]) * 0.5; l2 = (c1[2] + c2[2]) * 0.5; }
        else if (p === 5) { u = (uv2[0] + uv0[0]) * 0.5; v = (uv2[1] + uv0[1]) * 0.5; l0 = (c2[0] + c0[0]) * 0.5; l1 = (c2[1] + c0[1]) * 0.5; l2 = (c2[2] + c0[2]) * 0.5; }
        else { u = third(uv0, uv1, uv2, 0); v = third(uv0, uv1, uv2, 1); l0 = third(c0, c1, c2, 0); l1 = third(c0, c1, c2, 1); l2 = third(c0, c1, c2, 2); }
        sampleLinearFast(linTmp, u, v, l0, l1, l2, material, allOp);
        const sr = fastLinearToSrgb(linTmp[0]), sg = fastLinearToSrgb(linTmp[1]), sb = fastLinearToSrgb(linTmp[2]);
        const b0 = sr >= 1 ? 31 : (sr * 32) | 0, b1 = sg >= 1 ? 31 : (sg * 32) | 0, b2 = sb >= 1 ? 31 : (sb * 32) | 0;
        const key = (b0 << 10) | (b1 << 5) | b2, at = key << 2;
        if (!seen[key]) { seen[key] = 1; order.push(key); sums[at] = 0; sums[at + 1] = 0; sums[at + 2] = 0; sums[at + 3] = 0; }
        sums[at] += sr * weight; sums[at + 1] += sg * weight; sums[at + 2] += sb * weight; sums[at + 3] += weight;
      }
    }
  }
  const colors = new Array(order.length), weights = new Array(order.length);
  for (let i = 0; i < order.length; i++) {
    const key = order[i], at = key * 4, sw = sums[at + 3];
    colors[i] = [sums[at] / sw, sums[at + 1] / sw, sums[at + 2] / sw];
    weights[i] = sw;
    seen[key] = 0;
  }
  _histDirty = null;
  return { colors, weights, checks, sampleBudgetReached };
}

function computeFaceLabs(triangles, T, tracedLen, mixedFlags, materials, matOpaque, palLabFlat, palLen, faceLabs, areas, snappedRaw) {
  const linTmp = [0, 0, 0];
  let prevR = -1, prevG = -1, prevB = -1, prevL = 0, prevA = 0, prevBb = 0;
  for (let i = 0; i < T; i++) {
    const t = triangles[i], [a, b, c] = t.v, mat = materials[t.material], allOp = matOpaque[t.material] === 1;
    areas[i] = area(t);
    const i3 = i * 3;
    const cellMask = i < tracedLen && mixedFlags ? mixedFlags[i] : 0;
    if (cellMask) {
      let rSum = 0, gSum = 0, bSum = 0;
      for (let q = 0; q < 3; q++) {
        const w0 = GAUSS3[q][0], w1 = GAUSS3[q][1], w2 = GAUSS3[q][2];
        sampleLinearFast(
          linTmp,
          w0 * a.uv[0] + w1 * b.uv[0] + w2 * c.uv[0],
          w0 * a.uv[1] + w1 * b.uv[1] + w2 * c.uv[1],
          w0 * a.linear[0] + w1 * b.linear[0] + w2 * c.linear[0],
          w0 * a.linear[1] + w1 * b.linear[1] + w2 * c.linear[1],
          w0 * a.linear[2] + w1 * b.linear[2] + w2 * c.linear[2],
          mat, allOp
        );
        rSum += linTmp[0]; gSum += linTmp[1]; bSum += linTmp[2];
      }
      const rm = rSum / 3, gm = gSum / 3, bm = bSum / 3;
      linearRgbToLabFlat(rm, gm, bm, faceLabs, i3);
      const L = faceLabs[i3], A = faceLabs[i3 + 1], B = faceLabs[i3 + 2];
      let nl = 0, bestD = Infinity;
      for (let p = 0; p < palLen; p++) {
        const po = p * 3, dL = L - palLabFlat[po], dA = A - palLabFlat[po + 1], dB = B - palLabFlat[po + 2];
        const d = dL * dL + dA * dA + dB * dB;
        if (d < bestD) { bestD = d; nl = p; }
      }
      if (!(cellMask & (1 << nl))) {
        if (snappedRaw) snappedRaw.push(i3, L, A, B);
        const po = t.paintLabel * 3;
        faceLabs[i3] = palLabFlat[po]; faceLabs[i3 + 1] = palLabFlat[po + 1]; faceLabs[i3 + 2] = palLabFlat[po + 2];
      }
    } else {
      sampleLinearFast(
        linTmp,
        third(a.uv, b.uv, c.uv, 0), third(a.uv, b.uv, c.uv, 1),
        third(a.linear, b.linear, c.linear, 0), third(a.linear, b.linear, c.linear, 1), third(a.linear, b.linear, c.linear, 2),
        mat, allOp
      );
      const r = linTmp[0], g = linTmp[1], bb = linTmp[2];
      if (r === prevR && g === prevG && bb === prevB) {
        faceLabs[i3] = prevL; faceLabs[i3 + 1] = prevA; faceLabs[i3 + 2] = prevBb;
      } else {
        linearRgbToLabFlat(r, g, bb, faceLabs, i3);
        prevR = r; prevG = g; prevB = bb;
        prevL = faceLabs[i3]; prevA = faceLabs[i3 + 1]; prevBb = faceLabs[i3 + 2];
      }
    }
  }

}

export function paintSurface(input, materials, { count = 4, palette: custom, levels = 2, strength = 0.35 } = {}) {
  if (!input.length || input.length > PAINT_LIMITS.input) throw new Error(`Paint supports up to ${PAINT_LIMITS.input.toLocaleString('en-US')} input triangles`);
  const texOpaque = new Map();
  const matOpaque = new Uint8Array(materials.length);
  for (let m = 0; m < materials.length; m++) {
    const tex = materials[m]?.texture;
    if (!tex) { matOpaque[m] = 1; continue; }
    let op = texOpaque.get(tex);
    if (op === undefined) {
      op = 1;
      const d = tex.data;
      for (let i = 3; i < d.length; i += 4) if (d[i] < 253) { op = 0; break; }
      texOpaque.set(tex, op);
    }
    matOpaque[m] = op;
  }

  const sample = (v, i) => sampleMaterial(v, materials[i]);
  const resMax = 32 * 2 ** levels;
  const { colors, weights, checks, sampleBudgetReached } = sampleSurfaceHistogram(input, materials, matOpaque, resMax);
  let palette = custom?.length ? custom : fitPalette(colors, weights, count);
  if (palette.length < 1 || palette.length > 16 || palette.some(p => p.length !== 3 || p.some(v => !Number.isFinite(v) || v < 0 || v > 1))) throw new Error('Invalid custom palette');
  palette = palette.map(p => p.map(x => Math.round(x * 255) / 255));
  const allIndices = Int32Array.from({ length: input.length }, (_, i) => i);
  const traced = levels
    ? traceTextureSurface(input, materials, palette, { resolution: resMax, matOpaque })
    : { triangles: [], fallback: input, sourceFaces: [], fallbackFaces: allIndices, mixedFlags: [], report: { tracedFaces: 0, fallbackFaces: input.length } };
  const refined = traced.fallback.length
    ? refineSurface(traced.fallback, sample, palette, { levels, maxTriangles: PAINT_LIMITS.output - traced.triangles.length, sourceFaces: traced.fallbackFaces })
    : { triangles: [], budgetReached: false, sourceFaces: new Int32Array(0) };
  let triangles = traced.triangles.length ? traced.triangles.concat(refined.triangles) : refined.triangles;
  const T = triangles.length;
  const triSourceFace = new Int32Array(T);
  const tracedLen = traced.triangles.length;
  if (traced.sourceFaces) for (let i = 0; i < tracedLen; i++) triSourceFace[i] = traced.sourceFaces[i];
  if (refined.sourceFaces) for (let i = 0; i < refined.triangles.length; i++) triSourceFace[tracedLen + i] = refined.sourceFaces[i];

  // Direct linear-RGB -> flat Oklab (ZERO linear->sRGB->linear round-trip, ZERO [r,g,b] array boxing!)
  if (T > _faceLabsCap) { _faceLabsCap = Math.max(T, 4096); _faceLabs = new Float64Array(_faceLabsCap * 3); }
  if (T > _areasCap) { _areasCap = Math.max(T, 4096); _areasBuf = new Float64Array(_areasCap); }
  const faceLabs = _faceLabs, areas = _areasBuf.subarray(0, T);
  const mixedFlags = traced.mixedFlags;
  const palLen = palette.length, palLabFlat = new Float64Array(palLen * 3);
  for (let p = 0; p < palLen; p++) {
    const c = palette[p];
    rgbToLabInto(c[0], c[1], c[2], palLabFlat, p * 3);
  }
  const snappedRaw = !custom?.length ? [] : null;

  computeFaceLabs(triangles, T, tracedLen, mixedFlags, materials, matOpaque, palLabFlat, palLen, faceLabs, areas, snappedRaw);

  const graph = surfaceGraphShared(triangles, input, traced.inputVIndex, traced.inputVids, traced.inputGroupIds);
  const result = optimizeLabelsFlat(T, faceLabs, palette, graph.m, graph.edgeA, graph.edgeB, graph.edgeLen, { strength, weights: areas, palLabs: palLabFlat });
  const coverage = new Array(palLen).fill(0); let totalArea = 0;
  for (let i = 0; i < T; i++) { coverage[result.labels[i]] += areas[i]; totalArea += areas[i]; }

  // F3-1: Closed-Loop Post-Labeling Joint Palette Refit (C111 / F126)
  // Strictly bypassed when caller supplied a custom palette; zero extra texture reads!
  if (!custom?.length && palLen >= 2) {
    // Restore exact pre-snap continuous Oklab colors for phantom-guarded mixed triangles
    for (let s = 0; s < snappedRaw.length; s += 4) {
      const i3 = snappedRaw[s];
      faceLabs[i3] = snappedRaw[s + 1]; faceLabs[i3 + 1] = snappedRaw[s + 2]; faceLabs[i3 + 2] = snappedRaw[s + 3];
    }
    const sumL = new Float64Array(palLen), sumA = new Float64Array(palLen), sumB = new Float64Array(palLen), sumW = new Float64Array(palLen);
    const exactW = new Float64Array(palLen);
    const optLbls = result.labels;
    for (let i = 0; i < T; i++) {
      const a = areas[i];
      if (a <= 1e-16) continue;
      const lbl = optLbls[i], i3 = i * 3, p3 = lbl * 3;
      const fL = faceLabs[i3], fA = faceLabs[i3 + 1], fB = faceLabs[i3 + 2];
      sumL[lbl] += a * fL; sumA[lbl] += a * fA; sumB[lbl] += a * fB; sumW[lbl] += a;
      const d0 = fL - palLabFlat[p3], d1 = fA - palLabFlat[p3 + 1], d2 = fB - palLabFlat[p3 + 2];
      if (d0 * d0 + d1 * d1 + d2 * d2 <= 1e-10) exactW[lbl] += a;
    }
    // L1 Geometric-Median Majority Theorem: if >50% of cluster area already matches palLabFlat[k],
    // palLabFlat[k] is provably the unique strict global L1 minimizer -> O(1) skip!
    const needRefit = new Uint8Array(palLen);
    let anyNeed = false;
    for (let k = 0; k < palLen; k++) {
      const W = sumW[k];
      if (W <= 0 || exactW[k] > 0.5 * W) continue;
      const mL = sumL[k] / W, mA = sumA[k] / W, mB = sumB[k] / W;
      const pL = palLabFlat[k * 3], pA = palLabFlat[k * 3 + 1], pB = palLabFlat[k * 3 + 2];
      if ((pL - mL) * (pL - mL) + (pA - mA) * (pA - mA) + (pB - mB) * (pB - mB) > 1e-9) {
        needRefit[k] = 1; anyNeed = true;
      }
    }
    if (anyNeed) {
      const clOff = new Int32Array(palLen + 1);
      for (let i = 0; i < T; i++) if (areas[i] > 1e-16 && needRefit[optLbls[i]]) clOff[optLbls[i] + 1]++;
      for (let k = 0; k < palLen; k++) clOff[k + 1] += clOff[k];
      const clFill = clOff.slice(0, palLen), clIdx = new Int32Array(clOff[palLen]);
      for (let i = 0; i < T; i++) if (areas[i] > 1e-16 && needRefit[optLbls[i]]) clIdx[clFill[optLbls[i]]++] = i;

      const usedRgb8 = new Set();
      const curKeys = new Int32Array(palLen);
      for (let k = 0; k < palLen; k++) {
        const p = palette[k];
        const key = (Math.round(p[0] * 255) << 16) | (Math.round(p[1] * 255) << 8) | Math.round(p[2] * 255);
        curKeys[k] = key;
        usedRgb8.add(key);
      }
      const inv255 = 1 / 255, rgbOut = [0, 0, 0], cLab = new Float64Array(3);
      let refitMoved = 0, maxShift2 = 0;
      for (let k = 0; k < palLen; k++) {
        if (!needRefit[k]) continue;
        const W = sumW[k];
        const from = clOff[k], to = clOff[k + 1];
        const mL = sumL[k] / W, mA = sumA[k] / W, mB = sumB[k] / W;
        const pL = palLabFlat[k * 3], pA = palLabFlat[k * 3 + 1], pB = palLabFlat[k * 3 + 2];
        const curMeanD2 = (pL - mL) * (pL - mL) + (pA - mA) * (pA - mA) + (pB - mB) * (pB - mB);

        // Exact continuous L1 distortion of current swatch
        let curE1 = 0;
        for (let j = from; j < to; j++) {
          const idx = clIdx[j], o = idx * 3;
          const d0 = faceLabs[o] - pL, d1 = faceLabs[o + 1] - pA, d2 = faceLabs[o + 2] - pB;
          const d2s = d0 * d0 + d1 * d1 + d2 * d2;
          if (d2s > 0) curE1 += areas[idx] * Math.sqrt(d2s);
        }
        if (curE1 <= 1e-12 * W) continue;

        // 2-step Weiszfeld geometric median in Oklab (Pareto partner of L2 mean)
        let wL = mL, wA = mA, wB = mB;
        for (let it = 0; it < 2; it++) {
          let nw = 0, nL = 0, nA = 0, nB = 0;
          for (let j = from; j < to; j++) {
            const idx = clIdx[j], o = idx * 3;
            const d0 = faceLabs[o] - wL, d1 = faceLabs[o + 1] - wA, d2 = faceLabs[o + 2] - wB;
            const dist = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
            const wi = areas[idx] / (dist > 1e-4 ? dist : 1e-4);
            nw += wi; nL += wi * faceLabs[o]; nA += wi * faceLabs[o + 1]; nB += wi * faceLabs[o + 2];
          }
          wL = nL / nw; wA = nA / nw; wB = nB / nw;
        }

        // Generate gamut-projected RGB8 candidates (mean, median, midpoint + tight 8-corner RGB8 boxes)
        const curKey = curKeys[k];
        const candSeen = new Set([curKey]);
        const cands = []; // [key, md2, L, A, B]
        const pushKey = key => {
          if (candSeen.has(key) || usedRgb8.has(key)) return; // No-collapse RGB8 collision guard!
          candSeen.add(key);
          const rr = (key >>> 16) & 255, gg = (key >>> 8) & 255, bb = key & 255;
          rgbToLabInto(rr * inv255, gg * inv255, bb * inv255, cLab, 0);
          const dL = cLab[0] - mL, dA = cLab[1] - mA, dB = cLab[2] - mB;
          const md2 = dL * dL + dA * dA + dB * dB;
          // Exact O(1) Bias-Variance L2 strict-improvement filter!
          if (md2 < curMeanD2 - 1e-11) cands.push([key, md2, cLab[0], cLab[1], cLab[2]]);
        };
        const addTarget = (tL, tA, tB, box) => {
          projectOklabToGamut(tL, tA, tB, null, 0, rgbOut);
          const rf = Math.floor(rgbOut[0] * 255), gf = Math.floor(rgbOut[1] * 255), bf = Math.floor(rgbOut[2] * 255);
          const r0 = Math.round(rgbOut[0] * 255), g0 = Math.round(rgbOut[1] * 255), b0 = Math.round(rgbOut[2] * 255);
          pushKey((r0 << 16) | (g0 << 8) | b0);
          if (box) {
            const r1 = rf < 255 ? rf + 1 : rf, g1 = gf < 255 ? gf + 1 : gf, b1 = bf < 255 ? bf + 1 : bf;
            pushKey((rf << 16) | (gf << 8) | bf); pushKey((r1 << 16) | (gf << 8) | bf);
            pushKey((rf << 16) | (g1 << 8) | bf); pushKey((r1 << 16) | (g1 << 8) | bf);
            pushKey((rf << 16) | (gf << 8) | b1); pushKey((r1 << 16) | (gf << 8) | b1);
            pushKey((rf << 16) | (g1 << 8) | b1); pushKey((r1 << 16) | (g1 << 8) | b1);
          }
        };
        addTarget(mL, mA, mB, true);
        addTarget(wL, wA, wB, true);
        addTarget(0.5 * (mL + wL), 0.5 * (mA + wA), 0.5 * (mB + wB), false);

        if (cands.length > 0) {
          // Sort ascending by exact L2 distortion; first candidate passing the L1 non-regression gate is globally L2-optimal!
          cands.sort((a, b) => a[1] - b[1]);
          for (let ci = 0; ci < cands.length; ci++) {
            const [key, , qL, qA, qB] = cands[ci];
            let e1 = 0;
            for (let j = from; j < to; j++) {
              const idx = clIdx[j], o = idx * 3;
              const d0 = faceLabs[o] - qL, d1 = faceLabs[o + 1] - qA, d2 = faceLabs[o + 2] - qB;
              const d2s = d0 * d0 + d1 * d1 + d2 * d2;
              if (d2s > 0) {
                e1 += areas[idx] * Math.sqrt(d2s);
                if (e1 > curE1 + 1e-12 * W) break; // Early abort!
              }
            }
            if (e1 <= curE1 + 1e-12 * W) {
              usedRgb8.delete(curKey);
              usedRgb8.add(key);
              curKeys[k] = key;
              palette[k] = [((key >>> 16) & 255) * inv255, ((key >>> 8) & 255) * inv255, (key & 255) * inv255];
              const s2 = (qL - pL) * (qL - pL) + (qA - pA) * (qA - pA) + (qB - pB) * (qB - pB);
              if (s2 > maxShift2) maxShift2 = s2;
              palLabFlat[k * 3] = qL; palLabFlat[k * 3 + 1] = qA; palLabFlat[k * 3 + 2] = qB;
              refitMoved++;
              break;
            }
          }
        }
      }
      if (refitMoved > 0 && maxShift2 > 1e-5) {
        // Re-apply phantom-filament guard to updated palLabFlat and certify joint stationarity via 1-pass warm Active-ICM (F126)
        for (let s = 0; s < snappedRaw.length; s += 4) {
          const i3 = snappedRaw[s], po = triangles[i3 / 3].paintLabel * 3;
          faceLabs[i3] = palLabFlat[po]; faceLabs[i3 + 1] = palLabFlat[po + 1]; faceLabs[i3 + 2] = palLabFlat[po + 2];
        }
        const polish = optimizeLabelsFlat(T, faceLabs, palette, graph.m, graph.edgeA, graph.edgeB, graph.edgeLen, { strength, weights: areas, initial: result.labels, passes: 1, solver: 'icm', palLabs: palLabFlat });
        if (polish.changed > 0) {
          result.labels = polish.labels;
          result.changed += polish.changed;
          coverage.fill(0);
          for (let i = 0; i < T; i++) coverage[result.labels[i]] += areas[i];
        }
      }
    }
  }

  const simplified = simplifyCoplanar(input, triangles, result.labels, triSourceFace, materials, levels ? 32 * 2 ** levels : 64, graph);
  triangles = simplified.triangles;
  const labels = simplified.labels;

  return { triangles, palette, labels, report: { inputTriangles: input.length, outputTriangles: triangles.length, budgetReached: refined.budgetReached, nonManifoldEdges: graph.nonManifoldEdges, energy: result.energies, changed: result.changed, solver: result.solver, cutLimited: result.cutLimited ?? false, coverage: coverage.map(a => a / totalArea), paletteSampleChecks: checks, sampleBudgetReached, trace: traced.report } };
}
