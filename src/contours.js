// Dual-mode contour clipping with shared-edge registry:
// - nearest: true  -> exact axis-aligned pixel rectangles (bit-exact texel footprints)
// - nearest: false -> sub-pixel bilinear Oklab Marching Squares (H051-H053 + H105)
// Triangulated Steiner-free via 3-tier Klincsek DP + ear-clip/Lawson + centroid fallback (H058-H059 + H106).
// Zero-alloc pooled buffers, Map-free interval rectangle decomposition, flat polygon vertex arena,
// and T-junction-aware uniform-triangle fast path.
import { rgbToLabInto, srgbToLinear, fastCbrt, PAINT_LIMITS } from './paint-core.js';
import { VertexIndex, EdgeIndex } from './vertex-index.js';

const eps = 1e-10;
const clusterTol = 2.5 * eps;
const byteToLinear = Float64Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));
const byteToNorm = Float64Array.from({ length: 256 }, (_, i) => i / 255);

function texelIndex(index, size, mode) {
  if (mode === 1000) return ((index % size) + size) % size;
  if (mode === 1002) { const period = size * 2, at = ((index % period) + period) % period; return at < size ? at : period - 1 - at; }
  return index < 0 ? 0 : index >= size ? size - 1 : index;
}

function linearRgbToLabOut(r, g, b, out, off) {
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

function linearRgbToNearest(r, g, b, palFlat, palLen) {
  const rc = r < 0 ? 0 : r > 1 ? 1 : r;
  const gc = g < 0 ? 0 : g > 1 ? 1 : g;
  const bc = b < 0 ? 0 : b > 1 ? 1 : b;
  const l = fastCbrt(0.4122214708 * rc + 0.5363325363 * gc + 0.0514459929 * bc);
  const m = fastCbrt(0.2119034982 * rc + 0.6806995451 * gc + 0.1073969566 * bc);
  const s = fastCbrt(0.0883024619 * rc + 0.2817188376 * gc + 0.6299787005 * bc);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  let best = 0, cost = Infinity;
  for (let i = 0; i < palLen; i++) {
    const o = i * 3, dL = L - palFlat[o], dA = A - palFlat[o + 1], dB = B - palFlat[o + 2];
    const d = dL * dL + dA * dA + dB * dB;
    if (d < cost) { cost = d; best = i; }
  }
  return best;
}

const tmpLab = new Float64Array(3);
function marginPQ(L, A, B, p, q, palFlat) {
  const po = p * 3, qo = q * 3;
  const dLp = L - palFlat[po], dAp = A - palFlat[po + 1], dBp = B - palFlat[po + 2];
  const dLq = L - palFlat[qo], dAq = A - palFlat[qo + 1], dBq = B - palFlat[qo + 2];
  return (dLq * dLq + dAq * dAq + dBq * dBq) - (dLp * dLp + dAp * dAp + dBp * dBp);
}

// Exact sub-pixel Oklab Voronoi bisector root along a bilinear linear-RGB edge.
function solveEdgeRoot(r0, g0, b0, r1, g1, b1, f0, f1, p, q, palFlat) {
  let lo = 0, hi = 1, flo = f0, fhi = f1;
  if (flo === 0) return 1e-4;
  if (fhi === 0) return 1 - 1e-4;
  if ((flo > 0) === (fhi > 0)) return 0.5;
  let t = flo / (flo - fhi);
  if (!(t > 1e-5 && t < 1 - 1e-5)) t = 0.5;
  for (let it = 0; it < 4; it++) {
    linearRgbToLabOut(r0 + (r1 - r0) * t, g0 + (g1 - g0) * t, b0 + (b1 - b0) * t, tmpLab, 0);
    const ft = marginPQ(tmpLab[0], tmpLab[1], tmpLab[2], p, q, palFlat);
    if (Math.abs(ft) < 1e-12) break;
    if ((ft > 0) === (flo > 0)) { lo = t; flo = ft; } else { hi = t; fhi = ft; }
    if (hi - lo < 1e-7) break;
    const sec = lo + (hi - lo) * (flo / (flo - fhi));
    t = (sec > lo + 0.05 * (hi - lo) && sec < hi - 0.05 * (hi - lo)) ? sec : 0.5 * (lo + hi);
  }
  return t < 1e-4 ? 1e-4 : t > 1 - 1e-4 ? 1 - 1e-4 : t;
}

// Static ping-pong buffers for zero-allocation Sutherland-Hodgman clipping.
// Stride = 5: [qx, qy, b0, b1, b2]
const CLIP_CAP = 64;
const clipBufA = new Float64Array(CLIP_CAP * 5);
const clipBufB = new Float64Array(CLIP_CAP * 5);

function clipAxisBuf(src, n, dst, axis, bound, sign) {
  let outN = 0;
  for (let i = 0; i < n; i++) {
    const ia = i * 5, ib = (i + 1 < n ? i + 1 : 0) * 5;
    const da = sign * (src[ia + axis] - bound);
    const db = sign * (src[ib + axis] - bound);
    const insideA = da >= -1e-12, insideB = db >= -1e-12;
    if (insideA) {
      const qx = src[ia], qy = src[ia + 1];
      let emit = outN === 0;
      if (!emit) {
        const po = (outN - 1) * 5, dx = qx - dst[po], dy = qy - dst[po + 1];
        emit = dx * dx + dy * dy > 1e-24;
      }
      if (emit) {
        const o = outN * 5;
        dst[o] = qx; dst[o + 1] = qy; dst[o + 2] = src[ia + 2]; dst[o + 3] = src[ia + 3]; dst[o + 4] = src[ia + 4];
        outN++;
      }
    }
    if (insideA !== insideB) {
      const t = da / (da - db);
      const qx = axis === 0 ? bound : src[ia] + (src[ib] - src[ia]) * t;
      const qy = axis === 1 ? bound : src[ia + 1] + (src[ib + 1] - src[ia + 1]) * t;
      let emit = outN === 0;
      if (!emit) {
        const po = (outN - 1) * 5, dx = qx - dst[po], dy = qy - dst[po + 1];
        emit = dx * dx + dy * dy > 1e-24;
      }
      if (emit) {
        const o = outN * 5;
        dst[o] = qx; dst[o + 1] = qy;
        dst[o + 2] = src[ia + 2] + (src[ib + 2] - src[ia + 2]) * t;
        dst[o + 3] = src[ia + 3] + (src[ib + 3] - src[ia + 3]) * t;
        dst[o + 4] = src[ia + 4] + (src[ib + 4] - src[ia + 4]) * t;
        outN++;
      }
    }
  }
  if (outN > 1) {
    const lo = (outN - 1) * 5, dx = dst[0] - dst[lo], dy = dst[1] - dst[lo + 1];
    if (dx * dx + dy * dy <= 1e-24) outN--;
  }
  return outN;
}

// Clip against general inward half-plane (q - ax,ay) . (nx, ny) >= 0 where (nx, ny) is unit normal.
function clipLineBuf(src, n, dst, ax, ay, nx, ny) {
  let outN = 0;
  for (let i = 0; i < n; i++) {
    const ia = i * 5, ib = (i + 1 < n ? i + 1 : 0) * 5;
    const da = (src[ia] - ax) * nx + (src[ia + 1] - ay) * ny;
    const db = (src[ib] - ax) * nx + (src[ib + 1] - ay) * ny;
    const insideA = da >= -1e-12, insideB = db >= -1e-12;
    if (insideA) {
      const qx = src[ia], qy = src[ia + 1];
      let emit = outN === 0;
      if (!emit) {
        const po = (outN - 1) * 5, dx = qx - dst[po], dy = qy - dst[po + 1];
        emit = dx * dx + dy * dy > 1e-24;
      }
      if (emit) {
        const o = outN * 5;
        dst[o] = qx; dst[o + 1] = qy; dst[o + 2] = src[ia + 2]; dst[o + 3] = src[ia + 3]; dst[o + 4] = src[ia + 4];
        outN++;
      }
    }
    if (insideA !== insideB) {
      const t = da / (da - db);
      const qx = src[ia] + (src[ib] - src[ia]) * t;
      const qy = src[ia + 1] + (src[ib + 1] - src[ia + 1]) * t;
      let emit = outN === 0;
      if (!emit) {
        const po = (outN - 1) * 5, dx = qx - dst[po], dy = qy - dst[po + 1];
        emit = dx * dx + dy * dy > 1e-24;
      }
      if (emit) {
        const o = outN * 5;
        dst[o] = qx; dst[o + 1] = qy;
        dst[o + 2] = src[ia + 2] + (src[ib + 2] - src[ia + 2]) * t;
        dst[o + 3] = src[ia + 3] + (src[ib + 3] - src[ia + 3]) * t;
        dst[o + 4] = src[ia + 4] + (src[ib + 4] - src[ia + 4]) * t;
        outN++;
      }
    }
  }
  if (outN > 1) {
    const lo = (outN - 1) * 5, dx = dst[0] - dst[lo], dy = dst[1] - dst[lo + 1];
    if (dx * dx + dy * dy <= 1e-24) outN--;
  }
  return outN;
}

// Map-free O(1) direct-indexed interval rectangle decompositions (runs in a row/col are disjoint!).
let _rectLineCap = 0, _prevEnd, _prevCol, _prevId, _curEnd, _curCol, _curId;
let _usedCap = 0, _usedBuf;
function ensureRectLineWs(len) {
  if (len > _rectLineCap) {
    const cap = Math.max(520, len);
    _rectLineCap = cap;
    _prevEnd = new Int32Array(cap); _prevCol = new Uint8Array(cap); _prevId = new Int32Array(cap);
    _curEnd = new Int32Array(cap); _curCol = new Uint8Array(cap); _curId = new Int32Array(cap);
  }
}

function rectsHorizontal(labels, width, height) {
  ensureRectLineWs(width);
  const rects = [];
  let pEnd = _prevEnd, pCol = _prevCol, pId = _prevId;
  let cEnd = _curEnd, cCol = _curCol, cId = _curId;
  pEnd.fill(0, 0, width);
  for (let y = 0; y < height; y++) {
    cEnd.fill(0, 0, width);
    const rowOff = y * width;
    for (let x = 0; x < width;) {
      const color = labels[rowOff + x];
      if (color === 255) { x++; continue; }
      const start = x;
      while (x < width && labels[rowOff + x] === color) x++;
      let id;
      if (pEnd[start] === x && pCol[start] === color) {
        id = pId[start];
        rects[id].y1 = y + 1;
      } else {
        id = rects.length;
        rects.push({ x0: start, x1: x, y0: y, y1: y + 1, color });
      }
      cEnd[start] = x; cCol[start] = color; cId[start] = id;
    }
    let tmp = pEnd; pEnd = cEnd; cEnd = tmp;
    tmp = pCol; pCol = cCol; cCol = tmp;
    tmp = pId; pId = cId; cId = tmp;
  }
  return rects;
}

function rectsVertical(labels, width, height) {
  ensureRectLineWs(height);
  const rects = [];
  let pEnd = _prevEnd, pCol = _prevCol, pId = _prevId;
  let cEnd = _curEnd, cCol = _curCol, cId = _curId;
  pEnd.fill(0, 0, height);
  for (let x = 0; x < width; x++) {
    cEnd.fill(0, 0, height);
    for (let y = 0; y < height;) {
      const color = labels[y * width + x];
      if (color === 255) { y++; continue; }
      const start = y;
      while (y < height && labels[y * width + x] === color) y++;
      let id;
      if (pEnd[start] === y && pCol[start] === color) {
        id = pId[start];
        rects[id].x1 = x + 1;
      } else {
        id = rects.length;
        rects.push({ x0: x, x1: x + 1, y0: start, y1: y, color });
      }
      cEnd[start] = y; cCol[start] = color; cId[start] = id;
    }
    let tmp = pEnd; pEnd = cEnd; cEnd = tmp;
    tmp = pCol; pCol = cCol; cCol = tmp;
    tmp = pId; pId = cId; cId = tmp;
  }
  return rects;
}

function rectsMaximal2D(labels, width, height) {
  const total = width * height;
  if (total > _usedCap) { _usedCap = Math.max(total, 32768); _usedBuf = new Uint8Array(_usedCap); }
  const used = _usedBuf;
  used.fill(0, 0, total);
  const rects = [];
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const color = labels[rowOff + x];
      if (color === 255 || used[rowOff + x]) continue;
      let maxW = 0;
      while (x + maxW < width && !used[rowOff + x + maxW] && labels[rowOff + x + maxW] === color) maxW++;
      let curW = maxW, bestW = maxW, bestH = 1, bestArea = maxW;
      const yLim = y + 32 < height ? y + 32 : height;
      for (let y2 = y + 1; y2 < yLim; y2++) {
        const off2 = y2 * width;
        let rw = 0;
        while (rw < curW && !used[off2 + x + rw] && labels[off2 + x + rw] === color) rw++;
        if (rw === 0) break;
        curW = rw;
        const h2 = y2 - y + 1, a = curW * h2;
        if (a > bestArea) { bestArea = a; bestW = curW; bestH = h2; }
      }
      for (let yy = y; yy < y + bestH; yy++) {
        const o = yy * width + x;
        for (let xx = 0; xx < bestW; xx++) used[o + xx] = 1;
      }
      rects.push({ x0: x, x1: x + bestW, y0: y, y1: y + bestH, color });
    }
  }
  return rects;
}

function bestRectangles(labels, width, height) {
  const rH = rectsHorizontal(labels, width, height);
  const rV = rectsVertical(labels, width, height);
  let rects = rV.length < rH.length ? rV : rH;
  if (rects.length > 16) {
    const rM = rectsMaximal2D(labels, width, height);
    if (rM.length < rects.length) rects = rM;
  }
  return rects;
}

function buildPrefixSums(grid, nx, ny) {
  const stride = nx + 1;
  const prefH = new Int32Array((ny + 1) * stride);
  const prefV = new Int32Array((ny + 1) * stride);
  const prefMixed = new Int32Array((ny + 1) * stride);
  for (let y = 0; y < ny; y++) {
    const rOff = y * nx, pCur = (y + 1) * stride, pPrev = y * stride;
    let accH = 0, accV = 0, accM = 0;
    for (let x = 0; x < nx; x++) {
      const c = grid[rOff + x];
      if (c === 255) accM++;
      if (x > 0 && c !== grid[rOff + x - 1]) accH++;
      if (y > 0 && c !== grid[rOff - nx + x]) accV++;
      prefH[pCur + x + 1] = prefH[pPrev + x + 1] + accH;
      prefV[pCur + x + 1] = prefV[pPrev + x + 1] + accV;
      prefMixed[pCur + x + 1] = prefMixed[pPrev + x + 1] + accM;
    }
  }
  return { prefH, prefV, prefMixed };
}

function boxUniform(cache, ix0, ix1, iy0, iy1) {
  const s = cache.nx + 1;
  const pm = cache.prefMixed;
  const mCount = pm[(iy1 + 1) * s + (ix1 + 1)] - pm[iy0 * s + (ix1 + 1)] - pm[(iy1 + 1) * s + ix0] + pm[iy0 * s + ix0];
  if (mCount > 0) return -1;
  if (ix1 > ix0) {
    const p = cache.prefH;
    const hDiff = p[(iy1 + 1) * s + (ix1 + 1)] - p[iy0 * s + (ix1 + 1)] - p[(iy1 + 1) * s + (ix0 + 1)] + p[iy0 * s + (ix0 + 1)];
    if (hDiff > 0) return -1;
  }
  if (iy1 > iy0) {
    const p = cache.prefV;
    const vDiff = p[(iy1 + 1) * s + (ix1 + 1)] - p[(iy0 + 1) * s + (ix1 + 1)] - p[(iy1 + 1) * s + ix0] + p[(iy0 + 1) * s + ix0];
    if (vDiff > 0) return -1;
  }
  return cache.grid[iy0 * cache.nx + ix0];
}

// Build exact nearest-neighbor axis-aligned pixel cache.
function buildNearestCache(tex, mat, linear, palFlat, palLen, w, h, skipAlpha) {
  const labels = new Uint8Array(w * h), data = tex.data, tw = tex.width, th = tex.height;
  const lut = tex.srgb ? byteToLinear : byteToNorm;
  const f0 = mat.linear[0] * linear[0], f1 = mat.linear[1] * linear[1], f2 = mat.linear[2] * linear[2];
  const sx = tw / w, sy = th / h;
  let pR = -1, pG = -1, pB = -1, pLbl = 0;
  for (let y = 0; y < h; y++) {
    const py = Math.min(th - 1, Math.floor((y + 0.5) * sy)), rowTex = py * tw, rowLab = y * w;
    for (let x = 0; x < w; x++) {
      const px = Math.min(tw - 1, Math.floor((x + 0.5) * sx)), offset = (rowTex + px) * 4;
      if (!skipAlpha && data[offset + 3] < 253) throw new Error('Opaque paint tracing cannot process transparency');
      const r = data[offset], g = data[offset + 1], b = data[offset + 2];
      if (r === pR && g === pG && b === pB) {
        labels[rowLab + x] = pLbl;
      } else {
        pR = r; pG = g; pB = b;
        pLbl = linearRgbToNearest(lut[r] * f0, lut[g] * f1, lut[b] * f2, palFlat, palLen);
        labels[rowLab + x] = pLbl;
      }
    }
  }
  const rawRects = bestRectangles(labels, w, h);
  const invW = 1 / w, invH = 1 / h;
  const regions = new Array(rawRects.length);
  const rows = Array.from({ length: h }, () => []);
  for (let id = 0; id < rawRects.length; id++) {
    const r = rawRects[id];
    regions[id] = { poly: null, x0: r.x0 * invW, x1: r.x1 * invW, y0: r.y0 * invH, y1: r.y1 * invH, color: r.color, cx: -1, cy: -1 };
    for (let y = r.y0; y < r.y1; y++) rows[y].push(id);
  }
  for (let y = 0; y < h; y++) rows[y].sort((a, b) => regions[a].x0 - regions[b].x0);
  return { mode: 'nearest', w, h, nx: w, ny: h, grid: labels, ...buildPrefixSums(labels, w, h), regions, rows, stamp: new Int32Array(regions.length) };
}

// H105 Strict Convexity Certifier: returns true iff every CCW turn is strictly positive.
function isStrictlyConvex(pts, cellArea) {
  const n = pts.length;
  if (n < 3) return false;
  const tol = 1e-13 * cellArea;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n], c = pts[(i + 2) % n];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (cross <= tol) return false;
  }
  return true;
}

function makeConvexRegion(pts, color, cx, cy, x0, x1, y0, y1, cellChords, cellMask) {
  const n = pts.length;
  const edges = new Array(n);
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.sqrt(dx * dx + dy * dy);
    const onWallX = Math.abs(dx) < 1e-13 && (Math.abs(a[0] - x0) < 1e-13 || Math.abs(a[0] - x1) < 1e-13);
    const onWallY = Math.abs(dy) < 1e-13 && (Math.abs(a[1] - y0) < 1e-13 || Math.abs(a[1] - y1) < 1e-13);
    const axis = onWallX ? 0 : onWallY ? 1 : -1;
    let ax = a[0], ay = a[1], bx = b[0], by = b[1];
    if (axis < 0 && (ax > bx || (ax === bx && ay > by))) {
      const tx = ax, ty = ay; ax = bx; ay = by; bx = tx; by = ty;
    }
    let chordSlot = -1;
    if (axis < 0) {
      for (let c = 0; c < cellChords.length; c += 4) {
        if (Math.abs(cellChords[c] - ax) < 1e-12 && Math.abs(cellChords[c + 1] - ay) < 1e-12 &&
            Math.abs(cellChords[c + 2] - bx) < 1e-12 && Math.abs(cellChords[c + 3] - by) < 1e-12) {
          chordSlot = c >> 2; break;
        }
      }
      if (chordSlot < 0) { chordSlot = cellChords.length >> 2; cellChords.push(ax, ay, bx, by); }
    }
    const cdx = bx - ax, cdy = by - ay;
    edges[i] = {
      ax: a[0], ay: a[1], bx: b[0], by: b[1],
      nx: len > 0 ? -dy / len : 0, ny: len > 0 ? dx / len : 0,
      axis, bound: axis === 0 ? a[0] : axis === 1 ? a[1] : 0,
      sign: axis === 0 ? (dy > 0 ? -1 : 1) : axis === 1 ? (dx > 0 ? 1 : -1) : 0,
      cx0: ax, cy0: ay, cdx, cdy, clen2: cdx * cdx + cdy * cdy,
      chordSlot
    };
  }
  return { poly: edges, n, x0, x1, y0, y1, color, cx, cy, cellMask };
}

// Grow-only scratch buffers for buildBilinearCache (never stored in returned cache)
let _bilNodeCap = 0, _bilEdgeCap = 0;
let _bilRgb, _bilLab, _bilLbl, _bilHCross, _bilVCross;
function ensureBilWs(nodeCount, edgeCount) {
  if (nodeCount > _bilNodeCap) {
    _bilNodeCap = Math.max(nodeCount, 20000);
    _bilRgb = new Float64Array(_bilNodeCap * 3);
    _bilLab = new Float64Array(_bilNodeCap * 3);
    _bilLbl = new Uint8Array(_bilNodeCap);
  }
  if (edgeCount > _bilEdgeCap) {
    _bilEdgeCap = Math.max(edgeCount, 20000);
    _bilHCross = new Float64Array(_bilEdgeCap);
    _bilVCross = new Float64Array(_bilEdgeCap);
  }
}

// Build exact bilinear Oklab Marching-Squares dual-cell cache for continuous textures (nearest: false).
function buildBilinearCache(tex, mat, linear, palFlat, palLen, w, h, skipAlpha) {
  const data = tex.data, tw = tex.width, th = tex.height;
  const lut = tex.srgb ? byteToLinear : byteToNorm;
  const f0 = mat.linear[0] * linear[0], f1 = mat.linear[1] * linear[1], f2 = mat.linear[2] * linear[2];
  if (!skipAlpha) {
    const sx = tw / w, sy = th / h;
    for (let y = 0; y < h; y++) {
      const py = Math.min(th - 1, Math.floor((y + 0.5) * sy)), rowTex = py * tw;
      for (let x = 0; x < w; x++) {
        const px = Math.min(tw - 1, Math.floor((x + 0.5) * sx));
        if (data[(rowTex + px) * 4 + 3] < 253) throw new Error('Opaque paint tracing cannot process transparency');
      }
    }
  }
  const vxCount = w + 2, vyCount = h + 2, nx = w + 1, ny = h + 1;
  const xs = new Float64Array(vxCount), ys = new Float64Array(vyCount);
  xs[0] = 0; xs[w + 1] = 1; for (let i = 1; i <= w; i++) xs[i] = (i - 0.5) / w;
  ys[0] = 0; ys[h + 1] = 1; for (let j = 1; j <= h; j++) ys[j] = (j - 0.5) / h;

  const totalNodes = vxCount * vyCount;
  const maxEdges = Math.max(vyCount * nx, ny * vxCount);
  ensureBilWs(totalNodes, maxEdges);
  const nodeRgb = _bilRgb, nodeLab = _bilLab, nodeLabel = _bilLbl;
  const wrapS = tex.wrapS, wrapT = tex.wrapT;

  const exactGrid = (w === tw && h === th);
  let prevR = -1, prevG = -1, prevB = -1, prevL = 0, prevA = 0, prevBb = 0, prevBest = 0;
  for (let iy = 0; iy < vyCount; iy++) {
    const rowNode = iy * vxCount;
    const interiorY = exactGrid && iy >= 1 && iy <= h;
    const tyf = ys[iy] * th - 0.5, y0 = Math.floor(tyf), wy1 = tyf - y0, wy0 = 1 - wy1;
    const ry0 = interiorY ? (iy - 1) * tw : texelIndex(y0, th, wrapT) * tw;
    const ry1 = interiorY ? ry0 : texelIndex(y0 + 1, th, wrapT) * tw;
    for (let ix = 0; ix < vxCount; ix++) {
      let r, g, b;
      if (interiorY && ix >= 1 && ix <= w) {
        const o = (ry0 + ix - 1) * 4;
        r = lut[data[o]] * f0; g = lut[data[o + 1]] * f1; b = lut[data[o + 2]] * f2;
      } else {
        const txf = xs[ix] * tw - 0.5, x0 = Math.floor(txf), wx1 = txf - x0, wx0 = 1 - wx1;
        const rx0 = texelIndex(x0, tw, wrapS), rx1 = texelIndex(x0 + 1, tw, wrapS);
        const o00 = (ry0 + rx0) * 4, o10 = (ry0 + rx1) * 4, o01 = (ry1 + rx0) * 4, o11 = (ry1 + rx1) * 4;
        const w00 = wx0 * wy0, w10 = wx1 * wy0, w01 = wx0 * wy1, w11 = wx1 * wy1;
        if (!skipAlpha) {
          const alpha = (data[o00 + 3] * w00 + data[o10 + 3] * w10 + data[o01 + 3] * w01 + data[o11 + 3] * w11) / 255;
          if (alpha < 0.99) throw new Error('Opaque paint tracing cannot process transparency');
        }
        r = (lut[data[o00]] * w00 + lut[data[o10]] * w10 + lut[data[o01]] * w01 + lut[data[o11]] * w11) * f0;
        g = (lut[data[o00 + 1]] * w00 + lut[data[o10 + 1]] * w10 + lut[data[o01 + 1]] * w01 + lut[data[o11 + 1]] * w11) * f1;
        b = (lut[data[o00 + 2]] * w00 + lut[data[o10 + 2]] * w10 + lut[data[o01 + 2]] * w01 + lut[data[o11 + 2]] * w11) * f2;
      }
      if (r < 0) r = 0; else if (r > 1) r = 1;
      if (g < 0) g = 0; else if (g > 1) g = 1;
      if (b < 0) b = 0; else if (b > 1) b = 1;
      const idx = rowNode + ix, o3 = idx * 3;
      nodeRgb[o3] = r; nodeRgb[o3 + 1] = g; nodeRgb[o3 + 2] = b;
      if (r === prevR && g === prevG && b === prevB) {
        nodeLab[o3] = prevL; nodeLab[o3 + 1] = prevA; nodeLab[o3 + 2] = prevBb;
        nodeLabel[idx] = prevBest;
      } else {
        linearRgbToLabOut(r, g, b, nodeLab, o3);
        const L = nodeLab[o3], A = nodeLab[o3 + 1], B = nodeLab[o3 + 2];
        let best = 0, cost = Infinity;
        for (let p = 0; p < palLen; p++) {
          const po = p * 3, dL = L - palFlat[po], dA = A - palFlat[po + 1], dB = B - palFlat[po + 2];
          const d = dL * dL + dA * dA + dB * dB;
          if (d < cost) { cost = d; best = p; }
        }
        prevR = r; prevG = g; prevB = b; prevL = L; prevA = A; prevBb = B; prevBest = best;
        nodeLabel[idx] = best;
      }
    }
  }

  // Canonical exact edge crossings (computed ONCE per shared grid edge!).
  const hCross = _bilHCross, vCross = _bilVCross;
  hCross.fill(-1, 0, vyCount * nx);
  for (let iy = 0; iy < vyCount; iy++) {
    const rowNode = iy * vxCount, rowEdge = iy * nx;
    for (let ix = 0; ix < nx; ix++) {
      const a = rowNode + ix, b = a + 1, la = nodeLabel[a], lb = nodeLabel[b];
      if (la === lb) continue;
      const oa = a * 3, ob = b * 3;
      const fa = marginPQ(nodeLab[oa], nodeLab[oa + 1], nodeLab[oa + 2], la, lb, palFlat);
      const fb = marginPQ(nodeLab[ob], nodeLab[ob + 1], nodeLab[ob + 2], la, lb, palFlat);
      const t = solveEdgeRoot(nodeRgb[oa], nodeRgb[oa + 1], nodeRgb[oa + 2], nodeRgb[ob], nodeRgb[ob + 1], nodeRgb[ob + 2], fa, fb, la, lb, palFlat);
      hCross[rowEdge + ix] = xs[ix] + (xs[ix + 1] - xs[ix]) * t;
    }
  }
  vCross.fill(-1, 0, ny * vxCount);
  for (let iy = 0; iy < ny; iy++) {
    const rowA = iy * vxCount, rowB = (iy + 1) * vxCount, rowEdge = iy * vxCount;
    for (let ix = 0; ix < vxCount; ix++) {
      const a = rowA + ix, b = rowB + ix, la = nodeLabel[a], lb = nodeLabel[b];
      if (la === lb) continue;
      const oa = a * 3, ob = b * 3;
      const fa = marginPQ(nodeLab[oa], nodeLab[oa + 1], nodeLab[oa + 2], la, lb, palFlat);
      const fb = marginPQ(nodeLab[ob], nodeLab[ob + 1], nodeLab[ob + 2], la, lb, palFlat);
      const t = solveEdgeRoot(nodeRgb[oa], nodeRgb[oa + 1], nodeRgb[oa + 2], nodeRgb[ob], nodeRgb[ob + 1], nodeRgb[ob + 2], fa, fb, la, lb, palFlat);
      vCross[rowEdge + ix] = ys[iy] + (ys[iy + 1] - ys[iy]) * t;
    }
  }

  const cellGrid = new Uint8Array(nx * ny);
  const mixedRegions = [];
  const P0 = [0, 0], P1 = [0, 0], P2 = [0, 0], P3 = [0, 0];
  const P = [P0, P1, P2, P3];
  const E0 = [0, 0], E1 = [0, 0], E2 = [0, 0], E3 = [0, 0];
  const E = [null, null, null, null];
  const L = [0, 0, 0, 0];
  const uniq = [0, 0, 0, 0];
  const cellChords = [];
  for (let cy = 0; cy < ny; cy++) {
    const y0 = ys[cy], y1 = ys[cy + 1], dy = y1 - y0;
    const row0 = cy * vxCount, row1 = (cy + 1) * vxCount, rowCell = cy * nx;
    for (let cx = 0; cx < nx; cx++) {
      const i0 = row0 + cx, i1 = i0 + 1, i2 = row1 + cx + 1, i3 = row1 + cx;
      const l0 = nodeLabel[i0], l1 = nodeLabel[i1], l2 = nodeLabel[i2], l3 = nodeLabel[i3];
      if (l0 === l1 && l1 === l2 && l2 === l3) { cellGrid[rowCell + cx] = l0; continue; }
      cellGrid[rowCell + cx] = 255;
      const x0 = xs[cx], x1 = xs[cx + 1], dx = x1 - x0, cellArea = dx * dy, cellMask = (1 << l0) | (1 << l1) | (1 << l2) | (1 << l3);
      cellChords.length = 0;
      P0[0] = x0; P0[1] = y0; P1[0] = x1; P1[1] = y0; P2[0] = x1; P2[1] = y1; P3[0] = x0; P3[1] = y1;
      L[0] = l0; L[1] = l1; L[2] = l2; L[3] = l3;
      if (l0 !== l1) { E0[0] = hCross[cy * nx + cx]; E0[1] = y0; E[0] = E0; } else E[0] = null;
      if (l1 !== l2) { E1[0] = x1; E1[1] = vCross[cy * vxCount + cx + 1]; E[1] = E1; } else E[1] = null;
      if (l2 !== l3) { E2[0] = hCross[(cy + 1) * nx + cx]; E2[1] = y1; E[2] = E2; } else E[2] = null;
      if (l3 !== l0) { E3[0] = x0; E3[1] = vCross[cy * vxCount + cx]; E[3] = E3; } else E[3] = null;

      let uLen = 1; uniq[0] = l0;
      if (l1 !== l0) uniq[uLen++] = l1;
      if (l2 !== l0 && l2 !== l1) uniq[uLen++] = l2;
      if (l3 !== l0 && l3 !== l1 && l3 !== l2) uniq[uLen++] = l3;

      if (uLen === 2) {
        const p = uniq[0], q = uniq[1];
        const m = (l0 === p ? 1 : 0) | (l1 === p ? 2 : 0) | (l2 === p ? 4 : 0) | (l3 === p ? 8 : 0);
        if (m === 5 || m === 10) {
          const lp = m === 5 ? p : q, lq = m === 5 ? q : p;
          const o0 = i0 * 3, o1 = i1 * 3, o2 = i2 * 3, o3 = i3 * 3;
          const A = marginPQ(nodeLab[o0], nodeLab[o0 + 1], nodeLab[o0 + 2], lp, lq, palFlat);
          const B = marginPQ(nodeLab[o1], nodeLab[o1 + 1], nodeLab[o1 + 2], lp, lq, palFlat);
          const D = marginPQ(nodeLab[o2], nodeLab[o2 + 1], nodeLab[o2 + 2], lp, lq, palFlat);
          const C = marginPQ(nodeLab[o3], nodeLab[o3 + 1], nodeLab[o3 + 2], lp, lq, palFlat);
          const denom = A - B - C + D;
          const us = denom > 1e-15 ? Math.max(0.05, Math.min(0.95, (A - C) / denom)) : 0.5;
          const vs = denom > 1e-15 ? Math.max(0.05, Math.min(0.95, (A - B) / denom)) : 0.5;
          const w00 = (1 - us) * (1 - vs), w10 = us * (1 - vs), w11 = us * vs, w01 = (1 - us) * vs;
          linearRgbToLabOut(
            nodeRgb[o0] * w00 + nodeRgb[o1] * w10 + nodeRgb[o2] * w11 + nodeRgb[o3] * w01,
            nodeRgb[o0 + 1] * w00 + nodeRgb[o1 + 1] * w10 + nodeRgb[o2 + 1] * w11 + nodeRgb[o3 + 1] * w01,
            nodeRgb[o0 + 2] * w00 + nodeRgb[o1 + 2] * w10 + nodeRgb[o2 + 2] * w11 + nodeRgb[o3 + 2] * w01,
            tmpLab, 0
          );
          let fTrue = marginPQ(tmpLab[0], tmpLab[1], tmpLab[2], lp, lq, palFlat);
          if (Math.abs(fTrue) < 1e-14) fTrue = denom > 1e-15 ? (A * D - B * C) / denom : 0;
          if (fTrue >= 0) {
            mixedRegions.push(makeConvexRegion([E[0], P[1], E[1]], lq, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
            mixedRegions.push(makeConvexRegion([E[2], P[3], E[3]], lq, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
            mixedRegions.push(makeConvexRegion([P[0], E[0], E[1], P[2], E[2], E[3]], lp, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
          } else {
            mixedRegions.push(makeConvexRegion([P[0], E[0], E[3]], lp, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
            mixedRegions.push(makeConvexRegion([E[1], P[2], E[2]], lp, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
            mixedRegions.push(makeConvexRegion([E[0], P[1], E[1], E[2], P[3], E[3]], lq, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
          }
        } else {
          const cntP = (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1);
          if (cntP === 1 || cntP === 3) {
            const iso = cntP === 1 ? p : q, maj = cntP === 1 ? q : p;
            const r = L[0] === iso ? 0 : L[1] === iso ? 1 : L[2] === iso ? 2 : 3;
            const r1 = (r + 1) & 3, r2 = (r + 2) & 3, r3 = (r + 3) & 3;
            mixedRegions.push(makeConvexRegion([P[r], E[r], E[r3]], iso, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
            mixedRegions.push(makeConvexRegion([E[r], P[r1], P[r2], P[r3], E[r3]], maj, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
          } else {
            const r = L[0] === L[1] ? 0 : L[1] === L[2] ? 1 : L[2] === L[3] ? 2 : 3;
            const r1 = (r + 1) & 3, r2 = (r + 2) & 3, r3 = (r + 3) & 3;
            mixedRegions.push(makeConvexRegion([P[r], P[r1], E[r1], E[r3]], L[r], cx, cy, x0, x1, y0, y1, cellChords, cellMask));
            mixedRegions.push(makeConvexRegion([E[r1], P[r2], P[r3], E[r3]], L[r2], cx, cy, x0, x1, y0, y1, cellChords, cellMask));
          }
        }
      } else {
        let uStar = 0.5, vStar = 0.5;
        if (uLen === 3) {
          const lp = uniq[0], lq = uniq[1], lr = uniq[2];
          const o0 = i0 * 3, o1 = i1 * 3, o2 = i2 * 3, o3 = i3 * 3;
          const a0 = marginPQ(nodeLab[o0], nodeLab[o0 + 1], nodeLab[o0 + 2], lp, lq, palFlat);
          const a1 = marginPQ(nodeLab[o1], nodeLab[o1 + 1], nodeLab[o1 + 2], lp, lq, palFlat);
          const a2 = marginPQ(nodeLab[o2], nodeLab[o2 + 1], nodeLab[o2 + 2], lp, lq, palFlat);
          const a3 = marginPQ(nodeLab[o3], nodeLab[o3 + 1], nodeLab[o3 + 2], lp, lq, palFlat);
          const b0 = marginPQ(nodeLab[o0], nodeLab[o0 + 1], nodeLab[o0 + 2], lq, lr, palFlat);
          const b1 = marginPQ(nodeLab[o1], nodeLab[o1 + 1], nodeLab[o1 + 2], lq, lr, palFlat);
          const b2 = marginPQ(nodeLab[o2], nodeLab[o2 + 1], nodeLab[o2 + 2], lq, lr, palFlat);
          const b3 = marginPQ(nodeLab[o3], nodeLab[o3 + 1], nodeLab[o3 + 2], lq, lr, palFlat);
          let u = 0.5, v = 0.5, valid = true;
          for (let it = 0; it < 4; it++) {
            const f1 = a0 * (1 - u) * (1 - v) + a1 * u * (1 - v) + a2 * u * v + a3 * (1 - u) * v;
            const f2 = b0 * (1 - u) * (1 - v) + b1 * u * (1 - v) + b2 * u * v + b3 * (1 - u) * v;
            if (Math.abs(f1) + Math.abs(f2) < 1e-12) break;
            const j11 = (a1 - a0) * (1 - v) + (a2 - a3) * v;
            const j12 = (a3 - a0) * (1 - u) + (a2 - a1) * u;
            const j21 = (b1 - b0) * (1 - v) + (b2 - b3) * v;
            const j22 = (b3 - b0) * (1 - u) + (b2 - b1) * u;
            const det = j11 * j22 - j12 * j21;
            if (Math.abs(det) < 1e-14) { valid = false; break; }
            u -= (f1 * j22 - f2 * j12) / det;
            v -= (j11 * f2 - j21 * f1) / det;
            if (!(u >= 0.08 && u <= 0.92 && v >= 0.08 && v <= 0.92)) { valid = false; break; }
          }
          if (valid && u >= 0.08 && u <= 0.92 && v >= 0.08 && v <= 0.92) { uStar = u; vStar = v; }
        }
        const Cpt = [x0 + dx * uStar, y0 + dy * vStar];
        let firstCross = 0;
        while (firstCross < 4 && !E[firstCross]) firstCross++;
        let r = firstCross;
        for (let step = 0; step < 4; ) {
          const arcPts = [Cpt, E[r]];
          let cur = (r + 1) & 3;
          const lbl = L[cur];
          arcPts.push(P[cur]);
          step++;
          while (!E[cur] && step < 4) {
            cur = (cur + 1) & 3;
            arcPts.push(P[cur]);
            step++;
          }
          arcPts.push(E[cur]);
          if (isStrictlyConvex(arcPts, cellArea)) {
            mixedRegions.push(makeConvexRegion(arcPts, lbl, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
          } else {
            for (let s = 1; s + 1 < arcPts.length; s++) {
              mixedRegions.push(makeConvexRegion([Cpt, arcPts[s], arcPts[s + 1]], lbl, cx, cy, x0, x1, y0, y1, cellChords, cellMask));
            }
          }
          r = cur;
        }
      }
    }
  }

  const rawRects = bestRectangles(cellGrid, nx, ny);
  const regions = new Array(rawRects.length + mixedRegions.length);
  const rows = Array.from({ length: ny }, () => []);
  for (let id = 0; id < rawRects.length; id++) {
    const r = rawRects[id];
    regions[id] = { poly: null, x0: xs[r.x0], x1: xs[r.x1], y0: ys[r.y0], y1: ys[r.y1], color: r.color, cx: -1, cy: -1 };
    for (let y = r.y0; y < r.y1; y++) rows[y].push(id);
  }
  for (let m = 0; m < mixedRegions.length; m++) {
    const id = rawRects.length + m, reg = mixedRegions[m];
    regions[id] = reg;
    rows[reg.cy].push(id);
  }
  for (let y = 0; y < ny; y++) rows[y].sort((a, b) => regions[a].x0 - regions[b].x0);
  return { mode: 'bilinear', w, h, nx, ny, xs, ys, grid: cellGrid, ...buildPrefixSums(cellGrid, nx, ny), regions, rows, stamp: new Int32Array(regions.length) };
}

const sameLinear = (a, b) => Math.abs(a[0] - b[0]) < 1e-12 && Math.abs(a[1] - b[1]) < 1e-12 && Math.abs(a[2] - b[2]) < 1e-12;

function clusterMarks(list) {
  const len = list.length;
  if (len <= 1) {
    if (len === 1) {
      if (Math.abs(list[0]) <= clusterTol) list[0] = 0;
      else if (Math.abs(list[0] - 1) <= clusterTol) list[0] = 1;
    }
    return;
  }
  // Fast path: 2 elements already sorted or trivial swap (huge % of boundary edges!)
  if (len === 2) {
    let a = list[0], b = list[1];
    if (a > b) { const t = a; a = b; b = t; }
    if (Math.abs(a) <= clusterTol) a = 0; else if (Math.abs(a - 1) <= clusterTol) a = 1;
    if (b - a > clusterTol) {
      list[0] = a; list[1] = Math.abs(b - 1) <= clusterTol ? 1 : b;
    } else {
      list[0] = Math.abs(b - 1) <= clusterTol ? 1 : a;
      list.length = 1;
    }
    return;
  }
  list.sort((a, b) => a - b);
  let n = 0, start = list[0];
  if (Math.abs(start) <= clusterTol) start = 0;
  else if (Math.abs(start - 1) <= clusterTol) start = 1;
  list[n++] = start;
  for (let i = 1; i < len; i++) {
    const v = list[i];
    if (v - start > clusterTol) {
      start = Math.abs(v - 1) <= clusterTol ? 1 : v;
      list[n++] = start;
    } else if (Math.abs(v - 1) <= clusterTol) {
      list[n - 1] = 1;
    }
  }
  list.length = n;
}

function snapToMark(list, val) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < val) lo = mid + 1; else hi = mid; }
  let best = val, bestD = clusterTol + 1e-14;
  if (lo < list.length) { const d = Math.abs(list[lo] - val); if (d < bestD) { bestD = d; best = list[lo]; } }
  if (lo > 0) { const d = Math.abs(list[lo - 1] - val); if (d < bestD) { bestD = d; best = list[lo - 1]; } }
  return best;
}

function firstGreater(list, lo) {
  let from = 0, to = list.length;
  while (from < to) { const mid = (from + to) >> 1; if (list[mid] > lo) to = mid; else from = mid + 1; }
  return from;
}

// 3-Tier Steiner-free polygon triangulator (H058 + H059 + H106).
const SQRT3_2 = 2 * Math.sqrt(3);
const DP_MAX = 24;
const dpMin = new Float64Array(DP_MAX * DP_MAX);
const dpSum = new Float64Array(DP_MAX * DP_MAX);
const dpSplit = new Int32Array(DP_MAX * DP_MAX);
const projX = new Float64Array(256);
const projY = new Float64Array(256);
const dpStack = new Int32Array(128);
const triScratch = new Int32Array(768);
const activeScratch = new Int32Array(256);

function triQuality2D(px, py, i, m, j, epsA) {
  const ax = px[m] - px[i], ay = py[m] - py[i];
  const bx = px[j] - px[i], by = py[j] - py[i];
  const a2 = ax * by - ay * bx;
  if (a2 <= epsA) return -1;
  const cx = px[j] - px[m], cy = py[j] - py[m];
  return (SQRT3_2 * a2) / (ax * ax + ay * ay + bx * bx + by * by + cx * cx + cy * cy + 1e-30);
}

function pointInTri2D(px, py, p, a, b, c, tol) {
  const x = px[p], y = py[p];
  const c1 = (px[b] - px[a]) * (y - py[a]) - (py[b] - py[a]) * (x - px[a]);
  if (c1 < -tol) return false;
  const c2 = (px[c] - px[b]) * (y - py[b]) - (py[c] - py[b]) * (x - px[b]);
  if (c2 < -tol) return false;
  const c3 = (px[a] - px[c]) * (y - py[c]) - (py[a] - py[c]) * (x - px[c]);
  return c3 >= -tol;
}

function lawsonFlip(px, py, tris, count, epsA) {
  if (count < 2) return;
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
          const q1 = triQuality2D(px, py, a, u, v, epsA);
          const q2 = triQuality2D(px, py, d, v, u, epsA);
          const n1 = triQuality2D(px, py, a, u, d, epsA);
          const n2 = triQuality2D(px, py, a, d, v, epsA);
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
}

function makeSnappedBaryVertex(b0, b1, b2, v0, v1, v2, shared, lo0, lo1, lo2, invStep, step) {
  const px = 0 + b0 * v0.p[0] + b1 * v1.p[0] + b2 * v2.p[0];
  const py = 0 + b0 * v0.p[1] + b1 * v1.p[1] + b2 * v2.p[1];
  const pz = 0 + b0 * v0.p[2] + b1 * v1.p[2] + b2 * v2.p[2];
  return {
    p: [Math.round((px - lo0) * invStep) * step + lo0, Math.round((py - lo1) * invStep) * step + lo1, Math.round((pz - lo2) * invStep) * step + lo2],
    uv: [0 + b0 * v0.uv[0] + b1 * v1.uv[0] + b2 * v2.uv[0], 0 + b0 * v0.uv[1] + b1 * v1.uv[1] + b2 * v2.uv[1]],
    linear: shared ? v0.linear : [
      0 + b0 * v0.linear[0] + b1 * v1.linear[0] + b2 * v2.linear[0],
      0 + b0 * v0.linear[1] + b1 * v1.linear[1] + b2 * v2.linear[1],
      0 + b0 * v0.linear[2] + b1 * v1.linear[2] + b2 * v2.linear[2]
    ]
  };
}

const samePos3 = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

function triangulatePolygon(made, ringBary, k, t, label, shared, lo0, lo1, lo2, invStep, step, output) {
  // Always remove exact duplicate consecutive snapped 3D positions (including k === 3!)
  // so no degenerate welded triangle can ever reach paint-adapter / 3MF export.
  if (k >= 2) {
    let w = 0;
    for (let i = 0; i < k; i++) {
      const p = made[i].p, prev = w > 0 ? made[w - 1].p : null;
      if (!prev || !samePos3(p, prev)) {
        made[w] = made[i];
        ringBary[w * 3] = ringBary[i * 3]; ringBary[w * 3 + 1] = ringBary[i * 3 + 1]; ringBary[w * 3 + 2] = ringBary[i * 3 + 2];
        w++;
      }
    }
    if (w > 1 && samePos3(made[0].p, made[w - 1].p)) w--;
    k = w;
  }
  if (k < 3) return;
  if (k === 3) {
    if (samePos3(made[0].p, made[1].p) || samePos3(made[1].p, made[2].p) || samePos3(made[0].p, made[2].p)) return;
    output.push({ v: [made[0], made[1], made[2]], group: t.group, material: t.material, paintLabel: label });
    return;
  }
  const [v0, v1, v2] = t.v;
  const ox = v0.p[0], oy = v0.p[1], oz = v0.p[2];
  const ux = v1.p[0] - ox, uy = v1.p[1] - oy, uz = v1.p[2] - oz;
  const ulen = Math.sqrt(ux * ux + uy * uy + uz * uz);
  let ok = false;
  if (ulen > 1e-18) {
    const invU = 1 / ulen, e1x = ux * invU, e1y = uy * invU, e1z = uz * invU;
    const wx = v2.p[0] - ox, wy = v2.p[1] - oy, wz = v2.p[2] - oz;
    const dot = wx * e1x + wy * e1y + wz * e1z;
    const vx = wx - dot * e1x, vy = wy - dot * e1y, vz = wz - dot * e1z;
    const vlen = Math.sqrt(vx * vx + vy * vy + vz * vz);
    if (vlen > 1e-18) {
      const invV = 1 / vlen, e2x = vx * invV, e2y = vy * invV, e2z = vz * invV;
      const px = k <= 256 ? projX : new Float64Array(k);
      const py = k <= 256 ? projY : new Float64Array(k);
      for (let i = 0; i < k; i++) {
        const p = made[i].p, dx = p[0] - ox, dy = p[1] - oy, dz = p[2] - oz;
        px[i] = dx * e1x + dy * e1y + dz * e1z;
        py[i] = dx * e2x + dy * e2y + dz * e2z;
      }
      let polyArea2 = 0;
      for (let i = 0; i < k; i++) {
        const j = i + 1 < k ? i + 1 : 0;
        polyArea2 += px[i] * py[j] - py[i] * px[j];
      }
      const minPolyA2 = Math.max(1e-30, 1e-14 * ulen * vlen);
      if (polyArea2 > minPolyA2) {
        const epsA = Math.max(minPolyA2, 1e-12 * polyArea2);
        const tris = k <= 256 ? triScratch : new Int32Array((k - 2) * 3);
        let triCount = 0;
        if (k === 4) {
          const a0 = triQuality2D(px, py, 0, 1, 2, epsA), a1 = triQuality2D(px, py, 0, 2, 3, epsA);
          const b0 = triQuality2D(px, py, 0, 1, 3, epsA), b1 = triQuality2D(px, py, 1, 2, 3, epsA);
          const mA = (a0 > 0 && a1 > 0) ? (a0 < a1 ? a0 : a1) : -1;
          const mB = (b0 > 0 && b1 > 0) ? (b0 < b1 ? b0 : b1) : -1;
          if (mA > 0 && (mA > mB + 1e-9 || (Math.abs(mA - mB) <= 1e-9 && a0 + a1 >= b0 + b1))) {
            tris[0] = 0; tris[1] = 1; tris[2] = 2; tris[3] = 0; tris[4] = 2; tris[5] = 3; triCount = 2;
          } else if (mB > 0) {
            tris[0] = 0; tris[1] = 1; tris[2] = 3; tris[3] = 1; tris[4] = 2; tris[5] = 3; triCount = 2;
          }
        } else if (k === 5) {
          let bestMin = -1, bestSum = -1, bestC = -1;
          for (let c = 0; c < 5; c++) {
            const c1 = (c + 1) % 5, c2 = (c + 2) % 5, c3 = (c + 3) % 5, c4 = (c + 4) % 5;
            const q0 = triQuality2D(px, py, c, c1, c2, epsA); if (q0 <= 0) continue;
            const q1 = triQuality2D(px, py, c, c2, c3, epsA); if (q1 <= 0) continue;
            const q2 = triQuality2D(px, py, c, c3, c4, epsA); if (q2 <= 0) continue;
            const mn = q0 < q1 ? (q0 < q2 ? q0 : q2) : (q1 < q2 ? q1 : q2);
            const sm = q0 + q1 + q2;
            if (mn > bestMin + 1e-9 || (Math.abs(mn - bestMin) <= 1e-9 && sm > bestSum)) { bestMin = mn; bestSum = sm; bestC = c; }
          }
          if (bestC >= 0) {
            const c = bestC, c1 = (c + 1) % 5, c2 = (c + 2) % 5, c3 = (c + 3) % 5, c4 = (c + 4) % 5;
            tris[0] = c; tris[1] = c1; tris[2] = c2;
            tris[3] = c; tris[4] = c2; tris[5] = c3;
            tris[6] = c; tris[7] = c3; tris[8] = c4;
            triCount = 3;
          }
        } else if (k <= DP_MAX) {
          for (let i = 0; i < k - 1; i++) {
            const idx = i * k + i + 1;
            dpMin[idx] = Infinity; dpSum[idx] = 0; dpSplit[idx] = -1;
          }
          for (let len = 2; len < k; len++) {
            for (let i = 0; i + len < k; i++) {
              const j = i + len, ij = i * k + j;
              let bestMin = -1, bestSum = -1, bestM = -1;
              for (let m = i + 1; m < j; m++) {
                const lMin = dpMin[i * k + m]; if (lMin <= 0) continue;
                const rMin = dpMin[m * k + j]; if (rMin <= 0) continue;
                const q = triQuality2D(px, py, i, m, j, epsA);
                if (q <= 0) continue;
                const cMin = q < lMin ? (q < rMin ? q : rMin) : (lMin < rMin ? lMin : rMin);
                const cSum = q + dpSum[i * k + m] + dpSum[m * k + j];
                if (cMin > bestMin + 1e-9 || (Math.abs(cMin - bestMin) <= 1e-9 && cSum > bestSum)) {
                  bestMin = cMin; bestSum = cSum; bestM = m;
                }
              }
              dpMin[ij] = bestMin; dpSum[ij] = bestSum; dpSplit[ij] = bestM;
            }
          }
          if (dpSplit[k - 1] >= 0) {
            let sp = 0;
            dpStack[sp++] = 0; dpStack[sp++] = k - 1;
            while (sp > 0) {
              const j = dpStack[--sp], i = dpStack[--sp], m = dpSplit[i * k + j];
              if (m < 0) { triCount = -1; break; }
              tris[triCount * 3] = i; tris[triCount * 3 + 1] = m; tris[triCount * 3 + 2] = j; triCount++;
              if (m - i > 1) { dpStack[sp++] = i; dpStack[sp++] = m; }
              if (j - m > 1) { dpStack[sp++] = m; dpStack[sp++] = j; }
            }
          }
        }
        if (triCount !== k - 2) {
          triCount = 0;
          const active = k <= 256 ? activeScratch : new Int32Array(k);
          for (let i = 0; i < k; i++) active[i] = i;
          let rem = k;
          const ptTol = 1e-12 * polyArea2;
          while (rem > 3) {
            let bestIdx = -1, bestQ = -1;
            for (let idx = 0; idx < rem; idx++) {
              const prev = active[(idx + rem - 1) % rem], curr = active[idx], next = active[(idx + 1) % rem];
              const q = triQuality2D(px, py, prev, curr, next, epsA);
              if (q <= bestQ) continue;
              let blocked = false;
              for (let o = 0; o < rem; o++) {
                const p = active[o];
                if (p === prev || p === curr || p === next) continue;
                if (pointInTri2D(px, py, p, prev, curr, next, ptTol)) { blocked = true; break; }
              }
              if (!blocked) { bestQ = q; bestIdx = idx; }
            }
            if (bestIdx < 0) break;
            const prev = active[(bestIdx + rem - 1) % rem], curr = active[bestIdx], next = active[(bestIdx + 1) % rem];
            tris[triCount * 3] = prev; tris[triCount * 3 + 1] = curr; tris[triCount * 3 + 2] = next; triCount++;
            for (let s = bestIdx; s < rem - 1; s++) active[s] = active[s + 1];
            rem--;
          }
          if (rem === 3) {
            const q = triQuality2D(px, py, active[0], active[1], active[2], epsA);
            if (q > 0) {
              tris[triCount * 3] = active[0]; tris[triCount * 3 + 1] = active[1]; tris[triCount * 3 + 2] = active[2]; triCount++;
            }
          }
          if (triCount === k - 2) lawsonFlip(px, py, tris, triCount, epsA);
        }
        if (triCount === k - 2) {
          let sumA2 = 0, valid = true;
          for (let i = 0; i < triCount; i++) {
            const a = tris[i * 3], b = tris[i * 3 + 1], c = tris[i * 3 + 2];
            if (samePos3(made[a].p, made[b].p) || samePos3(made[b].p, made[c].p) || samePos3(made[a].p, made[c].p)) { valid = false; break; }
            const a2 = (px[b] - px[a]) * (py[c] - py[a]) - (py[b] - py[a]) * (px[c] - px[a]);
            if (a2 <= minPolyA2) { valid = false; break; }
            sumA2 += a2;
          }
          if (valid && Math.abs(sumA2 - polyArea2) <= 1e-9 * polyArea2) {
            for (let i = 0; i < triCount; i++) {
              output.push({ v: [made[tris[i * 3]], made[tris[i * 3 + 1]], made[tris[i * 3 + 2]]], group: t.group, material: t.material, paintLabel: label });
            }
            ok = true;
          }
        }
      }
    }
  }
  if (!ok) {
    let cb0 = 0, cb1 = 0, cb2 = 0;
    const invK = 1 / k;
    for (let i = 0; i < k; i++) {
      cb0 += ringBary[i * 3] * invK; cb1 += ringBary[i * 3 + 1] * invK; cb2 += ringBary[i * 3 + 2] * invK;
    }
    const c = makeSnappedBaryVertex(cb0, cb1, cb2, v0, v1, v2, shared, lo0, lo1, lo2, invStep, step);
    for (let i = 0; i < k; i++) {
      const a = made[i], b = made[(i + 1) % k];
      if (samePos3(c.p, a.p) || samePos3(c.p, b.p) || samePos3(a.p, b.p)) continue;
      output.push({ v: [c, a, b], group: t.group, material: t.material, paintLabel: label });
    }
  }
}

function findCellIdx(coords, val, maxCell) {
  if (val <= coords[1]) return 0;
  if (val >= coords[maxCell]) return maxCell;
  let idx = Math.floor(val * maxCell + 0.5);
  if (idx < 0) idx = 0; else if (idx > maxCell) idx = maxCell;
  while (idx > 0 && val < coords[idx]) idx--;
  while (idx < maxCell && val >= coords[idx + 1]) idx++;
  return idx;
}

// Top-level hoisted vertex builders (eliminates 5 closure allocations per polygon!)
function makeCanonicalBoundaryVertex(t, iMin, iMax, rep, shared, lo0, lo1, lo2, invStep, step) {
  const vMin = t.v[iMin], vMax = t.v[iMax];
  let px, py, pz;
  if (rep === 0) { px = vMin.p[0]; py = vMin.p[1]; pz = vMin.p[2]; }
  else if (rep === 1) { px = vMax.p[0]; py = vMax.p[1]; pz = vMax.p[2]; }
  else {
    px = vMin.p[0] + (vMax.p[0] - vMin.p[0]) * rep;
    py = vMin.p[1] + (vMax.p[1] - vMin.p[1]) * rep;
    pz = vMin.p[2] + (vMax.p[2] - vMin.p[2]) * rep;
  }
  return {
    p: [Math.round((px - lo0) * invStep) * step + lo0, Math.round((py - lo1) * invStep) * step + lo1, Math.round((pz - lo2) * invStep) * step + lo2],
    uv: [vMin.uv[0] + (vMax.uv[0] - vMin.uv[0]) * rep, vMin.uv[1] + (vMax.uv[1] - vMin.uv[1]) * rep],
    linear: shared ? t.v[0].linear : [
      vMin.linear[0] + (vMax.linear[0] - vMin.linear[0]) * rep,
      vMin.linear[1] + (vMax.linear[1] - vMin.linear[1]) * rep,
      vMin.linear[2] + (vMax.linear[2] - vMin.linear[2]) * rep
    ]
  };
}

// Flat polygon vertex arena (stride 5: [qx, qy, b0, b1, b2]) pooled across calls!
let _polyArena = new Float64Array(65536 * 5);
let _ringBary = new Float64Array(256 * 3);
const _madeScratch = new Array(256);

// Stamp-indexed flat table for per-face Class-2 interior grid marks (O(1) L1 access, ZERO JS Map!)
const _intMarkStamp = new Int32Array(2056);
const _intMarkArr = new Array(2056);
let _intStampSeq = 0;

// Grow-only flat typed arrays for uniform triangles (zero per-face JS object or [0,1] array allocations!)
let _uCap = 0, _uFace, _uLbl, _uE0, _uE1, _uE2, _uFlags;
function ensureUniformBuf(need) {
  if (need > _uCap) {
    let cap = _uCap ? _uCap : 2048;
    while (cap < need) cap <<= 1;
    const grow = (old, Ctor) => { const n = new Ctor(cap); if (old) n.set(old); return n; };
    _uFace = grow(_uFace, Int32Array);
    _uLbl = grow(_uLbl, Uint8Array);
    _uE0 = grow(_uE0, Int32Array);
    _uE1 = grow(_uE1, Int32Array);
    _uE2 = grow(_uE2, Int32Array);
    _uFlags = grow(_uFlags, Uint8Array);
    _uCap = cap;
  }
}

export function traceTextureSurface(input, materials, palette, { resolution = 128, maxTriangles = PAINT_LIMITS.output, maxWork = 40000000, matOpaque = null } = {}) {
  if (!Number.isInteger(resolution) || resolution < 8 || resolution > 512) throw new Error('Trace resolution must be 8–512');
  const palLen = palette.length, palFlat = new Float64Array(palLen * 3);
  for (let i = 0; i < palLen; i++) {
    const p = palette[i];
    rgbToLabInto(p[0], p[1], p[2], palFlat, i * 3);
  }
  const caches = new Map(), groups = new Map(); let pixelBudget = 0;
  const IN = input.length;
  const uv = new Float64Array(IN * 6);
  // Simultaneously weld input vertices once (shared downstream with surfaceGraphShared!)
  const inputVIndex = new VertexIndex(IN);
  const inputGroupIds = new Map();
  const ids = new Int32Array(IN * 3);
  let lastGName, lastGId = -1;

  for (let f = 0; f < IN; f++) {
    const t = input[f], tv = t.v;
    if (t.group !== lastGName || lastGId < 0) {
      lastGName = t.group;
      lastGId = inputGroupIds.get(lastGName);
      if (lastGId === undefined) { lastGId = inputGroupIds.size; inputGroupIds.set(lastGName, lastGId); }
    }
    const f3 = f * 3;
    let p = tv[0].p; ids[f3] = inputVIndex.id(lastGId, p[0], p[1], p[2]);
    p = tv[1].p; ids[f3 + 1] = inputVIndex.id(lastGId, p[0], p[1], p[2]);
    p = tv[2].p; ids[f3 + 2] = inputVIndex.id(lastGId, p[0], p[1], p[2]);

    const tex = materials[t.material]?.texture; let eligible = false;
    if (tex) {
      const at = f * 6, m = tex.matrix, flip = tex.flipY; let within = true;
      for (let i = 0; i < 3; i++) {
        const u = tv[i].uv[0], wv = tv[i].uv[1];
        const qx = m[0] * u + m[3] * wv + m[6];
        const qy = flip ? 1 - (m[1] * u + m[4] * wv + m[7]) : (m[1] * u + m[4] * wv + m[7]);
        uv[at + i * 2] = qx; uv[at + i * 2 + 1] = qy;
        if (!(qx >= -eps && qx <= 1 + eps && qy >= -eps && qy <= 1 + eps)) within = false;
      }
      const uvArea = Math.abs((uv[at + 2] - uv[at]) * (uv[at + 5] - uv[at + 1]) - (uv[at + 3] - uv[at + 1]) * (uv[at + 4] - uv[at]));
      eligible = uvArea > 1e-14 && sameLinear(tv[1].linear, tv[0].linear) && sameLinear(tv[2].linear, tv[0].linear) && within;
    }
    groups.set(t.group, (groups.get(t.group) ?? true) && eligible);
  }

  const polys = [], fallback = [], fallbackFaces = [];
  let traced = 0, regions = 0, work = 0, arenaPos = 0, uCount = 0;
  const boundary = new EdgeIndex(IN * 2), boundaryMarks = [];
  const allIntMarks = [], allChordMarks = [];
  const faceChordMap = new Map(), faceOverflowIntMap = new Map();
  let curFaceStamp = 0;

  function edgeFromBuf(face, buf, ia, ib, w, h, reg) {
    const ab0 = buf[ia + 2], ab1 = buf[ia + 3], ab2 = buf[ia + 4];
    const bb0 = buf[ib + 2], bb1 = buf[ib + 3], bb2 = buf[ib + 4];
    const zero = Math.abs(ab0) < eps && Math.abs(bb0) < eps ? 0 : Math.abs(ab1) < eps && Math.abs(bb1) < eps ? 1 : Math.abs(ab2) < eps && Math.abs(bb2) < eps ? 2 : -1;
    if (zero >= 0) {
      const i = (zero + 1) % 3, j = (zero + 2) % 3, idI = ids[face * 3 + i], idJ = ids[face * 3 + j], forward = idI < idJ;
      const id = boundary.id(idI, idJ);
      const aVal = forward ? buf[ia + 2 + j] : buf[ia + 2 + i];
      const bVal = forward ? buf[ib + 2 + j] : buf[ib + 2 + i];
      let marks = boundaryMarks[id]; if (!marks) boundaryMarks[id] = marks = [];
      return { kind: 1, marks, a: aVal, b: bVal, iMin: forward ? i : j, iMax: forward ? j : i };
    }
    const ax = buf[ia], ay = buf[ia + 1], bx = buf[ib], by = buf[ib + 1];
    if (Math.abs(ax - bx) < eps) {
      const idx2 = Math.round(ax * (w * 2)), lineVal = idx2 / (w * 2);
      if (Math.abs(ax - lineVal) < eps && Math.abs(bx - lineVal) < eps && idx2 >= 0 && idx2 <= w * 2) {
        let marks;
        if (idx2 <= 1024) {
          if (_intMarkStamp[idx2] !== curFaceStamp) {
            _intMarkStamp[idx2] = curFaceStamp;
            marks = [];
            _intMarkArr[idx2] = marks;
            allIntMarks.push(marks);
          } else {
            marks = _intMarkArr[idx2];
          }
        } else {
          const oKey = idx2 * 2;
          marks = faceOverflowIntMap.get(oKey);
          if (!marks) { marks = []; faceOverflowIntMap.set(oKey, marks); allIntMarks.push(marks); }
        }
        return { kind: 2, axis: 0, lineVal, marks, a: ay, b: by };
      }
    }
    if (Math.abs(ay - by) < eps) {
      const idx2 = Math.round(ay * (h * 2)), lineVal = idx2 / (h * 2);
      if (Math.abs(ay - lineVal) < eps && Math.abs(by - lineVal) < eps && idx2 >= 0 && idx2 <= h * 2) {
        let marks;
        if (idx2 <= 1024) {
          const slot = 1028 + idx2;
          if (_intMarkStamp[slot] !== curFaceStamp) {
            _intMarkStamp[slot] = curFaceStamp;
            marks = [];
            _intMarkArr[slot] = marks;
            allIntMarks.push(marks);
          } else {
            marks = _intMarkArr[slot];
          }
        } else {
          const oKey = idx2 * 2 + 1;
          marks = faceOverflowIntMap.get(oKey);
          if (!marks) { marks = []; faceOverflowIntMap.set(oKey, marks); allIntMarks.push(marks); }
        }
        return { kind: 2, axis: 1, lineVal, marks, a: ax, b: bx };
      }
    }
    if (reg && reg.poly) {
      let bestEdge = null, bestErr = 1e-8;
      for (let s = 0; s < reg.n; s++) {
        const pe = reg.poly[s];
        if (pe.axis >= 0) continue;
        const da = Math.abs((ax - pe.ax) * pe.nx + (ay - pe.ay) * pe.ny);
        const db = Math.abs((bx - pe.ax) * pe.nx + (by - pe.ay) * pe.ny);
        const err = da > db ? da : db;
        if (err < bestErr) { bestErr = err; bestEdge = pe; }
      }
      if (bestEdge && bestEdge.clen2 > 1e-24) {
        const key = (reg.cy * (w + 4) + reg.cx) * 16 + bestEdge.chordSlot;
        let marks = faceChordMap.get(key);
        if (!marks) { marks = []; faceChordMap.set(key, marks); allChordMarks.push(marks); }
        const ta = ((ax - bestEdge.cx0) * bestEdge.cdx + (ay - bestEdge.cy0) * bestEdge.cdy) / bestEdge.clen2;
        const tb = ((bx - bestEdge.cx0) * bestEdge.cdx + (by - bestEdge.cy0) * bestEdge.cdy) / bestEdge.clen2;
        return { kind: 3, marks, a: ta, b: tb, cx0: bestEdge.cx0, cy0: bestEdge.cy0, cdx: bestEdge.cdx, cdy: bestEdge.cdy };
      }
    }
    return { kind: 3, marks: [], a: 0, b: 1 };
  }

  let lastMaterial = -1, lastLinear = null, cache = null;
  let lastEligGroup, lastEligVal = false;
  for (let face = 0; face < IN; face++) {
    const t = input[face];
    if (t.group !== lastEligGroup) { lastEligGroup = t.group; lastEligVal = groups.get(t.group); }
    if (!lastEligVal) { fallback.push(t); fallbackFaces.push(face); continue; }
    const mat = materials[t.material], tex = mat.texture, at = face * 6;
    const q0x = uv[at], q0y = uv[at + 1], q1x = uv[at + 2], q1y = uv[at + 3], q2x = uv[at + 4], q2y = uv[at + 5];
    const determinant = (q1x - q0x) * (q2y - q0y) - (q1y - q0y) * (q2x - q0x);
    if (Math.abs(determinant) < 1e-14) { fallback.push(t); fallbackFaces.push(face); continue; }
    const linear = t.v[0].linear;
    if (t.material !== lastMaterial || !lastLinear || linear[0] !== lastLinear[0] || linear[1] !== lastLinear[1] || linear[2] !== lastLinear[2]) {
      const key = `${t.material}|${linear[0]},${linear[1]},${linear[2]}`; cache = caches.get(key);
      if (!cache) {
        const w = Math.min(resolution, tex.width), h = Math.max(1, Math.round(tex.height * w / tex.width));
        if ((pixelBudget += w * h) > 1048576) throw new Error('Contour raster budget exceeded; lower detail');
        const skipAlpha = matOpaque ? matOpaque[t.material] === 1 : false;
        cache = tex.nearest
          ? buildNearestCache(tex, mat, linear, palFlat, palLen, w, h, skipAlpha)
          : buildBilinearCache(tex, mat, linear, palFlat, palLen, w, h, skipAlpha);
        caches.set(key, cache); regions += cache.regions.length;
      }
      lastMaterial = t.material; lastLinear = linear;
    }
    const { w, h, nx, ny, regions: regs, rows, stamp } = cache;
    const triMinU = q0x < q1x ? (q0x < q2x ? q0x : q2x) : (q1x < q2x ? q1x : q2x);
    const triMaxU = q0x > q1x ? (q0x > q2x ? q0x : q2x) : (q1x > q2x ? q1x : q2x);
    const triMinV = q0y < q1y ? (q0y < q2y ? q0y : q2y) : (q1y < q2y ? q1y : q2y);
    const triMaxV = q0y > q1y ? (q0y > q2y ? q0y : q2y) : (q1y > q2y ? q1y : q2y);

    let ix0, ix1, iy0, iy1;
    if (cache.mode === 'nearest') {
      ix0 = Math.max(0, Math.min(nx - 1, Math.floor(triMinU * w)));
      ix1 = Math.max(ix0, Math.min(nx - 1, Math.ceil(triMaxU * w - 1e-12) - 1));
      iy0 = Math.max(0, Math.min(ny - 1, Math.floor(triMinV * h)));
      iy1 = Math.max(iy0, Math.min(ny - 1, Math.ceil(triMaxV * h - 1e-12) - 1));
    } else {
      ix0 = findCellIdx(cache.xs, triMinU, nx - 1);
      ix1 = findCellIdx(cache.xs, triMaxU - 1e-12, nx - 1);
      if (ix1 < ix0) ix1 = ix0;
      iy0 = findCellIdx(cache.ys, triMinV, ny - 1);
      iy1 = findCellIdx(cache.ys, triMaxV - 1e-12, ny - 1);
      if (iy1 < iy0) iy1 = iy0;
    }

    // O(1) uniform-AABB zero-allocation fast path (flat typed arrays, NO boundaryMarks[e] array created!)
    const uniformLabel = boxUniform(cache, ix0, ix1, iy0, iy1);
    if (uniformLabel >= 0) {
      if (polys.length + uCount >= maxTriangles) throw new Error('Contour output budget exceeded; lower detail');
      ensureUniformBuf(uCount + 1);
      const f3 = face * 3;
      const id0 = ids[f3], id1 = ids[f3 + 1], id2 = ids[f3 + 2];
      _uFace[uCount] = face;
      _uLbl[uCount] = uniformLabel;
      _uE0[uCount] = boundary.id(id0, id1);
      _uE1[uCount] = boundary.id(id1, id2);
      _uE2[uCount] = boundary.id(id2, id0);
      _uFlags[uCount] = (id0 < id1 ? 1 : 0) | (id1 < id2 ? 2 : 0) | (id2 < id0 ? 4 : 0);
      uCount++;
      traced++;
      continue;
    }

    // Advance per-face stamp for Class-2 interior marks & reset tiny per-face maps
    if (++_intStampSeq >= 2147483600) { _intMarkStamp.fill(0); _intStampSeq = 1; }
    curFaceStamp = _intStampSeq;
    if (faceChordMap.size) faceChordMap.clear();
    if (faceOverflowIntMap.size) faceOverflowIntMap.clear();

    const ori = determinant > 0 ? 1 : -1;
    const invDet = 1 / determinant;
    const n0x = ori * -(q1y - q0y), n0y = ori * (q1x - q0x), d0 = n0x * q0x + n0y * q0y;
    const n1x = ori * -(q2y - q1y), n1y = ori * (q2x - q1x), d1 = n1x * q1x + n1y * q1y;
    const n2x = ori * -(q0y - q2y), n2y = ori * (q0x - q2x), d2 = n2x * q2x + n2y * q2y;
    const sTol0 = 1e-12 * Math.sqrt(n0x * n0x + n0y * n0y);
    const sTol1 = 1e-12 * Math.sqrt(n1x * n1x + n1y * n1y);
    const sTol2 = 1e-12 * Math.sqrt(n2x * n2x + n2y * n2y);
    const isNearMode = cache.mode === 'nearest', invH = 1 / h;
    const dq1x = q1x - q0x, dq1y = q1y - q0y, dq2x = q2x - q0x, dq2y = q2y - q0y;
    const e01dy = q1y - q0y, e12dy = q2y - q1y, e20dy = q0y - q2y;

    for (let y = iy0; y <= iy1; y++) {
      const rowY0 = isNearMode ? y * invH : cache.ys[y];
      const rowY1 = isNearMode ? (y + 1) * invH : cache.ys[y + 1];
      let slabMin = triMaxU, slabMax = triMinU;
      if (q0y >= rowY0 - 1e-12 && q0y <= rowY1 + 1e-12) { if (q0x < slabMin) slabMin = q0x; if (q0x > slabMax) slabMax = q0x; }
      if (q1y >= rowY0 - 1e-12 && q1y <= rowY1 + 1e-12) { if (q1x < slabMin) slabMin = q1x; if (q1x > slabMax) slabMax = q1x; }
      if (q2y >= rowY0 - 1e-12 && q2y <= rowY1 + 1e-12) { if (q2x < slabMin) slabMin = q2x; if (q2x > slabMax) slabMax = q2x; }
      if (Math.abs(e01dy) >= 1e-15) {
        const inv = 1 / e01dy;
        const t0 = (rowY0 - q0y) * inv; if (t0 >= -1e-12 && t0 <= 1 + 1e-12) { const x = q0x + dq1x * t0; if (x < slabMin) slabMin = x; if (x > slabMax) slabMax = x; }
        const t1 = (rowY1 - q0y) * inv; if (t1 >= -1e-12 && t1 <= 1 + 1e-12) { const x = q0x + dq1x * t1; if (x < slabMin) slabMin = x; if (x > slabMax) slabMax = x; }
      }
      if (Math.abs(e12dy) >= 1e-15) {
        const inv = 1 / e12dy, dx12 = q2x - q1x;
        const t0 = (rowY0 - q1y) * inv; if (t0 >= -1e-12 && t0 <= 1 + 1e-12) { const x = q1x + dx12 * t0; if (x < slabMin) slabMin = x; if (x > slabMax) slabMax = x; }
        const t1 = (rowY1 - q1y) * inv; if (t1 >= -1e-12 && t1 <= 1 + 1e-12) { const x = q1x + dx12 * t1; if (x < slabMin) slabMin = x; if (x > slabMax) slabMax = x; }
      }
      if (Math.abs(e20dy) >= 1e-15) {
        const inv = 1 / e20dy, dx20 = q0x - q2x;
        const t0 = (rowY0 - q2y) * inv; if (t0 >= -1e-12 && t0 <= 1 + 1e-12) { const x = q2x + dx20 * t0; if (x < slabMin) slabMin = x; if (x > slabMax) slabMax = x; }
        const t1 = (rowY1 - q2y) * inv; if (t1 >= -1e-12 && t1 <= 1 + 1e-12) { const x = q2x + dx20 * t1; if (x < slabMin) slabMin = x; if (x > slabMax) slabMax = x; }
      }
      if (slabMin > slabMax) { slabMin = triMinU; slabMax = triMaxU; }

      const row = rows[y];
      let from = 0, to = row.length;
      while (from < to) { const mid = (from + to) >> 1; if (regs[row[mid]].x1 >= slabMin - 1e-12) to = mid; else from = mid + 1; }
      for (let k = from; k < row.length; k++) {
        const id = row[k], r = regs[id];
        if (r.x0 > slabMax + 1e-12) break;
        if (++work > maxWork) throw new Error('Contour intersection budget exceeded; lower detail');
        if (stamp[id] === face + 1) continue; stamp[id] = face + 1;
        if (triMaxU <= r.x0 + 1e-12 || triMinU >= r.x1 - 1e-12 || triMaxV <= r.y0 + 1e-12 || triMinV >= r.y1 - 1e-12) continue;

        if ((n0x >= 0 ? r.x1 : r.x0) * n0x + (n0y >= 0 ? r.y1 : r.y0) * n0y < d0 - sTol0) continue;
        if ((n1x >= 0 ? r.x1 : r.x0) * n1x + (n1y >= 0 ? r.y1 : r.y0) * n1y < d1 - sTol1) continue;
        if ((n2x >= 0 ? r.x1 : r.x0) * n2x + (n2y >= 0 ? r.y1 : r.y0) * n2y < d2 - sTol2) continue;

        const strictlyInside =
          (n0x >= 0 ? r.x0 : r.x1) * n0x + (n0y >= 0 ? r.y0 : r.y1) * n0y > d0 + sTol0 &&
          (n1x >= 0 ? r.x0 : r.x1) * n1x + (n1y >= 0 ? r.y0 : r.y1) * n1y > d1 + sTol1 &&
          (n2x >= 0 ? r.x0 : r.x1) * n2x + (n2y >= 0 ? r.y0 : r.y1) * n2y > d2 + sTol2;

        let cur = clipBufA, nxt = clipBufB, n = 0;
        if (strictlyInside) {
          if (!r.poly) {
            n = 4;
            const rx0 = r.x0, rx1 = r.x1, ry0 = r.y0, ry1 = r.y1;
            const xA = rx0, yA = ry0;
            const xB = ori > 0 ? rx1 : rx0, yB = ori > 0 ? ry0 : ry1;
            const xC = rx1, yC = ry1;
            const xD = ori > 0 ? rx0 : rx1, yD = ori > 0 ? ry1 : ry0;
            let dx = xA - q0x, dy = yA - q0y, b1 = (dx * dq2y - dy * dq2x) * invDet, b2 = (dq1x * dy - dq1y * dx) * invDet;
            cur[0] = xA; cur[1] = yA; cur[2] = 1 - b1 - b2; cur[3] = b1; cur[4] = b2;
            dx = xB - q0x; dy = yB - q0y; b1 = (dx * dq2y - dy * dq2x) * invDet; b2 = (dq1x * dy - dq1y * dx) * invDet;
            cur[5] = xB; cur[6] = yB; cur[7] = 1 - b1 - b2; cur[8] = b1; cur[9] = b2;
            dx = xC - q0x; dy = yC - q0y; b1 = (dx * dq2y - dy * dq2x) * invDet; b2 = (dq1x * dy - dq1y * dx) * invDet;
            cur[10] = xC; cur[11] = yC; cur[12] = 1 - b1 - b2; cur[13] = b1; cur[14] = b2;
            dx = xD - q0x; dy = yD - q0y; b1 = (dx * dq2y - dy * dq2x) * invDet; b2 = (dq1x * dy - dq1y * dx) * invDet;
            cur[15] = xD; cur[16] = yD; cur[17] = 1 - b1 - b2; cur[18] = b1; cur[19] = b2;
          } else {
            const pe = r.poly, pn = r.n;
            n = pn;
            for (let i = 0; i < pn; i++) {
              const idx = ori > 0 ? i : (pn - 1 - i);
              const qx = pe[idx].ax, qy = pe[idx].ay, dx = qx - q0x, dy = qy - q0y;
              const b1 = (dx * dq2y - dy * dq2x) * invDet;
              const b2 = (dq1x * dy - dq1y * dx) * invDet;
              const o = i * 5;
              cur[o] = qx; cur[o + 1] = qy; cur[o + 2] = 1 - b1 - b2; cur[o + 3] = b1; cur[o + 4] = b2;
            }
          }
        } else {
          n = 3;
          cur[0] = q0x; cur[1] = q0y; cur[2] = 1; cur[3] = 0; cur[4] = 0;
          cur[5] = q1x; cur[6] = q1y; cur[7] = 0; cur[8] = 1; cur[9] = 0;
          cur[10] = q2x; cur[11] = q2y; cur[12] = 0; cur[13] = 0; cur[14] = 1;

          if (!r.poly) {
            if (triMinU < r.x0 - 1e-12) { n = clipAxisBuf(cur, n, nxt, 0, r.x0, 1); if (n < 3) continue; const tmp = cur; cur = nxt; nxt = tmp; }
            if (triMaxU > r.x1 + 1e-12) { n = clipAxisBuf(cur, n, nxt, 0, r.x1, -1); if (n < 3) continue; const tmp = cur; cur = nxt; nxt = tmp; }
            if (triMinV < r.y0 - 1e-12) { n = clipAxisBuf(cur, n, nxt, 1, r.y0, 1); if (n < 3) continue; const tmp = cur; cur = nxt; nxt = tmp; }
            if (triMaxV > r.y1 + 1e-12) { n = clipAxisBuf(cur, n, nxt, 1, r.y1, -1); if (n < 3) continue; const tmp = cur; cur = nxt; nxt = tmp; }
          } else {
            const pe = r.poly, pn = r.n;
            for (let s = 0; s < pn; s++) {
              const e = pe[s];
              n = e.axis >= 0
                ? clipAxisBuf(cur, n, nxt, e.axis, e.bound, e.sign)
                : clipLineBuf(cur, n, nxt, e.ax, e.ay, e.nx, e.ny);
              if (n < 3) break;
              const tmp = cur; cur = nxt; nxt = tmp;
            }
            if (n < 3) continue;
          }
        }

        let signed = 0;
        for (let i = 0; i < n; i++) {
          const ia = i * 5, ib = (i + 1 < n ? i + 1 : 0) * 5;
          signed += cur[ia] * cur[ib + 1] - cur[ia + 1] * cur[ib];
        }
        if (Math.abs(signed) < 1e-16) continue;
        if (polys.length + uCount >= maxTriangles) throw new Error('Contour output budget exceeded; lower detail');

        const need = arenaPos + n * 5;
        if (need > _polyArena.length) {
          let cap = _polyArena.length * 2;
          while (cap < need) cap *= 2;
          const grown = new Float64Array(cap);
          grown.set(_polyArena.subarray(0, arenaPos));
          _polyArena = grown;
        }
        const vOff = arenaPos;
        for (let i = 0; i < n * 5; i++) _polyArena[vOff + i] = cur[i];
        arenaPos = need;

        const edges = new Array(n);
        for (let i = 0; i < n; i++) {
          const e = edgeFromBuf(face, cur, i * 5, (i + 1 < n ? i + 1 : 0) * 5, w, h, r);
          e.marks.push(e.a, e.b);
          edges[i] = e;
        }
        polys.push({ face, t, vOff, vLen: n, edges, label: r.color, isMixed: r.poly ? r.cellMask : 0 });
      }
    }
    traced++;
  }

  for (let i = 0; i < boundaryMarks.length; i++) if (boundaryMarks[i]) clusterMarks(boundaryMarks[i]);
  for (let i = 0; i < allIntMarks.length; i++) clusterMarks(allIntMarks[i]);
  for (let i = 0; i < allChordMarks.length; i++) clusterMarks(allChordMarks[i]);

  let lo0 = Infinity, lo1 = Infinity, lo2 = Infinity, hi0 = -Infinity, hi1 = -Infinity, hi2 = -Infinity;
  for (let f = 0; f < IN; f++) {
    const tv = input[f].v;
    for (let i = 0; i < 3; i++) {
      const p = tv[i].p, x = p[0], y = p[1], z = p[2];
      if (x < lo0) lo0 = x; if (x > hi0) hi0 = x;
      if (y < lo1) lo1 = y; if (y > hi1) hi1 = y;
      if (z < lo2) lo2 = z; if (z > hi2) hi2 = z;
    }
  }
  const step = Math.max(hi0 - lo0, hi1 - lo1, hi2 - lo2, 1e-6) * 1e-12;
  const invStep = 1 / step;

  const output = [], sourceFaces = [], mixedFlags = [];
  const arena = _polyArena;
  const made = _madeScratch;
  let ringBary = _ringBary;

  const snapPos = new Array(inputVIndex.count);
  // 1. Emit all uniform triangles (cached snapped input positions + zero-alloc fast path when no T-junction splits!)
  for (let ui = 0; ui < uCount; ui++) {
    const face = _uFace[ui], label = _uLbl[ui], t = input[face];
    const [v0, v1, v2] = t.v;
    const m0 = boundaryMarks[_uE0[ui]], m1 = boundaryMarks[_uE1[ui]], m2 = boundaryMarks[_uE2[ui]];
    const split0 = m0 && m0.length > 2, split1 = m1 && m1.length > 2, split2 = m2 && m2.length > 2;
    if (!split0 && !split1 && !split2) {
      const f3 = face * 3, id0 = ids[f3], id1 = ids[f3 + 1], id2 = ids[f3 + 2];
      let p0 = snapPos[id0];
      if (!p0) snapPos[id0] = p0 = [Math.round((v0.p[0] - lo0) * invStep) * step + lo0, Math.round((v0.p[1] - lo1) * invStep) * step + lo1, Math.round((v0.p[2] - lo2) * invStep) * step + lo2];
      let p1 = snapPos[id1];
      if (!p1) snapPos[id1] = p1 = [Math.round((v1.p[0] - lo0) * invStep) * step + lo0, Math.round((v1.p[1] - lo1) * invStep) * step + lo1, Math.round((v1.p[2] - lo2) * invStep) * step + lo2];
      let p2 = snapPos[id2];
      if (!p2) snapPos[id2] = p2 = [Math.round((v2.p[0] - lo0) * invStep) * step + lo0, Math.round((v2.p[1] - lo1) * invStep) * step + lo1, Math.round((v2.p[2] - lo2) * invStep) * step + lo2];
      output.push({ v: [{ p: p0, uv: v0.uv, linear: v0.linear }, { p: p1, uv: v1.uv, linear: v1.linear }, { p: p2, uv: v2.uv, linear: v2.linear }], group: t.group, material: t.material, paintLabel: label });
      sourceFaces.push(face);
      mixedFlags.push(0);
      if (output.length + fallback.length > maxTriangles) throw new Error(`Conforming paint mesh exceeds ${maxTriangles.toLocaleString('en-US')} triangles; lower detail`);
      continue;
    }
    const shared = v0.linear[0] === v1.linear[0] && v0.linear[0] === v2.linear[0] && v0.linear[1] === v1.linear[1] && v0.linear[1] === v2.linear[1] && v0.linear[2] === v1.linear[2] && v0.linear[2] === v2.linear[2];
    const fl = _uFlags[ui];
    let cnt = 0;
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      const marks = i === 0 ? m0 : i === 1 ? m1 : m2;
      const fwd = ((fl >> i) & 1) !== 0;
      const iMin = fwd ? i : j, iMax = fwd ? j : i;
      const repA = fwd ? 0 : 1, repB = fwd ? 1 : 0;
      const mLen = marks ? marks.length : 0;
      if ((cnt + mLen + 2) * 3 > ringBary.length) {
        const grown = new Float64Array(Math.max(ringBary.length * 2, (cnt + mLen + 8) * 3)); grown.set(ringBary); ringBary = _ringBary = grown;
      }
      ringBary[cnt * 3] = i === 0 ? 1 : 0; ringBary[cnt * 3 + 1] = i === 1 ? 1 : 0; ringBary[cnt * 3 + 2] = i === 2 ? 1 : 0;
      made[cnt++] = makeCanonicalBoundaryVertex(t, iMin, iMax, repA, shared, lo0, lo1, lo2, invStep, step);
      if (mLen > 2) {
        const from = firstGreater(marks, 1e-14);
        let to = from; while (to < mLen && marks[to] < 1 - 1e-14) to++;
        const down = repB < repA;
        for (let k = down ? to - 1 : from; down ? k >= from : k < to; k += down ? -1 : 1) {
          const mk = marks[k], f = down ? (1 - mk) : mk;
          const o3 = cnt * 3;
          ringBary[o3] = (i === 0 ? 1 - f : 0) + (j === 0 ? f : 0);
          ringBary[o3 + 1] = (i === 1 ? 1 - f : 0) + (j === 1 ? f : 0);
          ringBary[o3 + 2] = (i === 2 ? 1 - f : 0) + (j === 2 ? f : 0);
          made[cnt++] = makeCanonicalBoundaryVertex(t, iMin, iMax, mk, shared, lo0, lo1, lo2, invStep, step);
        }
      }
    }
    const beforeLen = output.length;
    triangulatePolygon(made, ringBary, cnt, t, label, shared, lo0, lo1, lo2, invStep, step, output);
    for (let ti = beforeLen; ti < output.length; ti++) { sourceFaces.push(face); mixedFlags.push(0); }
    if (output.length + fallback.length > maxTriangles) throw new Error(`Conforming paint mesh exceeds ${maxTriangles.toLocaleString('en-US')} triangles; lower detail`);
  }

  // 2. Emit all clipped polygons
  for (let pi = 0; pi < polys.length; pi++) {
    const item = polys[pi];
    const { face, t, vOff, vLen: pn, edges, label, isMixed } = item;
    const [v0, v1, v2] = t.v;
    const shared = v0.linear[0] === v1.linear[0] && v0.linear[0] === v2.linear[0] && v0.linear[1] === v1.linear[1] && v0.linear[1] === v2.linear[1] && v0.linear[2] === v1.linear[2] && v0.linear[2] === v2.linear[2];
    const at = face * 6, q0x = uv[at], q0y = uv[at + 1], q1x = uv[at + 2], q1y = uv[at + 3], q2x = uv[at + 4], q2y = uv[at + 5];
    const dq1x = q1x - q0x, dq1y = q1y - q0y, dq2x = q2x - q0x, dq2y = q2y - q0y;
    const invDet = 1 / (dq1x * dq2y - dq1y * dq2x);

    let cnt = 0;
    for (let i = 0; i < pn; i++) {
      const ao = vOff + i * 5, bo = vOff + ((i + 1 < pn ? i + 1 : 0) * 5);
      const e = edges[i], prevE = edges[(i + pn - 1) % pn];
      const marks = e.marks, pMarks = prevE.marks;
      const repA = marks.length ? snapToMark(marks, e.a) : e.a;
      const repB = marks.length ? snapToMark(marks, e.b) : e.b;
      const prevRepB = pMarks.length ? snapToMark(pMarks, prevE.b) : prevE.b;

      if ((cnt + marks.length + 4) * 3 > ringBary.length) {
        const grown = new Float64Array(Math.max(ringBary.length * 2, (cnt + marks.length + 8) * 3));
        grown.set(ringBary); ringBary = _ringBary = grown;
      }

      if (e.kind === 1) {
        const o3 = cnt * 3;
        ringBary[o3] = arena[ao + 2]; ringBary[o3 + 1] = arena[ao + 3]; ringBary[o3 + 2] = arena[ao + 4];
        made[cnt++] = makeCanonicalBoundaryVertex(t, e.iMin, e.iMax, repA, shared, lo0, lo1, lo2, invStep, step);
      } else if (prevE.kind === 1) {
        const o3 = cnt * 3;
        ringBary[o3] = arena[ao + 2]; ringBary[o3 + 1] = arena[ao + 3]; ringBary[o3 + 2] = arena[ao + 4];
        made[cnt++] = makeCanonicalBoundaryVertex(t, prevE.iMin, prevE.iMax, prevRepB, shared, lo0, lo1, lo2, invStep, step);
      } else {
        let qx = arena[ao], qy = arena[ao + 1];
        if (e.kind === 2 && prevE.kind === 2 && e.axis !== prevE.axis) {
          qx = e.axis === 0 ? e.lineVal : prevE.lineVal;
          qy = e.axis === 1 ? e.lineVal : prevE.lineVal;
        } else if (e.kind === 2) {
          if (e.axis === 0) { qx = e.lineVal; qy = repA; } else { qx = repA; qy = e.lineVal; }
        } else if (prevE.kind === 2) {
          if (prevE.axis === 0) { qx = prevE.lineVal; qy = prevRepB; } else { qx = prevRepB; qy = prevE.lineVal; }
        } else if (e.kind === 3 && e.cx0 !== undefined) {
          qx = e.cx0 + e.cdx * repA; qy = e.cy0 + e.cdy * repA;
        }
        const dx = qx - q0x, dy = qy - q0y;
        const b1 = (dx * dq2y - dy * dq2x) * invDet;
        const b2 = (dq1x * dy - dq1y * dx) * invDet;
        const b0 = 1 - b1 - b2;
        const o3 = cnt * 3;
        ringBary[o3] = b0; ringBary[o3 + 1] = b1; ringBary[o3 + 2] = b2;
        made[cnt++] = makeSnappedBaryVertex(b0, b1, b2, v0, v1, v2, shared, lo0, lo1, lo2, invStep, step);
      }

      if (!marks.length || Math.abs(repB - repA) <= clusterTol) continue;
      const loM = repA < repB ? repA : repB, hiM = repA < repB ? repB : repA;
      const from = firstGreater(marks, loM + 1e-14);
      let to = from; while (to < marks.length && marks[to] < hiM - 1e-14) to++;
      if (from >= to) continue;
      const down = repB < repA;
      const invSpan = 1 / (repB - repA);
      for (let k = down ? to - 1 : from; down ? k >= from : k < to; k += down ? -1 : 1) {
        const mk = marks[k];
        const o3 = cnt * 3;
        if (e.kind === 1) {
          const f = (mk - repA) * invSpan;
          ringBary[o3] = arena[ao + 2] + (arena[bo + 2] - arena[ao + 2]) * f;
          ringBary[o3 + 1] = arena[ao + 3] + (arena[bo + 3] - arena[ao + 3]) * f;
          ringBary[o3 + 2] = arena[ao + 4] + (arena[bo + 4] - arena[ao + 4]) * f;
          made[cnt++] = makeCanonicalBoundaryVertex(t, e.iMin, e.iMax, mk, shared, lo0, lo1, lo2, invStep, step);
        } else {
          let qx, qy;
          if (e.kind === 2) {
            if (e.axis === 0) { qx = e.lineVal; qy = mk; } else { qx = mk; qy = e.lineVal; }
          } else if (e.kind === 3 && e.cx0 !== undefined) {
            qx = e.cx0 + e.cdx * mk; qy = e.cy0 + e.cdy * mk;
          } else {
            qx = arena[ao]; qy = arena[ao + 1];
          }
          const dx = qx - q0x, dy = qy - q0y;
          const b1 = (dx * dq2y - dy * dq2x) * invDet;
          const b2 = (dq1x * dy - dq1y * dx) * invDet;
          const b0 = 1 - b1 - b2;
          ringBary[o3] = b0; ringBary[o3 + 1] = b1; ringBary[o3 + 2] = b2;
          made[cnt++] = makeSnappedBaryVertex(b0, b1, b2, v0, v1, v2, shared, lo0, lo1, lo2, invStep, step);
        }
      }
    }
    const beforeLen = output.length;
    triangulatePolygon(made, ringBary, cnt, t, label, shared, lo0, lo1, lo2, invStep, step, output);
    for (let ti = beforeLen; ti < output.length; ti++) { sourceFaces.push(face); mixedFlags.push(isMixed); }
    if (output.length + fallback.length > maxTriangles) throw new Error(`Conforming paint mesh exceeds ${maxTriangles.toLocaleString('en-US')} triangles; lower detail`);
  }
  return { triangles: output, fallback, sourceFaces, fallbackFaces, mixedFlags, inputVIndex, inputVids: ids, inputGroupIds, report: { tracedFaces: traced, fallbackFaces: fallback.length, rectangles: regions, resolution, positionSnap: step } };
}
