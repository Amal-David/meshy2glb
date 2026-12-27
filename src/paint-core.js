import { binaryCutFlat } from './binary-cut.js';
// Independent perceptual quantization + contrast-aware Potts cleanup.
// See docs/ALGORITHM.md for the objective, guarantees, benchmark scope and limits.
// One place for the paint budgets. Input is what a model may contain; output is the
// refined, conforming mesh handed to the slicer writer.
export const PAINT_LIMITS = { input: 500000, output: 1000000, graph: 4000000 };
export const srgbToLinear = x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
export const linearToSrgb = x => {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return x <= 0.0031308 ? 12.92 * x : 1.055 * (x ** (1 / 2.4)) - 0.055;
};
export function rgbToLab(rgb) {
  const r0 = rgb[0], g0 = rgb[1], b0 = rgb[2];
  const r = r0 <= 0.04045 ? r0 / 12.92 : ((r0 + 0.055) / 1.055) ** 2.4;
  const g = g0 <= 0.04045 ? g0 / 12.92 : ((g0 + 0.055) / 1.055) ** 2.4;
  const b = b0 <= 0.04045 ? b0 / 12.92 : ((b0 + 0.055) / 1.055) ** 2.4;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  ];
}
export function labToRgb(lab) {
  const L = lab[0], a = lab[1], b = lab[2];
  const l0 = L + 0.3963377774 * a + 0.2158037573 * b;
  const m0 = L - 0.1055613458 * a - 0.0638541728 * b;
  const s0 = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l0 * l0 * l0, m = m0 * m0 * m0, s = s0 * s0 * s0;
  return [
    linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
  ];
}
export const distance2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
export function nearest(color, palette) {
  let best = 0, cost = Infinity;
  const c0 = color[0], c1 = color[1], c2 = color[2];
  for (let i = 0; i < palette.length; i++) {
    const p = palette[i];
    const d0 = c0 - p[0], d1 = c1 - p[1], d2 = c2 - p[2];
    const d = d0 * d0 + d1 * d1 + d2 * d2;
    if (d < cost) { cost = d; best = i; }
  }
  return best;
}

// =========================================================================
// Deterministic Perceptual Palette Quantizer (Lab-Beta Exp-B7)
// Flat Float64Array Oklab + Baseline-Dominated 6-Start Ensemble +
// Hamerly-Lloyd + Hartigan-Wong + Deterministic Swap-Teleport +
// Projected Gauss-Newton Gamut Projection + Gated Dual-Optimal RGB8 Polish
// =========================================================================

// 256-segment cubic Hermite LUT for cbrt on [0.125, 1.0] (max error 6.8e-10, 8KB L1-resident)
const CB_N = 256;
const CB_LUT = new Float64Array(CB_N * 4);
{
  const lo = 0.125, h = 0.875 / CB_N;
  for (let i = 0; i < CB_N; i++) {
    const x0 = lo + i * h, x1 = lo + (i + 1) * h;
    const y0 = Math.cbrt(x0), y1 = Math.cbrt(x1);
    const m0 = (h / 3) / (y0 * y0), m1 = (h / 3) / (y1 * y1);
    const o = i << 2;
    CB_LUT[o] = y0;
    CB_LUT[o + 1] = m0;
    CB_LUT[o + 2] = 3 * (y1 - y0) - 2 * m0 - m1;
    CB_LUT[o + 3] = 2 * (y0 - y1) + m0 + m1;
  }
}
const CB_SCALE = CB_N / 0.875;
export function fastCbrt(x) {
  if (x >= 0.125) {
    if (x >= 1) return x === 1 ? 1 : Math.cbrt(x);
    const s = (x - 0.125) * CB_SCALE, i = s | 0, t = s - i, o = i << 2;
    return CB_LUT[o] + t * (CB_LUT[o + 1] + t * (CB_LUT[o + 2] + t * CB_LUT[o + 3]));
  }
  if (x >= 0.015625) {
    const s = (x * 8 - 0.125) * CB_SCALE, i = s | 0, t = s - i, o = i << 2;
    return 0.5 * (CB_LUT[o] + t * (CB_LUT[o + 1] + t * (CB_LUT[o + 2] + t * CB_LUT[o + 3])));
  }
  if (x >= 0.001953125) {
    const s = (x * 64 - 0.125) * CB_SCALE, i = s | 0, t = s - i, o = i << 2;
    return 0.25 * (CB_LUT[o] + t * (CB_LUT[o + 1] + t * (CB_LUT[o + 2] + t * CB_LUT[o + 3])));
  }
  return x <= 0 ? 0 : Math.cbrt(x);
}

// Fast exp(-x) for x >= 0 via 1025-entry 1/32-step LUT + degree-5 Horner (max err 1.2e-12)
const EXP_K = 32, EXP_INV_K = 1 / 32, EXP_MAX_K = 1024;
const EXP_TAB = new Float64Array(EXP_MAX_K + 1);
for (let k = 0; k <= EXP_MAX_K; k++) EXP_TAB[k] = Math.exp(-k * EXP_INV_K);
function fastExpNeg(x) {
  if (x >= 32) return x > 50 ? 0 : Math.exp(-x);
  const k = (x * EXP_K) | 0, f = x - k * EXP_INV_K;
  return EXP_TAB[k] * (1 - f * (1 - f * (0.5 - f * (0.16666666666666666 - f * (0.041666666666666664 - f * 0.008333333333333333)))));
}

export function linearRgbToLabInto(r, g, b, out, off) {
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

// 512-segment cubic Hermite LUT for srgbToLinear (max error 1.1e-12, 16KB L1-resident)
const SRGB_HERM_N = 512;
const SRGB_HERM = new Float64Array(SRGB_HERM_N * 4);
{
  const h = 1 / SRGB_HERM_N;
  for (let i = 0; i < SRGB_HERM_N; i++) {
    const x0 = i * h, x1 = (i + 1) * h;
    const t0 = (x0 + 0.055) / 1.055, t1 = (x1 + 0.055) / 1.055;
    const y0 = t0 ** 2.4, y1 = t1 ** 2.4;
    const m0 = (2.4 / 1.055) * (t0 ** 1.4) * h, m1 = (2.4 / 1.055) * (t1 ** 1.4) * h;
    const o = i << 2;
    SRGB_HERM[o] = y0;
    SRGB_HERM[o + 1] = m0;
    SRGB_HERM[o + 2] = 3 * (y1 - y0) - 2 * m0 - m1;
    SRGB_HERM[o + 3] = 2 * (y0 - y1) + m0 + m1;
  }
}
const INV_12_92 = 1 / 12.92;
function fastSrgbToLinear(x) {
  if (x <= 0.04045) return x * INV_12_92;
  if (x >= 1) return 1;
  const s = x * SRGB_HERM_N, i = s | 0, t = s - i, o = i << 2;
  return SRGB_HERM[o] + t * (SRGB_HERM[o + 1] + t * (SRGB_HERM[o + 2] + t * SRGB_HERM[o + 3]));
}
const GRAY_M_SCALE = Math.cbrt(0.9999999999);
const GRAY_L = 0.2104542553 + 0.793617785 * GRAY_M_SCALE - 0.0040720468;
const GRAY_A = 1.9779984951 - 2.428592205 * GRAY_M_SCALE + 0.4505937099;
const GRAY_B = 0.0259040371 + 0.7827717662 * GRAY_M_SCALE - 0.808675766;

export function rgbToLabInto(r0, g0, b0, out, off) {
  if (r0 === g0 && g0 === b0) {
    const l = fastCbrt(fastSrgbToLinear(r0));
    out[off] = GRAY_L * l;
    out[off + 1] = GRAY_A * l;
    out[off + 2] = GRAY_B * l;
    return;
  }
  linearRgbToLabInto(fastSrgbToLinear(r0), fastSrgbToLinear(g0), fastSrgbToLinear(b0), out, off);
}
const srgbToLabInto = rgbToLabInto;

// Grow-only pooled workspaces for fitPalette (2 slots: full + coreset)
const _fitWsPool = [null, null];
function getFitWorkspace(slot, n, k) {
  let ws = _fitWsPool[slot];
  if (!ws || ws.nCap < n || ws.kCap < k) {
    const nCap = ws ? Math.max(ws.nCap, n) : Math.max(256, n);
    const kCap = ws ? Math.max(ws.kCap, k) : Math.max(16, k);
    ws = {
      nCap, kCap,
      assign: new Int32Array(nCap),
      upper: new Float64Array(nCap),
      lower: new Float64Array(nCap),
      sumL: new Float64Array(kCap),
      sumA: new Float64Array(kCap),
      sumB: new Float64Array(kCap),
      sumW: new Float64Array(kCap),
      drift: new Float64Array(kCap),
      halfMin: new Float64Array(kCap),
      live: new Uint8Array(kCap),
      nextLive: new Uint8Array(kCap)
    };
    _fitWsPool[slot] = ws;
  }
  return ws;
}

// Exact Projected Gauss-Newton sRGB-gamut projection in Oklab (H087)
const _pgnLab = new Float64Array(3);
export function projectOklabToGamut(L, a, b, labOut, off, rgbOut) {
  const l0 = L + 0.3963377774 * a + 0.2158037573 * b;
  const m0 = L - 0.1055613458 * a - 0.0638541728 * b;
  const s0 = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l0 * l0 * l0, m = m0 * m0 * m0, s = s0 * s0 * s0;
  let r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  let g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  let bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  if (r >= 0 && r <= 1 && g >= 0 && g <= 1 && bl >= 0 && bl <= 1) {
    if (labOut) { labOut[off] = L; labOut[off + 1] = a; labOut[off + 2] = b; }
    if (rgbOut) { rgbOut[0] = linearToSrgb(r); rgbOut[1] = linearToSrgb(g); rgbOut[2] = linearToSrgb(bl); }
    return false;
  }

  r = r < 0 ? 0 : r > 1 ? 1 : r;
  g = g < 0 ? 0 : g > 1 ? 1 : g;
  bl = bl < 0 ? 0 : bl > 1 ? 1 : bl;
  linearRgbToLabInto(r, g, bl, _pgnLab, 0);
  let eL = _pgnLab[0] - L, eA = _pgnLab[1] - a, eB = _pgnLab[2] - b;
  let err2 = eL * eL + eA * eA + eB * eB;

  for (let it = 0; it < 5; it++) {
    if (err2 < 1e-18) break;
    const lc = Math.max(1e-4, Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * bl));
    const mc = Math.max(1e-4, Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * bl));
    const sc = Math.max(1e-4, Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * bl));
    const dl = 1 / (3 * lc * lc), dm = 1 / (3 * mc * mc), ds = 1 / (3 * sc * sc);

    const a00 = 0.4122214708 * dl, a01 = 0.5363325363 * dl, a02 = 0.0514459929 * dl;
    const a10 = 0.2119034982 * dm, a11 = 0.6806995451 * dm, a12 = 0.1073969566 * dm;
    const a20 = 0.0883024619 * ds, a21 = 0.2817188376 * ds, a22 = 0.6299787005 * ds;

    const j00 = 0.2104542553 * a00 + 0.793617785 * a10 - 0.0040720468 * a20;
    const j01 = 0.2104542553 * a01 + 0.793617785 * a11 - 0.0040720468 * a21;
    const j02 = 0.2104542553 * a02 + 0.793617785 * a12 - 0.0040720468 * a22;
    const j10 = 1.9779984951 * a00 - 2.428592205 * a10 + 0.4505937099 * a20;
    const j11 = 1.9779984951 * a01 - 2.428592205 * a11 + 0.4505937099 * a21;
    const j12 = 1.9779984951 * a02 - 2.428592205 * a12 + 0.4505937099 * a22;
    const j20 = 0.0259040371 * a00 + 0.7827717662 * a10 - 0.808675766 * a20;
    const j21 = 0.0259040371 * a01 + 0.7827717662 * a11 - 0.808675766 * a21;
    const j22 = 0.0259040371 * a02 + 0.7827717662 * a12 - 0.808675766 * a22;

    const g0 = j00 * eL + j10 * eA + j20 * eB;
    const g1 = j01 * eL + j11 * eA + j21 * eB;
    const g2 = j02 * eL + j12 * eA + j22 * eB;

    const f0 = !((r <= 0 && g0 >= 0) || (r >= 1 && g0 <= 0));
    const f1 = !((g <= 0 && g1 >= 0) || (g >= 1 && g1 <= 0));
    const f2 = !((bl <= 0 && g2 >= 0) || (bl >= 1 && g2 <= 0));
    if (!f0 && !f1 && !f2) break;

    const lam = 1e-6;
    const h00 = f0 ? j00 * j00 + j10 * j10 + j20 * j20 + lam : 1;
    const h11 = f1 ? j01 * j01 + j11 * j11 + j21 * j21 + lam : 1;
    const h22 = f2 ? j02 * j02 + j12 * j12 + j22 * j22 + lam : 1;
    const h01 = (f0 && f1) ? j00 * j01 + j10 * j11 + j20 * j21 : 0;
    const h02 = (f0 && f2) ? j00 * j02 + j10 * j12 + j20 * j22 : 0;
    const h12 = (f1 && f2) ? j01 * j02 + j11 * j12 + j21 * j22 : 0;
    const rhs0 = f0 ? -g0 : 0, rhs1 = f1 ? -g1 : 0, rhs2 = f2 ? -g2 : 0;

    const c00 = h11 * h22 - h12 * h12;
    const c01 = h02 * h12 - h01 * h22;
    const c02 = h01 * h12 - h02 * h11;
    const det = h00 * c00 + h01 * c01 + h02 * c02;
    if (Math.abs(det) < 1e-24) break;
    const invDet = 1 / det;
    const c11 = h00 * h22 - h02 * h02;
    const c12 = h01 * h02 - h00 * h12;
    const c22 = h00 * h11 - h01 * h01;
    const dr = (c00 * rhs0 + c01 * rhs1 + c02 * rhs2) * invDet;
    const dg = (c01 * rhs0 + c11 * rhs1 + c12 * rhs2) * invDet;
    const db = (c02 * rhs0 + c12 * rhs1 + c22 * rhs2) * invDet;

    let step = 1, accepted = false;
    for (let ls = 0; ls < 4; ls++) {
      const nr = Math.max(0, Math.min(1, r + step * dr));
      const ng = Math.max(0, Math.min(1, g + step * dg));
      const nb = Math.max(0, Math.min(1, bl + step * db));
      linearRgbToLabInto(nr, ng, nb, _pgnLab, 0);
      const neL = _pgnLab[0] - L, neA = _pgnLab[1] - a, neB = _pgnLab[2] - b;
      const nErr2 = neL * neL + neA * neA + neB * neB;
      if (nErr2 < err2 - 1e-18) {
        r = nr; g = ng; bl = nb;
        eL = neL; eA = neA; eB = neB; err2 = nErr2;
        accepted = true;
        break;
      }
      step *= 0.5;
    }
    if (!accepted) break;
  }

  linearRgbToLabInto(r, g, bl, _pgnLab, 0);
  if (labOut) { labOut[off] = _pgnLab[0]; labOut[off + 1] = _pgnLab[1]; labOut[off + 2] = _pgnLab[2]; }
  if (rgbOut) { rgbOut[0] = linearToSrgb(r); rgbOut[1] = linearToSrgb(g); rgbOut[2] = linearToSrgb(bl); }
  return true;
}

function principalEigenvector3x3(c00, c01, c02, c11, c12, c22, out) {
  let a00 = c00, a01 = c01, a02 = c02, a11 = c11, a12 = c12, a22 = c22;
  let v00 = 1, v01 = 0, v02 = 0;
  let v10 = 0, v11 = 1, v12 = 0;
  let v20 = 0, v21 = 0, v22 = 1;
  for (let sweep = 0; sweep < 6; sweep++) {
    if (Math.abs(a01) + Math.abs(a02) + Math.abs(a12) <= 1e-18) break;
    if (Math.abs(a01) > 1e-18) {
      const tau = (a11 - a00) / (2 * a01);
      const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t), s = t * c;
      const na00 = a00 - t * a01, na11 = a11 + t * a01;
      const na02 = c * a02 - s * a12, na12 = s * a02 + c * a12;
      a00 = na00; a11 = na11; a01 = 0; a02 = na02; a12 = na12;
      let x = c * v00 - s * v01, y = s * v00 + c * v01; v00 = x; v01 = y;
      x = c * v10 - s * v11; y = s * v10 + c * v11; v10 = x; v11 = y;
      x = c * v20 - s * v21; y = s * v20 + c * v21; v20 = x; v21 = y;
    }
    if (Math.abs(a02) > 1e-18) {
      const tau = (a22 - a00) / (2 * a02);
      const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t), s = t * c;
      const na00 = a00 - t * a02, na22 = a22 + t * a02;
      const na01 = c * a01 - s * a12, na12 = s * a01 + c * a12;
      a00 = na00; a22 = na22; a02 = 0; a01 = na01; a12 = na12;
      let x = c * v00 - s * v02, y = s * v00 + c * v02; v00 = x; v02 = y;
      x = c * v10 - s * v12; y = s * v10 + c * v12; v10 = x; v12 = y;
      x = c * v20 - s * v22; y = s * v20 + c * v22; v20 = x; v22 = y;
    }
    if (Math.abs(a12) > 1e-18) {
      const tau = (a22 - a11) / (2 * a12);
      const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
      const c = 1 / Math.sqrt(1 + t * t), s = t * c;
      const na11 = a11 - t * a12, na22 = a22 + t * a12;
      const na01 = c * a01 - s * a02, na02 = s * a01 + c * a02;
      a11 = na11; a22 = na22; a12 = 0; a01 = na01; a02 = na02;
      let x = c * v01 - s * v02, y = s * v01 + c * v02; v01 = x; v02 = y;
      x = c * v11 - s * v12; y = s * v11 + c * v12; v11 = x; v12 = y;
      x = c * v21 - s * v22; y = s * v21 + c * v22; v21 = x; v22 = y;
    }
  }
  let vx, vy, vz;
  if (a00 >= a11 && a00 >= a22) { vx = v00; vy = v10; vz = v20; }
  else if (a11 >= a22) { vx = v01; vy = v11; vz = v21; }
  else { vx = v02; vy = v12; vz = v22; }
  if ((Math.abs(vx) > 1e-12 && vx < 0) ||
      (Math.abs(vx) <= 1e-12 && Math.abs(vy) > 1e-12 && vy < 0) ||
      (Math.abs(vx) <= 1e-12 && Math.abs(vy) <= 1e-12 && vz < 0)) {
    vx = -vx; vy = -vy; vz = -vz;
  }
  out[0] = vx; out[1] = vy; out[2] = vz;
}

function sortIndicesByProj(indices, proj, start, end) {
  const stackLo = [start], stackHi = [end - 1];
  while (stackLo.length) {
    let lo = stackLo.pop(), hi = stackHi.pop();
    while (hi - lo > 16) {
      const mid = (lo + hi) >> 1;
      const a = indices[lo], b = indices[mid], c = indices[hi];
      const pa = proj[a], pb = proj[b], pc = proj[c];
      let pivIdx;
      if (pa < pb || (pa === pb && a < b)) {
        if (pb < pc || (pb === pc && b < c)) pivIdx = mid;
        else if (pa < pc || (pa === pc && a < c)) pivIdx = hi;
        else pivIdx = lo;
      } else {
        if (pa < pc || (pa === pc && a < c)) pivIdx = lo;
        else if (pb < pc || (pb === pc && b < c)) pivIdx = hi;
        else pivIdx = mid;
      }
      const pId = indices[pivIdx], pVal = proj[pId];
      let i = lo, j = hi;
      while (i <= j) {
        while (proj[indices[i]] < pVal || (proj[indices[i]] === pVal && indices[i] < pId)) i++;
        while (proj[indices[j]] > pVal || (proj[indices[j]] === pVal && indices[j] > pId)) j--;
        if (i <= j) {
          const tmp = indices[i]; indices[i] = indices[j]; indices[j] = tmp;
          i++; j--;
        }
      }
      if (j - lo < hi - i) {
        if (i < hi) { stackLo.push(i); stackHi.push(hi); }
        hi = j;
      } else {
        if (lo < j) { stackLo.push(lo); stackHi.push(j); }
        lo = i;
      }
    }
    for (let i = lo + 1; i <= hi; i++) {
      const key = indices[i], kv = proj[key];
      let j = i - 1;
      while (j >= lo && (proj[indices[j]] > kv || (proj[indices[j]] === kv && indices[j] > key))) {
        indices[j + 1] = indices[j];
        j--;
      }
      indices[j + 1] = key;
    }
  }
}

function computePcaOtsuSplit(labs, wArr, indices, proj, start, end, eigBuf) {
  const len = end - start;
  let W = 0, sL = 0, sA = 0, sB = 0;
  for (let p = start; p < end; p++) {
    const i = indices[p], w = wArr[i], o = i * 3;
    W += w; sL += labs[o] * w; sA += labs[o + 1] * w; sB += labs[o + 2] * w;
  }
  const mL = sL / W, mA = sA / W, mB = sB / W;
  if (len <= 1) return { start, end, mL, mA, mB, W, gain: 0, splitPos: start };

  let c00 = 0, c01 = 0, c02 = 0, c11 = 0, c12 = 0, c22 = 0;
  for (let p = start; p < end; p++) {
    const i = indices[p], w = wArr[i], o = i * 3;
    const dL = labs[o] - mL, dA = labs[o + 1] - mA, dB = labs[o + 2] - mB;
    c00 += w * dL * dL; c01 += w * dL * dA; c02 += w * dL * dB;
    c11 += w * dA * dA; c12 += w * dA * dB; c22 += w * dB * dB;
  }
  if (c00 + c11 + c22 <= 1e-16 * W) return { start, end, mL, mA, mB, W, gain: 0, splitPos: start };

  principalEigenvector3x3(c00, c01, c02, c11, c12, c22, eigBuf);
  const vx = eigBuf[0], vy = eigBuf[1], vz = eigBuf[2];

  for (let p = start; p < end; p++) {
    const i = indices[p], o = i * 3;
    proj[i] = vx * (labs[o] - mL) + vy * (labs[o + 1] - mA) + vz * (labs[o + 2] - mB);
  }
  sortIndicesByProj(indices, proj, start, end);

  let wL = 0, dL = 0, dA = 0, dB = 0;
  let bestGain = 0, bestSplit = -1;
  for (let p = start; p < end - 1; p++) {
    const i = indices[p], w = wArr[i], o = i * 3;
    wL += w;
    dL += w * (labs[o] - mL);
    dA += w * (labs[o + 1] - mA);
    dB += w * (labs[o + 2] - mB);
    const nextIdx = indices[p + 1];
    if (proj[nextIdx] - proj[i] <= 1e-15) continue;
    const wR = W - wL;
    if (wL <= 0 || wR <= 0) continue;
    const gain = (W / (wL * wR)) * (dL * dL + dA * dA + dB * dB);
    if (gain > bestGain) { bestGain = gain; bestSplit = p + 1; }
  }
  return { start, end, mL, mA, mB, W, gain: bestGain, splitPos: bestSplit };
}

function initFarthestFirst(labs, wArr, n, count) {
  let largest = 0, largestW = -1;
  for (let i = 0; i < n; i++) {
    if (wArr[i] > largestW) { largestW = wArr[i]; largest = i; }
  }
  const centroids = new Float64Array(count * 3);
  centroids[0] = labs[largest * 3];
  centroids[1] = labs[largest * 3 + 1];
  centroids[2] = labs[largest * 3 + 2];
  let k = 1;
  const bestDist2 = new Float64Array(n).fill(Infinity);
  while (k < count) {
    const prevO = (k - 1) * 3;
    const cL = centroids[prevO], cA = centroids[prevO + 1], cB = centroids[prevO + 2];
    let best = -1, score = -1;
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const dL = labs[o] - cL, dA = labs[o + 1] - cA, dB = labs[o + 2] - cB;
      const d = dL * dL + dA * dA + dB * dB;
      if (d < bestDist2[i]) bestDist2[i] = d;
      const s = bestDist2[i] * wArr[i];
      if (s > score) { score = s; best = i; }
    }
    if (score <= 1e-14) break;
    const bo = best * 3, co = k * 3;
    centroids[co] = labs[bo]; centroids[co + 1] = labs[bo + 1]; centroids[co + 2] = labs[bo + 2];
    k++;
  }
  return { centroids: centroids.subarray(0, k * 3), k };
}

function initPcaBisect(labs, wArr, n, count) {
  const indices = new Int32Array(n);
  for (let i = 0; i < n; i++) indices[i] = i;
  const proj = new Float64Array(n);
  const eigBuf = new Float64Array(3);
  const clusters = [computePcaOtsuSplit(labs, wArr, indices, proj, 0, n, eigBuf)];
  while (clusters.length < count) {
    let bestC = -1, bestGain = 1e-15;
    for (let c = 0; c < clusters.length; c++) {
      if (clusters[c].gain > bestGain && clusters[c].splitPos > clusters[c].start) {
        bestGain = clusters[c].gain;
        bestC = c;
      }
    }
    if (bestC < 0) break;
    const cl = clusters[bestC];
    const left = computePcaOtsuSplit(labs, wArr, indices, proj, cl.start, cl.splitPos, eigBuf);
    const right = computePcaOtsuSplit(labs, wArr, indices, proj, cl.splitPos, cl.end, eigBuf);
    clusters[bestC] = left;
    clusters.push(right);
  }
  const k = clusters.length;
  const centroids = new Float64Array(k * 3);
  for (let c = 0; c < k; c++) {
    const co = c * 3;
    centroids[co] = clusters[c].mL; centroids[co + 1] = clusters[c].mA; centroids[co + 2] = clusters[c].mB;
  }
  return { centroids, k };
}

const WU_M = 16, WU_S = WU_M + 1, WU_MAX = WU_S * WU_S * WU_S;
const wuWt = new Float64Array(WU_MAX);
const wuML = new Float64Array(WU_MAX);
const wuMA = new Float64Array(WU_MAX);
const wuMB = new Float64Array(WU_MAX);

function initWuOklab(labs, wArr, n, count) {
  let minL = Infinity, maxL = -Infinity, minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
  for (let i = 0; i < n; i++) {
    const o = i * 3, L = labs[o], a = labs[o + 1], b = labs[o + 2];
    if (L < minL) minL = L; if (L > maxL) maxL = L;
    if (a < minA) minA = a; if (a > maxA) maxA = a;
    if (b < minB) minB = b; if (b > maxB) maxB = b;
  }
  const spanL = maxL - minL, spanA = maxA - minA, spanB = maxB - minB;
  const nL = spanL > 1e-12 ? WU_M : 1;
  const nA = spanA > 1e-12 ? WU_M : 1;
  const nB = spanB > 1e-12 ? WU_M : 1;
  const sL = nL + 1, sA = nA + 1, sB = nB + 1;
  const strideL = sA * sB, strideA = sB, total = sL * sA * sB;

  wuWt.fill(0, 0, total); wuML.fill(0, 0, total); wuMA.fill(0, 0, total); wuMB.fill(0, 0, total);
  const scaleL = spanL > 1e-12 ? (nL - 1e-9) / spanL : 0;
  const scaleA = spanA > 1e-12 ? (nA - 1e-9) / spanA : 0;
  const scaleB = spanB > 1e-12 ? (nB - 1e-9) / spanB : 0;

  for (let i = 0; i < n; i++) {
    const o = i * 3, L = labs[o], a = labs[o + 1], b = labs[o + 2], w = wArr[i];
    const iL = 1 + (nL > 1 ? Math.min(nL - 1, Math.max(0, ((L - minL) * scaleL) | 0)) : 0);
    const iA = 1 + (nA > 1 ? Math.min(nA - 1, Math.max(0, ((a - minA) * scaleA) | 0)) : 0);
    const iB = 1 + (nB > 1 ? Math.min(nB - 1, Math.max(0, ((b - minB) * scaleB) | 0)) : 0);
    const idx = iL * strideL + iA * strideA + iB;
    wuWt[idx] += w; wuML[idx] += w * L; wuMA[idx] += w * a; wuMB[idx] += w * b;
  }

  for (let i = 1; i <= nL; i++) {
    const baseI = i * strideL;
    for (let j = 1; j <= nA; j++) {
      let rw = 0, rL = 0, rA = 0, rB = 0;
      const baseIJ = baseI + j * strideA, prevJ = baseIJ - strideA;
      for (let k = 1; k <= nB; k++) {
        const idx = baseIJ + k, pj = prevJ + k;
        rw += wuWt[idx]; rL += wuML[idx]; rA += wuMA[idx]; rB += wuMB[idx];
        wuWt[idx] = wuWt[pj] + rw; wuML[idx] = wuML[pj] + rL; wuMA[idx] = wuMA[pj] + rA; wuMB[idx] = wuMB[pj] + rB;
      }
    }
    const prevI = baseI - strideL;
    for (let j = 1; j <= nA; j++) {
      const off = j * strideA;
      for (let k = 1; k <= nB; k++) {
        const idx = baseI + off + k, pi = prevI + off + k;
        wuWt[idx] += wuWt[pi]; wuML[idx] += wuML[pi]; wuMA[idx] += wuMA[pi]; wuMB[idx] += wuMB[pi];
      }
    }
  }

  const vol = (i0, i1, j0, j1, k0, k1, arr) => {
    const a0 = i0 * strideL, a1 = i1 * strideL, b0 = j0 * strideA, b1 = j1 * strideA;
    return arr[a1 + b1 + k1] - arr[a1 + b1 + k0] - arr[a1 + b0 + k1] + arr[a1 + b0 + k0]
         - arr[a0 + b1 + k1] + arr[a0 + b1 + k0] + arr[a0 + b0 + k1] - arr[a0 + b0 + k0];
  };

  const evalBox = (i0, i1, j0, j1, k0, k1) => {
    const W = vol(i0, i1, j0, j1, k0, k1, wuWt);
    if (W <= 0) return { i0, i1, j0, j1, k0, k1, W: 0, sL: 0, sA: 0, sB: 0, gain: 0, dir: -1, cut: -1 };
    const sLv = vol(i0, i1, j0, j1, k0, k1, wuML);
    const sAv = vol(i0, i1, j0, j1, k0, k1, wuMA);
    const sBv = vol(i0, i1, j0, j1, k0, k1, wuMB);
    const baseScore = (sLv * sLv + sAv * sAv + sBv * sBv) / W;
    let bestGain = 0, bestDir = -1, bestCut = -1;

    for (let t = i0 + 1; t < i1; t++) {
      const w1 = vol(i0, t, j0, j1, k0, k1, wuWt), w2 = W - w1;
      if (w1 <= 0 || w2 <= 0) continue;
      const l1 = vol(i0, t, j0, j1, k0, k1, wuML), a1 = vol(i0, t, j0, j1, k0, k1, wuMA), b1 = vol(i0, t, j0, j1, k0, k1, wuMB);
      const l2 = sLv - l1, a2 = sAv - a1, b2 = sBv - b1;
      const gain = (l1 * l1 + a1 * a1 + b1 * b1) / w1 + (l2 * l2 + a2 * a2 + b2 * b2) / w2 - baseScore;
      if (gain > bestGain) { bestGain = gain; bestDir = 0; bestCut = t; }
    }
    for (let t = j0 + 1; t < j1; t++) {
      const w1 = vol(i0, i1, j0, t, k0, k1, wuWt), w2 = W - w1;
      if (w1 <= 0 || w2 <= 0) continue;
      const l1 = vol(i0, i1, j0, t, k0, k1, wuML), a1 = vol(i0, i1, j0, t, k0, k1, wuMA), b1 = vol(i0, i1, j0, t, k0, k1, wuMB);
      const l2 = sLv - l1, a2 = sAv - a1, b2 = sBv - b1;
      const gain = (l1 * l1 + a1 * a1 + b1 * b1) / w1 + (l2 * l2 + a2 * a2 + b2 * b2) / w2 - baseScore;
      if (gain > bestGain) { bestGain = gain; bestDir = 1; bestCut = t; }
    }
    for (let t = k0 + 1; t < k1; t++) {
      const w1 = vol(i0, i1, j0, j1, k0, t, wuWt), w2 = W - w1;
      if (w1 <= 0 || w2 <= 0) continue;
      const l1 = vol(i0, i1, j0, j1, k0, t, wuML), a1 = vol(i0, i1, j0, j1, k0, t, wuMA), b1 = vol(i0, i1, j0, j1, k0, t, wuMB);
      const l2 = sLv - l1, a2 = sAv - a1, b2 = sBv - b1;
      const gain = (l1 * l1 + a1 * a1 + b1 * b1) / w1 + (l2 * l2 + a2 * a2 + b2 * b2) / w2 - baseScore;
      if (gain > bestGain) { bestGain = gain; bestDir = 2; bestCut = t; }
    }
    return { i0, i1, j0, j1, k0, k1, W, sL: sLv, sA: sAv, sB: sBv, gain: bestGain, dir: bestDir, cut: bestCut };
  };

  const boxes = [evalBox(0, nL, 0, nA, 0, nB)];
  while (boxes.length < count) {
    let bestIdx = -1, bestGain = 1e-15;
    for (let c = 0; c < boxes.length; c++) {
      if (boxes[c].gain > bestGain && boxes[c].dir >= 0) { bestGain = boxes[c].gain; bestIdx = c; }
    }
    if (bestIdx < 0) break;
    const b = boxes[bestIdx];
    if (b.dir === 0) {
      boxes[bestIdx] = evalBox(b.i0, b.cut, b.j0, b.j1, b.k0, b.k1);
      boxes.push(evalBox(b.cut, b.i1, b.j0, b.j1, b.k0, b.k1));
    } else if (b.dir === 1) {
      boxes[bestIdx] = evalBox(b.i0, b.i1, b.j0, b.cut, b.k0, b.k1);
      boxes.push(evalBox(b.i0, b.i1, b.cut, b.j1, b.k0, b.k1));
    } else {
      boxes[bestIdx] = evalBox(b.i0, b.i1, b.j0, b.j1, b.k0, b.cut);
      boxes.push(evalBox(b.i0, b.i1, b.j0, b.j1, b.cut, b.k1));
    }
  }

  const k = boxes.length;
  const centroids = new Float64Array(k * 3);
  for (let c = 0; c < k; c++) {
    const b = boxes[c], w = b.W, co = c * 3;
    centroids[co] = b.sL / w; centroids[co + 1] = b.sA / w; centroids[co + 2] = b.sB / w;
  }
  return { centroids, k };
}

function initQuantileKMeansPP(labs, wArr, n, count, mode = 0) {
  const centroids = new Float64Array(count * 3);
  if (mode === 0) {
    let W = 0, sL = 0, sA = 0, sB = 0;
    for (let i = 0; i < n; i++) {
      const w = wArr[i], o = i * 3;
      W += w; sL += labs[o] * w; sA += labs[o + 1] * w; sB += labs[o + 2] * w;
    }
    const mL = sL / W, mA = sA / W, mB = sB / W;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < n; i++) {
      const o = i * 3, dL = labs[o] - mL, dA = labs[o + 1] - mA, dB = labs[o + 2] - mB;
      const d = dL * dL + dA * dA + dB * dB;
      if (d < bestD) { bestD = d; best = i; }
    }
    centroids[0] = labs[best * 3]; centroids[1] = labs[best * 3 + 1]; centroids[2] = labs[best * 3 + 2];
  } else {
    let best = 0, bestW = -1;
    for (let i = 0; i < n; i++) if (wArr[i] > bestW) { bestW = wArr[i]; best = i; }
    centroids[0] = labs[best * 3]; centroids[1] = labs[best * 3 + 1]; centroids[2] = labs[best * 3 + 2];
  }

  let k = 1;
  const bestDist2 = new Float64Array(n).fill(Infinity);
  const cdf = new Float64Array(n);
  while (k < count) {
    const prevO = (k - 1) * 3;
    const cL = centroids[prevO], cA = centroids[prevO + 1], cB = centroids[prevO + 2];
    let total = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 3, dL = labs[o] - cL, dA = labs[o + 1] - cA, dB = labs[o + 2] - cB;
      const d = dL * dL + dA * dA + dB * dB;
      if (d < bestDist2[i]) bestDist2[i] = d;
      total += bestDist2[i] * wArr[i];
      cdf[i] = total;
    }
    if (total <= 1e-14) break;
    let q;
    if (mode === 0) {
      let m = k, denom = 1, vdc = 0;
      while (m > 0) { denom *= 2; vdc += (m & 1) / denom; m >>= 1; }
      q = vdc;
    } else {
      q = (k * 0.6180339887498949) % 1;
    }
    const target = q * total;
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cdf[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    const bo = lo * 3, co = k * 3;
    centroids[co] = labs[bo]; centroids[co + 1] = labs[bo + 1]; centroids[co + 2] = labs[bo + 2];
    k++;
  }
  return { centroids: centroids.subarray(0, k * 3), k };
}

function initGlobalKMeans(labs, wArr, n, count, ws) {
  let W = 0, sL = 0, sA = 0, sB = 0;
  for (let i = 0; i < n; i++) {
    const w = wArr[i], o = i * 3;
    W += w; sL += labs[o] * w; sA += labs[o + 1] * w; sB += labs[o + 2] * w;
  }
  const centroids = new Float64Array(count * 3);
  centroids[0] = sL / W; centroids[1] = sA / W; centroids[2] = sB / W;
  let k = 1;

  const d2 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 3, dL = labs[o] - centroids[0], dA = labs[o + 1] - centroids[1], dB = labs[o + 2] - centroids[2];
    d2[i] = dL * dL + dA * dA + dB * dB;
  }

  const maxCand = 24;
  const candIdx = new Int32Array(maxCand);
  const candScore = new Float64Array(maxCand);
  const seen = new Uint8Array(n);

  while (k < count) {
    seen.fill(0);
    let nCand = 0;
    const nW = Math.min(16, n);
    candScore.fill(-1);
    for (let i = 0; i < n; i++) {
      const sc = wArr[i] * d2[i];
      if (sc <= 1e-15) continue;
      if (nCand < nW || sc > candScore[nCand - 1]) {
        let pos = nCand < nW ? nCand++ : nW - 1;
        while (pos > 0 && sc > candScore[pos - 1]) {
          candScore[pos] = candScore[pos - 1]; candIdx[pos] = candIdx[pos - 1]; pos--;
        }
        candScore[pos] = sc; candIdx[pos] = i;
      }
    }
    for (let c = 0; c < nCand; c++) seen[candIdx[c]] = 1;

    const uStart = nCand, uLimit = Math.min(maxCand, n);
    for (let c = uStart; c < uLimit; c++) candScore[c] = -1;
    for (let i = 0; i < n; i++) {
      if (seen[i]) continue;
      const sc = d2[i];
      if (sc <= 1e-15) continue;
      if (nCand < uLimit || sc > candScore[nCand - 1]) {
        let pos = nCand < uLimit ? nCand++ : uLimit - 1;
        while (pos > uStart && sc > candScore[pos - 1]) {
          candScore[pos] = candScore[pos - 1]; candIdx[pos] = candIdx[pos - 1]; pos--;
        }
        candScore[pos] = sc; candIdx[pos] = i;
      }
    }
    if (nCand === 0) break;

    let bestGain = 1e-15, bestPt = -1;
    for (let c = 0; c < nCand; c++) {
      const idx = candIdx[c], yo = idx * 3;
      const yL = labs[yo], yA = labs[yo + 1], yB = labs[yo + 2];
      let gain = 0;
      for (let i = 0; i < n; i++) {
        const o = i * 3;
        const dL = labs[o] - yL, dA = labs[o + 1] - yA, dB = labs[o + 2] - yB;
        const diff = d2[i] - (dL * dL + dA * dA + dB * dB);
        if (diff > 0) gain += wArr[i] * diff;
      }
      if (gain > bestGain) { bestGain = gain; bestPt = idx; }
    }
    if (bestPt < 0) break;

    const po = bestPt * 3, co = k * 3;
    centroids[co] = labs[po]; centroids[co + 1] = labs[po + 1]; centroids[co + 2] = labs[po + 2];
    k++;
    runFlatLloyd(labs, wArr, n, centroids, k, 5, ws, false);

    for (let i = 0; i < n; i++) {
      const o = i * 3, pL = labs[o], pA = labs[o + 1], pB = labs[o + 2];
      let bd = Infinity;
      for (let c = 0; c < k; c++) {
        const jo = c * 3, dL = pL - centroids[jo], dA = pA - centroids[jo + 1], dB = pB - centroids[jo + 2];
        const dd = dL * dL + dA * dA + dB * dB;
        if (dd < bd) bd = dd;
      }
      d2[i] = bd;
    }
  }
  return { centroids: centroids.subarray(0, k * 3), k };
}

function initWard(labs, wArr, n, count) {
  const mTarget = Math.min(n, Math.max(count * 4, 48));
  const micro = initPcaBisect(labs, wArr, n, mTarget);
  const M = micro.k;
  if (M <= count) return micro;

  const cL = new Float64Array(M), cA = new Float64Array(M), cB = new Float64Array(M), cW = new Float64Array(M);
  for (let i = 0; i < n; i++) {
    const o = i * 3, pL = labs[o], pA = labs[o + 1], pB = labs[o + 2];
    let best = 0, bd = Infinity;
    for (let c = 0; c < M; c++) {
      const co = c * 3, dL = pL - micro.centroids[co], dA = pA - micro.centroids[co + 1], dB = pB - micro.centroids[co + 2];
      const dd = dL * dL + dA * dA + dB * dB;
      if (dd < bd) { bd = dd; best = c; }
    }
    const w = wArr[i];
    cL[best] += pL * w; cA[best] += pA * w; cB[best] += pB * w; cW[best] += w;
  }
  const active = [];
  for (let c = 0; c < M; c++) {
    const w = cW[c];
    if (w > 0) {
      cL[c] /= w; cA[c] /= w; cB[c] /= w;
      active.push(c);
    }
  }
  while (active.length > count) {
    let bestI = 0, bestJ = 1, bestCost = Infinity;
    const len = active.length;
    for (let ii = 0; ii < len; ii++) {
      const a = active[ii], wa = cW[a], la = cL[a], aa = cA[a], ba = cB[a];
      for (let jj = ii + 1; jj < len; jj++) {
        const b = active[jj], wb = cW[b];
        const dL = la - cL[b], dA = aa - cA[b], dB = ba - cB[b];
        const cost = (wa * wb / (wa + wb)) * (dL * dL + dA * dA + dB * dB);
        if (cost < bestCost) { bestCost = cost; bestI = ii; bestJ = jj; }
      }
    }
    const a = active[bestI], b = active[bestJ];
    const wa = cW[a], wb = cW[b], nw = wa + wb;
    cL[a] = (wa * cL[a] + wb * cL[b]) / nw;
    cA[a] = (wa * cA[a] + wb * cA[b]) / nw;
    cB[a] = (wa * cB[a] + wb * cB[b]) / nw;
    cW[a] = nw;
    active.splice(bestJ, 1);
  }
  const k = active.length;
  const centroids = new Float64Array(k * 3);
  for (let idx = 0; idx < k; idx++) {
    const c = active[idx], co = idx * 3;
    centroids[co] = cL[c]; centroids[co + 1] = cA[c]; centroids[co + 2] = cB[c];
  }
  return { centroids, k };
}

function buildOklabCoreset(labs, wArr, n, B = 13) {
  let minL = Infinity, maxL = -Infinity, minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
  for (let i = 0; i < n; i++) {
    const o = i * 3, L = labs[o], a = labs[o + 1], b = labs[o + 2];
    if (L < minL) minL = L; if (L > maxL) maxL = L;
    if (a < minA) minA = a; if (a > maxA) maxA = a;
    if (b < minB) minB = b; if (b > maxB) maxB = b;
  }
  const spanL = maxL - minL, spanA = maxA - minA, spanB = maxB - minB;
  const sL = spanL > 1e-12 ? (B - 1e-9) / spanL : 0;
  const sA = spanA > 1e-12 ? (B - 1e-9) / spanA : 0;
  const sB = spanB > 1e-12 ? (B - 1e-9) / spanB : 0;
  const cells = B * B * B;
  const cw = new Float64Array(cells), cL = new Float64Array(cells), cA = new Float64Array(cells), cB = new Float64Array(cells);

  for (let i = 0; i < n; i++) {
    const o = i * 3, L = labs[o], a = labs[o + 1], b = labs[o + 2], w = wArr[i];
    const qL = sL > 0 ? Math.min(B - 1, Math.max(0, ((L - minL) * sL) | 0)) : 0;
    const qA = sA > 0 ? Math.min(B - 1, Math.max(0, ((a - minA) * sA) | 0)) : 0;
    const qB = sB > 0 ? Math.min(B - 1, Math.max(0, ((b - minB) * sB) | 0)) : 0;
    const idx = (qL * B + qA) * B + qB;
    cw[idx] += w; cL[idx] += w * L; cA[idx] += w * a; cB[idx] += w * b;
  }

  let m = 0;
  for (let idx = 0; idx < cells; idx++) if (cw[idx] > 0) m++;
  const outLabs = new Float64Array(m * 3), outW = new Float64Array(m);
  let p = 0;
  for (let idx = 0; idx < cells; idx++) {
    const w = cw[idx];
    if (w > 0) {
      const o = p * 3;
      outLabs[o] = cL[idx] / w; outLabs[o + 1] = cA[idx] / w; outLabs[o + 2] = cB[idx] / w;
      outW[p++] = w;
    }
  }
  return { labs: outLabs, wArr: outW, n: m };
}

function exactWeightedSSE(labs, wArr, n, centroids, k) {
  let sse = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 3, pL = labs[o], pA = labs[o + 1], pB = labs[o + 2];
    let best = Infinity;
    for (let c = 0; c < k; c++) {
      const co = c * 3, dL = pL - centroids[co], dA = pA - centroids[co + 1], dB = pB - centroids[co + 2];
      const d = dL * dL + dA * dA + dB * dB;
      if (d < best) best = d;
    }
    sse += wArr[i] * best;
  }
  return sse;
}

const _lloydLab = new Float64Array(3);
function runFlatLloyd(labs, wArr, n, centroids, k, maxIter, ws, projectGamut = false) {
  const { assign, upper, lower, sumL, sumA, sumB, sumW, drift, halfMin } = ws;

  for (let i = 0; i < n; i++) {
    const o = i * 3, pL = labs[o], pA = labs[o + 1], pB = labs[o + 2];
    let best = 0, d1 = Infinity, d2 = Infinity;
    for (let c = 0; c < k; c++) {
      const co = c * 3, dL = pL - centroids[co], dA = pA - centroids[co + 1], dB = pB - centroids[co + 2];
      const d = dL * dL + dA * dA + dB * dB;
      if (d < d1) { d2 = d1; d1 = d; best = c; }
      else if (d < d2) { d2 = d; }
    }
    assign[i] = best; upper[i] = Math.sqrt(d1); lower[i] = Math.sqrt(d2);
  }

  for (let it = 0; it < maxIter; it++) {
    sumL.fill(0, 0, k); sumA.fill(0, 0, k); sumB.fill(0, 0, k); sumW.fill(0, 0, k);
    for (let i = 0; i < n; i++) {
      const c = assign[i], w = wArr[i], o = i * 3;
      sumL[c] += labs[o] * w; sumA[c] += labs[o + 1] * w; sumB[c] += labs[o + 2] * w; sumW[c] += w;
    }

    let reseeded = false;
    for (let c = 0; c < k; c++) {
      if (sumW[c] === 0) {
        let bestIdx = -1, bestScore = -1;
        for (let i = 0; i < n; i++) {
          const o = i * 3, co = assign[i] * 3;
          const dL = labs[o] - centroids[co], dA = labs[o + 1] - centroids[co + 1], dB = labs[o + 2] - centroids[co + 2];
          const sc = wArr[i] * (dL * dL + dA * dA + dB * dB);
          if (sc > bestScore) { bestScore = sc; bestIdx = i; }
        }
        if (bestIdx >= 0 && bestScore > 1e-14) {
          const o = bestIdx * 3, co = c * 3;
          const dL = labs[o] - centroids[co], dA = labs[o + 1] - centroids[co + 1], dB = labs[o + 2] - centroids[co + 2];
          drift[c] = Math.sqrt(dL * dL + dA * dA + dB * dB);
          centroids[co] = labs[o]; centroids[co + 1] = labs[o + 1]; centroids[co + 2] = labs[o + 2];
          reseeded = true;
        } else {
          drift[c] = 0;
        }
      }
    }

    let move2 = 0, maxDrift1 = 0, maxDrift2 = 0, argMax1 = 0;
    for (let c = 0; c < k; c++) {
      const sw = sumW[c];
      if (sw > 0) {
        const co = c * 3;
        let nL = sumL[c] / sw, nA = sumA[c] / sw, nB = sumB[c] / sw;
        if (projectGamut) {
          projectOklabToGamut(nL, nA, nB, _lloydLab, 0, null);
          nL = _lloydLab[0]; nA = _lloydLab[1]; nB = _lloydLab[2];
        }
        const dL = nL - centroids[co], dA = nA - centroids[co + 1], dB = nB - centroids[co + 2];
        const d2 = dL * dL + dA * dA + dB * dB;
        move2 += d2;
        drift[c] = Math.sqrt(d2);
        centroids[co] = nL; centroids[co + 1] = nA; centroids[co + 2] = nB;
      }
      const d = drift[c];
      if (d > maxDrift1) { maxDrift2 = maxDrift1; maxDrift1 = d; argMax1 = c; }
      else if (d > maxDrift2) { maxDrift2 = d; }
    }
    if (!reseeded && move2 < 1e-12) break;

    for (let c = 0; c < k; c++) {
      const co = c * 3, cL = centroids[co], cA = centroids[co + 1], cB = centroids[co + 2];
      let minD2 = Infinity;
      for (let j = 0; j < k; j++) {
        if (j === c) continue;
        const jo = j * 3, dL = cL - centroids[jo], dA = cA - centroids[jo + 1], dB = cB - centroids[jo + 2];
        const d2 = dL * dL + dA * dA + dB * dB;
        if (d2 < minD2) minD2 = d2;
      }
      halfMin[c] = 0.5 * Math.sqrt(minD2);
    }

    for (let i = 0; i < n; i++) {
      const a = assign[i];
      let u = upper[i] + drift[a];
      const l = lower[i] - (a === argMax1 ? maxDrift2 : maxDrift1);
      const mBound = l > halfMin[a] ? l : halfMin[a];
      if (u > mBound) {
        const o = i * 3, pL = labs[o], pA = labs[o + 1], pB = labs[o + 2];
        const ao = a * 3, aL = pL - centroids[ao], aA = pA - centroids[ao + 1], aB = pB - centroids[ao + 2];
        u = Math.sqrt(aL * aL + aA * aA + aB * aB);
        if (u > mBound) {
          let best = a, d1 = u * u, d2 = Infinity;
          for (let c = 0; c < k; c++) {
            if (c === a) continue;
            const co = c * 3, dL = pL - centroids[co], dA = pA - centroids[co + 1], dB = pB - centroids[co + 2];
            const d = dL * dL + dA * dA + dB * dB;
            if (d < d1) { d2 = d1; d1 = d; best = c; }
            else if (d < d2) { d2 = d; }
          }
          assign[i] = best; upper[i] = Math.sqrt(d1); lower[i] = Math.sqrt(d2);
        } else {
          upper[i] = u; lower[i] = l;
        }
      } else {
        upper[i] = u; lower[i] = l;
      }
    }
  }
}

function runHartiganWong(labs, wArr, n, centroids, k, maxPasses, ws) {
  if (k <= 1) return;
  const { assign, sumW, sumL, sumA, sumB, live, nextLive } = ws;
  sumW.fill(0, 0, k); sumL.fill(0, 0, k); sumA.fill(0, 0, k); sumB.fill(0, 0, k);

  for (let i = 0; i < n; i++) {
    const o = i * 3, pL = labs[o], pA = labs[o + 1], pB = labs[o + 2];
    let best = 0, bd = Infinity;
    for (let c = 0; c < k; c++) {
      const co = c * 3, dL = pL - centroids[co], dA = pA - centroids[co + 1], dB = pB - centroids[co + 2];
      const d = dL * dL + dA * dA + dB * dB;
      if (d < bd) { bd = d; best = c; }
    }
    assign[i] = best;
    const w = wArr[i];
    sumW[best] += w; sumL[best] += w * pL; sumA[best] += w * pA; sumB[best] += w * pB;
  }
  for (let c = 0; c < k; c++) {
    const sw = sumW[c];
    if (sw > 0) {
      const co = c * 3;
      centroids[co] = sumL[c] / sw; centroids[co + 1] = sumA[c] / sw; centroids[co + 2] = sumB[c] / sw;
    }
  }

  live.fill(1, 0, k);
  for (let pass = 0; pass < maxPasses; pass++) {
    nextLive.fill(0, 0, k);
    let transfers = 0;

    for (let i = 0; i < n; i++) {
      const a = assign[i], w = wArr[i], wa = sumW[a];
      const waNew = wa - w;
      if (waNew <= 1e-15 * wa) continue;

      const o = i * 3, pL = labs[o], pA = labs[o + 1], pB = labs[o + 2];
      const ao = a * 3;
      const aL = pL - centroids[ao], aA = pA - centroids[ao + 1], aB = pB - centroids[ao + 2];
      const remBenefit = (wa / waNew) * (aL * aL + aA * aA + aB * aB);
      const aLive = live[a];

      let bestB = -1, bestCost = remBenefit - 1e-12;
      for (let b = 0; b < k; b++) {
        if (b === a) continue;
        if (!aLive && !live[b]) continue;
        const wb = sumW[b];
        if (wb <= 0) {
          if (0 < bestCost) { bestCost = 0; bestB = b; }
          continue;
        }
        const bo = b * 3;
        const bL = pL - centroids[bo], bA = pA - centroids[bo + 1], bB = pB - centroids[bo + 2];
        const insCost = (wb / (wb + w)) * (bL * bL + bA * bA + bB * bB);
        if (insCost < bestCost) { bestCost = insCost; bestB = b; }
      }

      if (bestB >= 0) {
        const b = bestB;
        assign[i] = b;
        sumW[a] = waNew;
        sumL[a] -= w * pL; sumA[a] -= w * pA; sumB[a] -= w * pB;
        centroids[ao] = sumL[a] / waNew; centroids[ao + 1] = sumA[a] / waNew; centroids[ao + 2] = sumB[a] / waNew;
        const wbNew = sumW[b] + w;
        sumW[b] = wbNew;
        sumL[b] += w * pL; sumA[b] += w * pA; sumB[b] += w * pB;
        const bo = b * 3;
        centroids[bo] = sumL[b] / wbNew; centroids[bo + 1] = sumA[b] / wbNew; centroids[bo + 2] = sumB[b] / wbNew;
        live[a] = 1; live[b] = 1; nextLive[a] = 1; nextLive[b] = 1;
        transfers++;
      }
    }
    if (transfers === 0) break;
    for (let c = 0; c < k; c++) live[c] = nextLive[c];
  }

  sumW.fill(0, 0, k); sumL.fill(0, 0, k); sumA.fill(0, 0, k); sumB.fill(0, 0, k);
  for (let i = 0; i < n; i++) {
    const c = assign[i], w = wArr[i], o = i * 3;
    sumW[c] += w; sumL[c] += w * labs[o]; sumA[c] += w * labs[o + 1]; sumB[c] += w * labs[o + 2];
  }
  for (let c = 0; c < k; c++) {
    const sw = sumW[c];
    if (sw > 0) {
      const co = c * 3;
      centroids[co] = sumL[c] / sw; centroids[co + 1] = sumA[c] / sw; centroids[co + 2] = sumB[c] / sw;
    }
  }
}

function runSwapTeleport(labs, wArr, n, centroids, k, maxRounds, ws) {
  if (k < 2 || n <= k) return exactWeightedSSE(labs, wArr, n, centroids, k);
  let bestSSE = exactWeightedSSE(labs, wArr, n, centroids, k);
  const assign = new Int32Array(n);
  const utility = new Float64Array(k);
  const clusterSSE = new Float64Array(k);
  const clusterCount = new Int32Array(k);
  const indices = new Int32Array(n);
  const proj = new Float64Array(n);
  const eigBuf = new Float64Array(3);
  const trial = new Float64Array(k * 3);
  const bestRound = new Float64Array(k * 3);

  for (let round = 0; round < maxRounds; round++) {
    utility.fill(0); clusterSSE.fill(0); clusterCount.fill(0);
    let maxErrIdx = -1, maxErrScore = -1;

    for (let i = 0; i < n; i++) {
      const o = i * 3, pL = labs[o], pA = labs[o + 1], pB = labs[o + 2];
      let c1 = 0, d1 = Infinity, d2 = Infinity;
      for (let c = 0; c < k; c++) {
        const co = c * 3, dL = pL - centroids[co], dA = pA - centroids[co + 1], dB = pB - centroids[co + 2];
        const d = dL * dL + dA * dA + dB * dB;
        if (d < d1) { d2 = d1; d1 = d; c1 = c; }
        else if (d < d2) { d2 = d; }
      }
      assign[i] = c1;
      const w = wArr[i];
      utility[c1] += w * (d2 - d1);
      const err = w * d1;
      clusterSSE[c1] += err;
      clusterCount[c1]++;
      if (err > maxErrScore) { maxErrScore = err; maxErrIdx = i; }
    }

    const rOrder = Array.from({ length: k }, (_, c) => c).sort((a, b) => utility[a] - utility[b] || a - b);
    const sOrder = Array.from({ length: k }, (_, c) => c).sort((a, b) => clusterSSE[b] - clusterSSE[a] || a - b);
    const nR = Math.min(3, k), nS = Math.min(3, k);

    const splits = new Array(nS);
    for (let si = 0; si < nS; si++) {
      const s = sOrder[si];
      if (clusterCount[s] < 2) { splits[si] = null; continue; }
      let len = 0;
      for (let i = 0; i < n; i++) if (assign[i] === s) indices[len++] = i;
      const sp = computePcaOtsuSplit(labs, wArr, indices, proj, 0, len, eigBuf);
      if (sp.gain <= 1e-15 || sp.splitPos <= 0 || sp.splitPos >= len) { splits[si] = null; continue; }
      let w1 = 0, l1 = 0, a1 = 0, b1 = 0, w2 = 0, l2 = 0, a2 = 0, b2 = 0;
      for (let p = 0; p < sp.splitPos; p++) {
        const idx = indices[p], w = wArr[idx], o = idx * 3;
        w1 += w; l1 += w * labs[o]; a1 += w * labs[o + 1]; b1 += w * labs[o + 2];
      }
      for (let p = sp.splitPos; p < len; p++) {
        const idx = indices[p], w = wArr[idx], o = idx * 3;
        w2 += w; l2 += w * labs[o]; a2 += w * labs[o + 1]; b2 += w * labs[o + 2];
      }
      splits[si] = {
        s, gain: sp.gain,
        c1L: l1 / w1, c1A: a1 / w1, c1B: b1 / w1,
        c2L: l2 / w2, c2A: a2 / w2, c2B: b2 / w2
      };
    }

    let roundBestSSE = bestSSE - 1e-12 * Math.max(1e-12, bestSSE);
    let improved = false;

    for (let ri = 0; ri < nR; ri++) {
      const r = rOrder[ri];
      for (let si = 0; si < nS; si++) {
        const sp = splits[si];
        if (!sp || sp.s === r) continue;
        if (sp.gain < 0.35 * utility[r]) continue;
        trial.set(centroids);
        const so = sp.s * 3, ro = r * 3;
        trial[so] = sp.c1L; trial[so + 1] = sp.c1A; trial[so + 2] = sp.c1B;
        trial[ro] = sp.c2L; trial[ro + 1] = sp.c2A; trial[ro + 2] = sp.c2B;
        runFlatLloyd(labs, wArr, n, trial, k, 10, ws, false);
        runHartiganWong(labs, wArr, n, trial, k, 4, ws);
        const candSSE = exactWeightedSSE(labs, wArr, n, trial, k);
        if (candSSE < roundBestSSE) {
          roundBestSSE = candSSE;
          bestRound.set(trial);
          improved = true;
        }
      }
    }

    if (maxErrIdx >= 0 && maxErrScore > 1e-15) {
      const r = rOrder[0], ro = r * 3, po = maxErrIdx * 3;
      trial.set(centroids);
      trial[ro] = labs[po]; trial[ro + 1] = labs[po + 1]; trial[ro + 2] = labs[po + 2];
      runFlatLloyd(labs, wArr, n, trial, k, 10, ws, false);
      runHartiganWong(labs, wArr, n, trial, k, 4, ws);
      const candSSE = exactWeightedSSE(labs, wArr, n, trial, k);
      if (candSSE < roundBestSSE) {
        roundBestSSE = candSSE;
        bestRound.set(trial);
        improved = true;
      }
    }

    if (!improved) break;
    centroids.set(bestRound);
    bestSSE = roundBestSSE;
  }
  return bestSSE;
}

// Gamut-Feasible Projected Gauss-Newton + Strictly-Gated Dual-Optimal RGB8 Boundary Nudge
// Strictly preserves H108 baseline dominance and M0112 continuous MSE non-regression while minimizing mseRgb8!
function finalizeGamutAndRgb8(labs, wArr, n, centroids, k, baselineCentroids, baselineK, ws) {
  // Step 1: Exact PGN sRGB-gamut projection + in-loop gamut-feasible Lloyd if any centroid was outside gamut
  let anyOut = false;
  const palRgb = new Array(k);
  const palLab = new Float64Array(k * 3);
  for (let c = 0; c < k; c++) {
    const co = c * 3, rgb = [0, 0, 0];
    if (projectOklabToGamut(centroids[co], centroids[co + 1], centroids[co + 2], palLab, co, rgb)) anyOut = true;
    palRgb[c] = rgb;
  }
  if (anyOut) {
    const trial = new Float64Array(palLab);
    runFlatLloyd(labs, wArr, n, trial, k, 6, ws, true);
    if (exactWeightedSSE(labs, wArr, n, trial, k) <= exactWeightedSSE(labs, wArr, n, palLab, k)) {
      palLab.set(trial);
    }
    for (let c = 0; c < k; c++) {
      const co = c * 3;
      projectOklabToGamut(palLab[co], palLab[co + 1], palLab[co + 2], palLab, co, palRgb[c]);
    }
  }

  // Gamut-feasible baseline comparison (ensures returned palette never exceeds gamut-projected Candidate 0)
  const baseRgb = new Array(baselineK);
  const baseLab = new Float64Array(baselineK * 3);
  for (let c = 0; c < baselineK; c++) {
    const co = c * 3;
    const rgb = labToRgb([baselineCentroids[co], baselineCentroids[co + 1], baselineCentroids[co + 2]]);
    baseRgb[c] = rgb;
    srgbToLabInto(rgb[0], rgb[1], rgb[2], baseLab, co);
  }
  const gamutBaselineSSE = exactWeightedSSE(labs, wArr, n, baseLab, baselineK);

  // Step 2: Evaluate exact continuous and RGB8-rounded full-N SSEs
  const inv255 = 1 / 255;
  const palRgb8Lab = new Float64Array(k * 3);
  for (let c = 0; c < k; c++) {
    const rgb = palRgb[c], co = c * 3;
    srgbToLabInto(rgb[0], rgb[1], rgb[2], palLab, co);
    srgbToLabInto(Math.round(rgb[0] * 255) * inv255, Math.round(rgb[1] * 255) * inv255, Math.round(rgb[2] * 255) * inv255, palRgb8Lab, co);
  }
  let curLabSSE = exactWeightedSSE(labs, wArr, n, palLab, k);
  if (curLabSSE > gamutBaselineSSE + 1e-15 * gamutBaselineSSE && baselineK === k) {
    for (let c = 0; c < k; c++) {
      const co = c * 3, rgb = baseRgb[c];
      palRgb[c] = rgb;
      palLab[co] = baseLab[co]; palLab[co + 1] = baseLab[co + 1]; palLab[co + 2] = baseLab[co + 2];
      srgbToLabInto(Math.round(rgb[0] * 255) * inv255, Math.round(rgb[1] * 255) * inv255, Math.round(rgb[2] * 255) * inv255, palRgb8Lab, co);
    }
    curLabSSE = gamutBaselineSSE;
  }
  let curRgb8SSE = exactWeightedSSE(labs, wArr, n, palRgb8Lab, k);
  const baselineSSE = gamutBaselineSSE;

  // Step 3: Per-centroid RGB8 8-corner check with minimal-shift boundary nudge, strictly gated on FULL-N SSE!
  const candLab = new Float64Array(3);
  for (let c = 0; c < k; c++) {
    const co = c * 3, tL = palLab[co], tA = palLab[co + 1], tB = palLab[co + 2];
    const rgb = palRgb[c];
    const r0 = Math.round(rgb[0] * 255), g0 = Math.round(rgb[1] * 255), b0 = Math.round(rgb[2] * 255);
    const rf = Math.floor(rgb[0] * 255), gf = Math.floor(rgb[1] * 255), bf = Math.floor(rgb[2] * 255);
    const rc = Math.min(255, rf + 1), gc = Math.min(255, gf + 1), bc = Math.min(255, bf + 1);

    let bestD = (palRgb8Lab[co] - tL) ** 2 + (palRgb8Lab[co + 1] - tA) ** 2 + (palRgb8Lab[co + 2] - tB) ** 2;
    let br = r0, bg = g0, bb = b0;

    const rSet = rf === rc ? [rf] : [rf, rc];
    const gSet = gf === gc ? [gf] : [gf, gc];
    const bSet = bf === bc ? [bf] : [bf, bc];
    for (let ir = 0; ir < rSet.length; ir++) {
      const qr = rSet[ir];
      for (let ig = 0; ig < gSet.length; ig++) {
        const qg = gSet[ig];
        for (let ib = 0; ib < bSet.length; ib++) {
          const qb = bSet[ib];
          if (qr === r0 && qg === g0 && qb === b0) continue;
          srgbToLabInto(qr * inv255, qg * inv255, qb * inv255, candLab, 0);
          const d = (candLab[0] - tL) ** 2 + (candLab[1] - tA) ** 2 + (candLab[2] - tB) ** 2;
          if (d < bestD - 1e-18) { bestD = d; br = qr; bg = qg; bb = qb; }
        }
      }
    }

    if (br !== r0 || bg !== g0 || bb !== b0) {
      const nr = Math.max(0, Math.min(1, br === r0 ? rgb[0] : (br > r0 ? (r0 + 0.500001) * inv255 : (r0 - 0.500001) * inv255)));
      const ng = Math.max(0, Math.min(1, bg === g0 ? rgb[1] : (bg > g0 ? (g0 + 0.500001) * inv255 : (g0 - 0.500001) * inv255)));
      const nb = Math.max(0, Math.min(1, bb === b0 ? rgb[2] : (bb > b0 ? (b0 + 0.500001) * inv255 : (b0 - 0.500001) * inv255)));

      const oldL = palLab[co], oldA = palLab[co + 1], oldB = palLab[co + 2];
      const old8L = palRgb8Lab[co], old8A = palRgb8Lab[co + 1], old8B = palRgb8Lab[co + 2];
      srgbToLabInto(nr, ng, nb, palLab, co);
      srgbToLabInto(br * inv255, bg * inv255, bb * inv255, palRgb8Lab, co);

      const newLabSSE = exactWeightedSSE(labs, wArr, n, palLab, k);
      const newRgb8SSE = exactWeightedSSE(labs, wArr, n, palRgb8Lab, k);
      const rgb8Gain = curRgb8SSE - newRgb8SSE;
      const labDelta = newLabSSE - curLabSSE;

      // Strict triple gate: (1) full-N RGB8 strictly improves, (2) never exceeds baselineSSE (H108),
      // (3) continuous drift is tiny (< 1e-4 relative AND < 0.25 * rgb8Gain, respecting M0112!)
      if (rgb8Gain > 1e-14 * curRgb8SSE &&
          newLabSSE <= baselineSSE &&
          labDelta <= 0.25 * rgb8Gain &&
          labDelta <= 1e-4 * curLabSSE) {
        rgb[0] = nr; rgb[1] = ng; rgb[2] = nb;
        curLabSSE = newLabSSE;
        curRgb8SSE = newRgb8SSE;
      } else {
        palLab[co] = oldL; palLab[co + 1] = oldA; palLab[co + 2] = oldB;
        palRgb8Lab[co] = old8L; palRgb8Lab[co + 1] = old8A; palRgb8Lab[co + 2] = old8B;
      }
    }
  }
  return palRgb;
}

export function fitPalette(colors, weights, count = 4) {
  const rawN = colors.length;
  if (!rawN || rawN > 100000 || !Number.isInteger(count) || count < 2 || count > 16) throw new Error('Palette needs samples and 2–16 colors');
  if (weights.length !== rawN) throw new Error('Invalid sample areas');

  let posCount = 0, maxW = 0;
  for (let i = 0; i < rawN; i++) {
    const w = weights[i];
    if (!Number.isFinite(w) || w < 0) throw new Error('Invalid sample areas');
    if (w > 0) { posCount++; if (w > maxW) maxW = w; }
  }
  if (posCount === 0) throw new Error('Invalid sample areas');

  for (let i = 0; i < rawN; i++) {
    const rgb = colors[i];
    if (rgb.length !== 3) throw new Error('Invalid source color');
    const r = rgb[0], g = rgb[1], b = rgb[2];
    if (!Number.isFinite(r) || r < 0 || r > 1 || !Number.isFinite(g) || g < 0 || g > 1 || !Number.isFinite(b) || b < 0 || b > 1) {
      throw new Error('Invalid source color');
    }
  }

  const uniqRgb = [];
  let tooManyUniq = false;
  for (let i = 0; i < rawN; i++) {
    if (weights[i] === 0) continue;
    const rgb = colors[i], r = rgb[0], g = rgb[1], b = rgb[2];
    let found = false;
    for (let u = 0; u < uniqRgb.length; u++) {
      const q = uniqRgb[u];
      if (q[0] === r && q[1] === g && q[2] === b) { found = true; break; }
    }
    if (!found) {
      if (uniqRgb.length >= count) { tooManyUniq = true; break; }
      uniqRgb.push([r, g, b]);
    }
  }
  if (!tooManyUniq) return uniqRgb;

  const labs = new Float64Array(posCount * 3);
  const wArr = new Float64Array(posCount);
  let pIdx = 0;
  for (let i = 0; i < rawN; i++) {
    const w = weights[i];
    if (w === 0) continue;
    const rgb = colors[i];
    srgbToLabInto(rgb[0], rgb[1], rgb[2], labs, pIdx * 3);
    wArr[pIdx] = w / maxW;
    pIdx++;
  }

  const fullWs = getFitWorkspace(0, posCount, count);
  const useCoreset = posCount > 768;
  const search = useCoreset ? buildOklabCoreset(labs, wArr, posCount, 14) : { labs, wArr, n: posCount };
  const searchWs = useCoreset ? getFitWorkspace(1, search.n, count) : fullWs;

  const runSingle = (name, sLabs, sW, sN, lloydIters, ws) => {
    let init;
    if (name === 'ff') init = initFarthestFirst(sLabs, sW, sN, count);
    else if (name === 'pca') init = initPcaBisect(sLabs, sW, sN, count);
    else if (name === 'wu') init = initWuOklab(sLabs, sW, sN, count);
    else if (name === 'gkm') init = initGlobalKMeans(sLabs, sW, sN, count, ws);
    else if (name === 'qkm0') init = initQuantileKMeansPP(sLabs, sW, sN, count, 0);
    else if (name === 'qkm1') init = initQuantileKMeansPP(sLabs, sW, sN, count, 1);
    else init = initWard(sLabs, sW, sN, count);
    runFlatLloyd(sLabs, sW, sN, init.centroids, init.k, lloydIters, ws, false);
    return init;
  };

  // Candidate 0: exact baseline farthest-first on full N (H108 dominance guarantee)
  const cand0 = runSingle('ff', labs, wArr, posCount, 24, fullWs);
  const baselineSSE = exactWeightedSSE(labs, wArr, posCount, cand0.centroids, cand0.k);
  let bestSSE = baselineSSE;
  let bestCentroids = new Float64Array(cand0.centroids);
  let bestK = cand0.k;

  const strategies = ['pca', 'wu', 'gkm', 'qkm0', 'qkm1', 'ward'];
  let bestSearchCand = null, bestSearchSSE = Infinity;
  for (let s = 0; s < strategies.length; s++) {
    const cand = runSingle(strategies[s], search.labs, search.wArr, search.n, useCoreset ? 16 : 24, searchWs);
    const sse = exactWeightedSSE(search.labs, search.wArr, search.n, cand.centroids, cand.k);
    if (useCoreset) {
      if (sse < bestSearchSSE) { bestSearchSSE = sse; bestSearchCand = cand; }
    } else {
      if (sse < bestSSE) { bestSSE = sse; bestCentroids = new Float64Array(cand.centroids); bestK = cand.k; }
    }
  }

  if (useCoreset) {
    if (bestSearchCand) {
      runHartiganWong(search.labs, search.wArr, search.n, bestSearchCand.centroids, bestSearchCand.k, 8, searchWs);
      runSwapTeleport(search.labs, search.wArr, search.n, bestSearchCand.centroids, bestSearchCand.k, Math.min(count, 6), searchWs);
      runFlatLloyd(labs, wArr, posCount, bestSearchCand.centroids, bestSearchCand.k, 24, fullWs, false);
      const fullSSE = exactWeightedSSE(labs, wArr, posCount, bestSearchCand.centroids, bestSearchCand.k);
      if (fullSSE < bestSSE) {
        bestSSE = fullSSE;
        bestCentroids = new Float64Array(bestSearchCand.centroids);
        bestK = bestSearchCand.k;
      }
    }
    const hwC = new Float64Array(bestCentroids);
    runHartiganWong(labs, wArr, posCount, hwC, bestK, 8, fullWs);
    const hwSSE = exactWeightedSSE(labs, wArr, posCount, hwC, bestK);
    if (hwSSE < bestSSE) { bestSSE = hwSSE; bestCentroids = hwC; }
  } else {
    const work = new Float64Array(bestCentroids);
    runHartiganWong(labs, wArr, posCount, work, bestK, 12, fullWs);
    const swapSSE = runSwapTeleport(labs, wArr, posCount, work, bestK, count, fullWs);
    if (swapSSE < bestSSE) { bestSSE = swapSSE; bestCentroids = work; }
  }

  return finalizeGamutAndRgb8(labs, wArr, posCount, bestCentroids, bestK, cand0.centroids, cand0.k, fullWs);
}

// =========================================================================
// Combinatorial Contrast-Aware Potts Label Optimizer (Pooled Zero-Alloc + optimizeLabelsFlat)
// =========================================================================

// Grow-only module-level scratch pools for optimizeLabels / optimizeLabelsFlat (zero state leak across calls)
let _optNCap = 0, _optMCap = 0, _optUKCap = 0;
let _optLabs, _optNodeW, _optU0, _optU1, _optNearest, _optOffsets, _optFill, _optTrial;
let _optEdgeA, _optEdgeB, _optEdgeW, _optNb, _optNbW;
let _optU, _optPal = new Float64Array(16 * 3);
// Helper pools (ICM, ComponentFlip, Peel, AlphaExp, Multiscale)
let _icmCap = 0, _icmCurQ, _icmNextQ, _icmInNext;
const _icmCand = new Uint8Array(16), _icmSameW = new Float64Array(16);
let _cfCap = 0, _cfVis, _cfQ;
const _cfDeltaU = new Float64Array(16), _cfExtW = new Float64Array(16);
let _peelNCap = 0, _peelUKCap = 0, _peelPU, _peelDegW, _peelInitDegW, _peelFixed, _peelQ, _peelFMap;
let _aeNCap = 0, _aeMCap = 0, _aeTrial, _aeCutLbl, _aeIdxMap, _aeRevMap, _aeU0, _aeU1, _aeA, _aeB, _aeW;
let _msNCap = 0, _msHCap = 0, _msTrial, _msSuperId, _msInBand, _msBandQ, _msBIdx, _msSlots;
let _msHA, _msHB, _msHW;
let _subNCap = 0, _subMCap = 0, _subUKCap = 0, _subU, _subLbl, _subNearest, _subTrial, _subOff, _subFill, _subA, _subB, _subW, _subNbr, _subNbrW;
function ensureSubWs(sn, sm, snk) {
  if (sn > _subNCap) {
    let c = _subNCap ? _subNCap : 4096; while (c < sn) c <<= 1; _subNCap = c;
    _subLbl = new Uint8Array(c);
    _subNearest = new Uint8Array(c);
    _subTrial = new Uint8Array(c);
    _subOff = new Int32Array(c + 1);
    _subFill = new Int32Array(c);
  }
  if (sm > _subMCap) {
    let c = _subMCap ? _subMCap : 8192; while (c < sm) c <<= 1; _subMCap = c;
    _subA = new Int32Array(c); _subB = new Int32Array(c); _subW = new Float64Array(c);
    _subNbr = new Int32Array(c * 2); _subNbrW = new Float64Array(c * 2);
  }
  if (snk > _subUKCap) { let c = _subUKCap ? _subUKCap : 16384; while (c < snk) c <<= 1; _subUKCap = c; _subU = new Float64Array(c); }
}

function ensureOptNodeWs(n) {
  if (n > _optNCap) {
    let cap = _optNCap ? _optNCap : 4096;
    while (cap < n) cap <<= 1;
    _optNCap = cap;
    _optLabs = new Float64Array(cap * 3);
    _optNodeW = new Float64Array(cap);
    _optU0 = new Float64Array(cap);
    _optU1 = new Float64Array(cap);
    _optNearest = new Uint8Array(cap);
    _optOffsets = new Int32Array(cap + 1);
    _optFill = new Int32Array(cap);
    _optTrial = new Uint8Array(cap);
  }
}

function ensureOptEdgeWs(m) {
  if (m > _optMCap) {
    let cap = _optMCap ? _optMCap : 8192;
    while (cap < m) cap <<= 1;
    _optMCap = cap;
    _optEdgeA = new Int32Array(cap);
    _optEdgeB = new Int32Array(cap);
    _optEdgeW = new Float64Array(cap);
    _optNb = new Int32Array(cap * 2);
    _optNbW = new Float64Array(cap * 2);
  }
}

function ensureOptUWs(nk) {
  if (nk > _optUKCap) {
    let cap = _optUKCap ? _optUKCap : 16384;
    while (cap < nk) cap <<= 1;
    _optUKCap = cap;
    _optU = new Float64Array(cap);
  }
}

function ensureIcmWs(n) {
  if (n > _icmCap) {
    let cap = _icmCap ? _icmCap : 4096;
    while (cap < n) cap <<= 1;
    _icmCap = cap;
    _icmCurQ = new Int32Array(cap);
    _icmNextQ = new Int32Array(cap);
    _icmInNext = new Uint8Array(cap);
  }
}

function ensureCfWs(n) {
  if (n > _cfCap) {
    let cap = _cfCap ? _cfCap : 4096;
    while (cap < n) cap <<= 1;
    _cfCap = cap;
    _cfVis = new Uint8Array(cap);
    _cfQ = new Int32Array(cap);
  }
}

function ensurePeelWs(n, nk) {
  if (n > _peelNCap) {
    let cap = _peelNCap ? _peelNCap : 4096;
    while (cap < n) cap <<= 1;
    _peelNCap = cap;
    _peelDegW = new Float64Array(cap);
    _peelInitDegW = new Float64Array(cap);
    _peelFixed = new Uint8Array(cap);
    _peelQ = new Int32Array(cap);
    _peelFMap = new Int32Array(cap);
  }
  if (nk > _peelUKCap) {
    let cap = _peelUKCap ? _peelUKCap : 16384;
    while (cap < nk) cap <<= 1;
    _peelUKCap = cap;
    _peelPU = new Float64Array(cap);
  }
}

function ensureAeWs(fn, fm) {
  if (fn > _aeNCap) {
    let cap = _aeNCap ? _aeNCap : 4096;
    while (cap < fn) cap <<= 1;
    _aeNCap = cap;
    _aeTrial = new Uint8Array(cap);
    _aeCutLbl = new Uint8Array(cap);
    _aeIdxMap = new Int32Array(cap);
    _aeRevMap = new Int32Array(cap);
    _aeU0 = new Float64Array(cap);
    _aeU1 = new Float64Array(cap);
  }
  if (fm > _aeMCap) {
    let cap = _aeMCap ? _aeMCap : 8192;
    while (cap < fm) cap <<= 1;
    _aeMCap = cap;
    _aeA = new Int32Array(cap);
    _aeB = new Int32Array(cap);
    _aeW = new Float64Array(cap);
  }
}

function ensureMsWs(n, hCap) {
  if (n > _msNCap) {
    let cap = _msNCap ? _msNCap : n;
    while (cap < n) cap <<= 1;
    _msNCap = cap;
    _msTrial = new Uint8Array(cap);
    _msSuperId = new Int32Array(cap);
    _msInBand = new Uint8Array(cap);
    _msBandQ = new Int32Array(cap);
    _msBIdx = new Int32Array(cap).fill(-1);
  }
  if (hCap > _msHCap) {
    let cap = _msHCap ? _msHCap : hCap;
    while (cap < hCap) cap <<= 1;
    _msHCap = cap;
    _msHA = new Int32Array(cap).fill(-1);
    _msHB = new Int32Array(cap);
    _msHW = new Float64Array(cap);
    _msSlots = new Int32Array(cap);
  }
}

function computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, labels) {
  let sum = 0, comp = 0;
  for (let i = 0; i < n; i++) {
    const v = U[i * count + labels[i]];
    const t = sum + v;
    comp += sum >= v ? (sum - t) + v : (v - t) + sum;
    sum = t;
  }
  for (let e = 0; e < m; e++) {
    if (labels[edgeA[e]] !== labels[edgeB[e]]) {
      const v = edgeW[e];
      const t = sum + v;
      comp += sum >= v ? (sum - t) + v : (v - t) + sum;
      sum = t;
    }
  }
  return sum + comp;
}

function computeBinaryEnergy(n, u0, u1, m, edgeA, edgeB, edgeW, labels) {
  let sum = 0, comp = 0;
  for (let i = 0; i < n; i++) {
    const v = labels[i] === 0 ? u0[i] : u1[i];
    const t = sum + v;
    comp += sum >= v ? (sum - t) + v : (v - t) + sum;
    sum = t;
  }
  for (let e = 0; e < m; e++) {
    if (labels[edgeA[e]] !== labels[edgeB[e]]) {
      const v = edgeW[e];
      const t = sum + v;
      comp += sum >= v ? (sum - t) + v : (v - t) + sum;
      sum = t;
    }
  }
  return sum + comp;
}

// H023: Exact O(n+m) Connected-Component Collective Flip Preconditioner
function runComponentFlip(n, count, U, offsets, neighbor, neighborW, labels, maxPasses) {
  ensureCfWs(n);
  const visited = _cfVis, bfsQ = _cfQ, deltaU = _cfDeltaU, extW = _cfExtW;
  let totalFlips = 0;

  for (let pass = 0; pass < maxPasses; pass++) {
    visited.fill(0, 0, n);
    let passFlips = 0;
    for (let start = 0; start < n; start++) {
      if (visited[start]) continue;
      const oldL = labels[start];
      visited[start] = 1;
      bfsQ[0] = start;
      let qh = 0, qt = 1;
      for (let l = 0; l < count; l++) { deltaU[l] = 0; extW[l] = 0; }
      let hasExt = false;

      while (qh < qt) {
        const u = bfsQ[qh++];
        const base = u * count;
        const uOld = U[base + oldL];
        if (count === 4) {
          deltaU[0] += U[base] - uOld;
          deltaU[1] += U[base + 1] - uOld;
          deltaU[2] += U[base + 2] - uOld;
          deltaU[3] += U[base + 3] - uOld;
        } else {
          for (let l = 0; l < count; l++) deltaU[l] += U[base + l] - uOld;
        }
        const from = offsets[u], to = offsets[u + 1];
        for (let k = from; k < to; k++) {
          const w = neighborW[k];
          if (w <= 0) continue;
          const v = neighbor[k];
          const lv = labels[v];
          if (lv === oldL) {
            if (!visited[v]) { visited[v] = 1; bfsQ[qt++] = v; }
          } else {
            extW[lv] += w;
            hasExt = true;
          }
        }
      }

      if (!hasExt && qt === n) continue;
      let bestL = oldL, bestDelta = -1e-12;
      for (let l = 0; l < count; l++) {
        if (l === oldL) continue;
        const d = deltaU[l] - extW[l];
        if (d < bestDelta) { bestDelta = d; bestL = l; }
      }
      if (bestL !== oldL) {
        for (let k = 0; k < qt; k++) labels[bfsQ[k]] = bestL;
        passFlips += qt;
      }
    }
    totalFlips += passFlips;
    if (!passFlips) break;
  }
  return totalFlips;
}

// H017: Active-Frontier Queue-Driven ICM Polish
function runActiveICM(n, count, U, nearestLbl, offsets, neighbor, neighborW, labels, passes, m, edgeA, edgeB, edgeW, energies, curE) {
  ensureIcmWs(n);
  const candidates = _icmCand, sameW = _icmSameW;
  let curQ = _icmCurQ, nextQ = _icmNextQ;
  const inNext = _icmInNext;
  let curLen = 0;

  for (let i = 0; i < n; i++) {
    const cur = labels[i];
    if (cur !== nearestLbl[i]) { curQ[curLen++] = i; continue; }
    const from = offsets[i], to = offsets[i + 1];
    for (let k = from; k < to; k++) {
      if (neighborW[k] > 0 && labels[neighbor[k]] !== cur) { curQ[curLen++] = i; break; }
    }
  }

  let totalChanged = 0;
  for (let pass = 0; pass < passes && curLen > 0; pass++) {
    let changes = 0, nextLen = 0, passDelta = 0;
    const rev = (pass & 1) === 1;
    for (let idx = 0; idx < curLen; idx++) {
      const i = rev ? curQ[curLen - 1 - idx] : curQ[idx];
      const from = offsets[i], to = offsets[i + 1], current = labels[i];
      let seen = 1 << current, total = 1;
      candidates[0] = current;
      const near = nearestLbl[i];
      if (!(seen & (1 << near))) { seen |= 1 << near; candidates[total++] = near; }
      for (let k = from; k < to; k++) {
        const l = labels[neighbor[k]];
        sameW[l] += neighborW[k];
        if (!(seen & (1 << l))) { seen |= 1 << l; candidates[total++] = l; }
      }
      if (total > 1) {
        const base = i * count;
        const curVal = U[base + current] - sameW[current];
        let best = current, bestVal = curVal;
        for (let c = 1; c < total; c++) {
          const l = candidates[c];
          const val = U[base + l] - sameW[l];
          if (val < bestVal - 1e-12) { best = l; bestVal = val; }
        }
        if (best !== current) {
          labels[i] = best;
          passDelta += bestVal - curVal;
          changes++;
          for (let k = from; k < to; k++) {
            if (neighborW[k] > 0) {
              const nb = neighbor[k];
              if (!inNext[nb]) { inNext[nb] = 1; nextQ[nextLen++] = nb; }
            }
          }
        }
      }
      for (let c = 0; c < total; c++) sameW[candidates[c]] = 0;
    }
    if (!changes) break;
    totalChanged += changes;
    if (passDelta < 0) {
      curE += passDelta;
      energies.push(curE);
    }
    for (let k = 0; k < nextLen; k++) inNext[nextQ[k]] = 0;
    const tmp = curQ; curQ = nextQ; nextQ = tmp;
    curLen = nextLen;
  }
  if (totalChanged > 0) {
    const exactE = computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, labels);
    if (exactE <= curE + 1e-9) { curE = exactE; energies[energies.length - 1] = curE; }
  }
  return { totalChanged, curE };
}

// H012 + H013: Exact Multi-Label Kovtun/Persistency Dominance Peeling Cascade (M0104 non-negative folding)
function peelMultiLabel(n, count, U, offsets, neighbor, neighborW, labels) {
  const nk = n * count;
  ensurePeelWs(n, nk);
  const PU = _peelPU, degW = _peelDegW, initDegW = _peelInitDegW, fixedLbl = _peelFixed, peelQ = _peelQ;
  PU.set(U.subarray(0, nk));
  fixedLbl.fill(255, 0, n);
  let peelHead = 0, peelTail = 0;

  for (let i = 0; i < n; i++) {
    let dw = 0;
    const from = offsets[i], to = offsets[i + 1];
    for (let k = from; k < to; k++) dw += neighborW[k];
    degW[i] = dw;
    initDegW[i] = dw;

    const base = i * count;
    let l1 = 0, u1 = Infinity, u2 = Infinity;
    for (let l = 0; l < count; l++) {
      const v = PU[base + l];
      if (v < u1) { u2 = u1; u1 = v; l1 = l; }
      else if (v < u2) { u2 = v; }
    }
    if (dw === 0) {
      fixedLbl[i] = PU[base + labels[i]] <= u1 + 1e-12 ? labels[i] : l1;
      peelQ[peelTail++] = i;
    } else if (u2 - u1 > dw + 1e-11 * (dw + u2)) {
      fixedLbl[i] = l1;
      peelQ[peelTail++] = i;
    }
  }

  while (peelHead < peelTail) {
    const u = peelQ[peelHead++];
    const fl = fixedLbl[u];
    const from = offsets[u], to = offsets[u + 1];
    for (let k = from; k < to; k++) {
      const w = neighborW[k];
      if (w <= 0) continue;
      const v = neighbor[k];
      if (fixedLbl[v] !== 255) continue;
      const base = v * count;
      for (let l = 0; l < count; l++) if (l !== fl) PU[base + l] += w;
      let rem = degW[v] - w;
      if (rem < 0) rem = 0;
      degW[v] = rem;
      let l1 = 0, u1 = Infinity, u2 = Infinity;
      for (let l = 0; l < count; l++) {
        const val = PU[base + l];
        if (val < u1) { u2 = u1; u1 = val; l1 = l; }
        else if (val < u2) { u2 = val; }
      }
      if (rem === 0) {
        fixedLbl[v] = PU[base + labels[v]] <= u1 + 1e-12 ? labels[v] : l1;
        peelQ[peelTail++] = v;
      } else if (u2 - u1 > rem + 1e-11 * (initDegW[v] + u2)) {
        fixedLbl[v] = l1;
        peelQ[peelTail++] = v;
      }
    }
  }

  return { fixedLbl, PU, fixedCount: peelTail };
}

// Auxiliary-node-free Exact Alpha-Expansion (+ optional targeted Swap) on a compact graph (fn, fm)
const _aeTouch = new Int32Array(16), _aeLast = new Int32Array(16), _aePairW = new Float64Array(256);
function solveAlphaExpansionSubgraph(fn, count, fU, fm, fA, fB, fW, fLabels, maxSweeps, doSwap, perCutBudget) {
  ensureAeWs(fn, fm);
  const trial = _aeTrial, idxMap = _aeIdxMap, revMap = _aeRevMap;
  const subU0 = _aeU0, subU1 = _aeU1, subA = _aeA, subB = _aeB, subW = _aeW;
  const labelTouchStep = _aeTouch, labelLastRun = _aeLast;
  for (let l = 0; l < count; l++) { labelTouchStep[l] = 1; labelLastRun[l] = 0; }

  let stepCounter = 1;
  let curE = computeEnergy(fn, count, fU, fm, fA, fB, fW, fLabels);
  let totalCutSteps = 0, totalFlips = 0, cutLimited = false, converged = false;

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let sweepAccepted = 0;
    for (let alpha = 0; alpha < count; alpha++) {
      if (sweep > 0 && labelLastRun[alpha] >= labelTouchStep[alpha]) continue;

      let subN = 0;
      for (let i = 0; i < fn; i++) {
        const li = fLabels[i];
        if (li === alpha) {
          idxMap[i] = -1;
        } else {
          idxMap[i] = subN;
          revMap[subN] = i;
          const base = i * count;
          subU0[subN] = fU[base + li];
          subU1[subN] = fU[base + alpha];
          subN++;
        }
      }
      if (subN === 0) { labelLastRun[alpha] = stepCounter; continue; }

      let subM = 0;
      for (let e = 0; e < fm; e++) {
        const w = fW[e];
        if (w <= 0) continue;
        const a = fA[e], b = fB[e];
        const la = fLabels[a], lb = fLabels[b];
        if (la === alpha) {
          if (lb !== alpha) subU0[idxMap[b]] += w;
        } else if (lb === alpha) {
          subU0[idxMap[a]] += w;
        } else if (la === lb) {
          subA[subM] = idxMap[a]; subB[subM] = idxMap[b]; subW[subM] = w; subM++;
        } else {
          const hw = 0.5 * w;
          const ia = idxMap[a], ib = idxMap[b];
          subU0[ia] += hw; subU0[ib] += hw;
          subA[subM] = ia; subB[subM] = ib; subW[subM] = hw; subM++;
        }
      }

      let canImprove = false;
      for (let u = 0; u < subN; u++) {
        if (subU1[u] < subU0[u] - 1e-12) { canImprove = true; break; }
      }
      if (!canImprove) { labelLastRun[alpha] = stepCounter; continue; }

      if (subN > 100000 || subM > subN * 8) { cutLimited = true; break; }

      try {
        const cut = binaryCutFlat(subN, subU0, subU1, subA, subB, subW, { maxSteps: perCutBudget, m: subM, skipValidate: true, outLabels: _aeCutLbl });
        totalCutSteps += cut.steps;
        const cl = cut.labels;
        let moveFlips = 0;
        for (let u = 0; u < subN; u++) if (cl[u] === 1) moveFlips++;
        if (moveFlips > 0) {
          trial.set(fLabels.subarray(0, fn));
          let touchedMask = 0;
          for (let u = 0; u < subN; u++) {
            if (cl[u] === 1) {
              const idx = revMap[u];
              touchedMask |= (1 << fLabels[idx]);
              trial[idx] = alpha;
            }
          }
          const nextE = computeEnergy(fn, count, fU, fm, fA, fB, fW, trial);
          if (nextE < curE - 1e-12) {
            // Also mark labels of neighbors of flipped nodes as touched
            for (let e = 0; e < fm; e++) {
              const a = fA[e], b = fB[e];
              if (fLabels[a] !== trial[a]) touchedMask |= (1 << trial[b]);
              else if (fLabels[b] !== trial[b]) touchedMask |= (1 << trial[a]);
            }
            fLabels.set(trial.subarray(0, fn));
            curE = nextE;
            totalFlips += moveFlips;
            sweepAccepted++;
            stepCounter++;
            for (let l = 0; l < count; l++) if (l !== alpha && (touchedMask & (1 << l))) labelTouchStep[l] = stepCounter;
          }
        }
        labelLastRun[alpha] = stepCounter;
      } catch (error) {
        if (!error.message.includes('operation budget') && !error.message.includes('budget exceeded')) throw error;
        cutLimited = true;
        break;
      }
    }
    if (cutLimited || sweepAccepted === 0) { converged = !cutLimited; break; }
  }

  if (doSwap && !cutLimited && count >= 4 && totalFlips > 0 && fn <= 8192) {
    const pairW = _aePairW;
    pairW.fill(0, 0, count * count);
    for (let e = 0; e < fm; e++) {
      const w = fW[e];
      if (w <= 0) continue;
      const la = fLabels[fA[e]], lb = fLabels[fB[e]];
      if (la !== lb) {
        const lo = la < lb ? la : lb, hi = la < lb ? lb : la;
        pairW[lo * count + hi] += w;
      }
    }
    const activePairs = [];
    for (let a = 0; a < count; a++) {
      for (let b = a + 1; b < count; b++) {
        const pw = pairW[a * count + b];
        if (pw > 0) activePairs.push([a, b, pw]);
      }
    }
    activePairs.sort((x, y) => y[2] - x[2]);
    const maxPairs = Math.min(activePairs.length, 8);
    idxMap.fill(-1, 0, fn);

    for (let p = 0; p < maxPairs; p++) {
      const alpha = activePairs[p][0], beta = activePairs[p][1];
      let subN = 0;
      for (let i = 0; i < fn; i++) {
        const li = fLabels[i];
        if (li === alpha || li === beta) {
          idxMap[i] = subN; revMap[subN] = i;
          const base = i * count;
          subU0[subN] = fU[base + alpha]; subU1[subN] = fU[base + beta];
          subN++;
        }
      }
      if (subN < 2) {
        for (let u = 0; u < subN; u++) idxMap[revMap[u]] = -1;
        continue;
      }
      let subM = 0;
      for (let e = 0; e < fm; e++) {
        const ia = idxMap[fA[e]];
        if (ia < 0) continue;
        const ib = idxMap[fB[e]];
        if (ib < 0) continue;
        const w = fW[e];
        if (w <= 0) continue;
        subA[subM] = ia; subB[subM] = ib; subW[subM] = w; subM++;
      }
      for (let u = 0; u < subN; u++) idxMap[revMap[u]] = -1;
      if (subN > 100000 || subM > subN * 8) { cutLimited = true; continue; }
      try {
        const cut = binaryCutFlat(subN, subU0, subU1, subA, subB, subW, { maxSteps: perCutBudget, m: subM, skipValidate: true, outLabels: _aeCutLbl });
        totalCutSteps += cut.steps;
        const cl = cut.labels;
        let moveFlips = 0;
        for (let u = 0; u < subN; u++) {
          const nl = cl[u] === 0 ? alpha : beta;
          if (fLabels[revMap[u]] !== nl) moveFlips++;
        }
        if (moveFlips > 0) {
          trial.set(fLabels.subarray(0, fn));
          for (let u = 0; u < subN; u++) trial[revMap[u]] = cl[u] === 0 ? alpha : beta;
          const nextE = computeEnergy(fn, count, fU, fm, fA, fB, fW, trial);
          if (nextE < curE - 1e-12) {
            fLabels.set(trial.subarray(0, fn));
            curE = nextE;
            totalFlips += moveFlips;
          }
        }
      } catch (error) {
        if (!error.message.includes('operation budget') && !error.message.includes('budget exceeded')) throw error;
        cutLimited = true;
        break;
      }
    }
  }

  return { totalCutSteps, totalFlips, cutLimited };
}

// H011: Contrast-Preserving Exact Variational Supernode Contraction + Tight 2-Hop Active-Frontier Band
const _msBfsQ = new Int32Array(64);
function runMultiscaleExpansion(n, count, U, labs, s2, m, edgeA, edgeB, edgeW, offsets, neighbor, neighborW, labels, curE, energies, maxSweeps) {
  let totalChanged = 0, totalCutSteps = 0, cutLimited = false;
  ensureMsWs(n, 1024);
  const trialLabels = _msTrial, superId = _msSuperId, bfsQ = _msBfsQ;
  superId.fill(-1, 0, n);

  // Step 1: Contrast-preserving supernode coarsening (same label, low color distance, capped size)
  const maxCluster = n > 120000 ? 64 : 25;
  const colorThresh2 = 1.5 * s2;
  let numSuper = 0;

  for (let start = 0; start < n; start++) {
    if (superId[start] !== -1) continue;
    const cid = numSuper++;
    const sl = labels[start];
    const s3 = start * 3, sL = labs[s3], sA = labs[s3 + 1], sB = labs[s3 + 2];
    superId[start] = cid;
    bfsQ[0] = start;
    let qh = 0, qt = 1;

    while (qh < qt && qt < maxCluster) {
      const u = bfsQ[qh++];
      const from = offsets[u], to = offsets[u + 1];
      for (let k = from; k < to && qt < maxCluster; k++) {
        if (neighborW[k] <= 0) continue;
        const v = neighbor[k];
        if (superId[v] !== -1 || labels[v] !== sl) continue;
        const v3 = v * 3;
        const dL = labs[v3] - sL, dA = labs[v3 + 1] - sA, dB = labs[v3 + 2] - sB;
        if (dL * dL + dA * dA + dB * dB <= colorThresh2) {
          superId[v] = cid;
          bfsQ[qt++] = v;
        }
      }
    }
  }

  if (numSuper < n * 0.6 && numSuper <= 65536) {
    ensureSubWs(numSuper, Math.min(m, numSuper * 8), numSuper * count);
    const cU = _subU, cLabels = _subLbl;
    cU.fill(0, 0, numSuper * count);
    if (count === 4) {
      for (let i = 0; i < n; i++) {
        const cid = superId[i];
        cLabels[cid] = labels[i];
        const cBase = cid << 2, iBase = i << 2;
        cU[cBase] += U[iBase]; cU[cBase + 1] += U[iBase + 1];
        cU[cBase + 2] += U[iBase + 2]; cU[cBase + 3] += U[iBase + 3];
      }
    } else {
      for (let i = 0; i < n; i++) {
        const cid = superId[i];
        cLabels[cid] = labels[i];
        const cBase = cid * count, iBase = i * count;
        for (let l = 0; l < count; l++) cU[cBase + l] += U[iBase + l];
      }
    }

    let hCap = 1024;
    const maxCoarseEdges = Math.min(m, numSuper * 8);
    while (hCap < maxCoarseEdges * 2 + 2) hCap <<= 1;
    ensureMsWs(n, hCap);
    const hMask = hCap - 1;
    const hA = _msHA, hB = _msHB, hW = _msHW, hSlots = _msSlots;
    let cm = 0, coarseOverflow = false;

    for (let e = 0; e < m; e++) {
      const w = edgeW[e];
      if (w <= 0) continue;
      let ca = superId[edgeA[e]], cb = superId[edgeB[e]];
      if (ca === cb) continue;
      if (ca > cb) { const tmp = ca; ca = cb; cb = tmp; }
      let slot = (Math.imul(ca, 2654435761) ^ Math.imul(cb, 2246822519)) & hMask;
      while (true) {
        const ka = hA[slot];
        if (ka === -1) {
          if (cm >= maxCoarseEdges) { coarseOverflow = true; break; }
          hA[slot] = ca; hB[slot] = cb; hW[slot] = w; hSlots[cm++] = slot;
          break;
        }
        if (ka === ca && hB[slot] === cb) {
          hW[slot] += w;
          break;
        }
        slot = (slot + 1) & hMask;
      }
      if (coarseOverflow) break;
    }

    if (!coarseOverflow && cm > 0 && cm <= numSuper * 8) {
      ensureSubWs(numSuper, cm, numSuper * count);
      const cA = _subA, cB = _subB, cW = _subW;
      for (let idx = 0; idx < cm; idx++) {
        const slot = hSlots[idx];
        cA[idx] = hA[slot]; cB[idx] = hB[slot]; cW[idx] = hW[slot];
        hA[slot] = -1;
      }
      const cRes = solveAlphaExpansionSubgraph(numSuper, count, cU, cm, cA, cB, cW, cLabels, Math.min(maxSweeps, 2), false, Math.max(2000000, numSuper * 160));
      totalCutSteps += cRes.totalCutSteps;
      if (cRes.totalFlips > 0) {
        let flips = 0;
        for (let i = 0; i < n; i++) {
          const nl = cLabels[superId[i]];
          trialLabels[i] = nl;
          if (nl !== labels[i]) flips++;
        }
        if (flips > 0) {
          const nextE = computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, trialLabels);
          if (nextE < curE - 1e-12) {
            labels.set(trialLabels.subarray(0, n));
            curE = nextE;
            energies.push(curE);
            totalChanged += flips;
          }
        }
      }
    } else {
      for (let idx = 0; idx < cm; idx++) hA[hSlots[idx]] = -1;
    }
  }

  // Step 2: Tight 2-Hop Label-Boundary-Only Active-Frontier Band Exact Alpha-Expansion!
  const inBand = _msInBand, bandQ = _msBandQ;
  let bqHead = 0, bqTail = 0;

  for (let e = 0; e < m; e++) {
    if (edgeW[e] <= 0) continue;
    const a = edgeA[e], b = edgeB[e];
    if (labels[a] !== labels[b]) {
      if (!inBand[a]) { inBand[a] = 1; bandQ[bqTail++] = a; }
      if (!inBand[b]) { inBand[b] = 1; bandQ[bqTail++] = b; }
    }
  }

  const maxBandNodes = 24000;
  for (let hop = 0; hop < 2 && bqTail < maxBandNodes; hop++) {
    const levelEnd = bqTail;
    while (bqHead < levelEnd && bqTail < maxBandNodes) {
      const u = bandQ[bqHead++];
      const from = offsets[u], to = offsets[u + 1];
      for (let k = from; k < to; k++) {
        if (neighborW[k] <= 0) continue;
        const v = neighbor[k];
        if (!inBand[v]) {
          inBand[v] = 1;
          bandQ[bqTail++] = v;
          if (bqTail >= maxBandNodes) break;
        }
      }
    }
  }

  const bn = bqTail;
  for (let u = 0; u < bn; u++) inBand[bandQ[u]] = 0;
  if (bn > 0 && bn <= 65536) {
    const bIdx = _msBIdx;
    ensureSubWs(bn, bn * 8, bn * count);
    const bU = _subU, bLabels = _subLbl;
    for (let u = 0; u < bn; u++) {
      const i = bandQ[u];
      bIdx[i] = u;
      bLabels[u] = labels[i];
      const iBase = i * count, uBase = u * count;
      for (let l = 0; l < count; l++) bU[uBase + l] = U[iBase + l];
    }

    const maxBM = bn * 8;
    const bA = _subA, bB = _subB, bW = _subW;
    let bm = 0, overflow = false;
    for (let u = 0; u < bn; u++) {
      const i = bandQ[u];
      const from = offsets[i], to = offsets[i + 1];
      const uBase = u * count;
      for (let k = from; k < to; k++) {
        const w = neighborW[k];
        if (w <= 0) continue;
        const j = neighbor[k];
        const bj = bIdx[j];
        if (bj < 0) {
          const lj = labels[j];
          for (let l = 0; l < count; l++) if (l !== lj) bU[uBase + l] += w;
        } else if (u < bj) {
          if (bm < maxBM) { bA[bm] = u; bB[bm] = bj; bW[bm] = w; bm++; }
          else { overflow = true; break; }
        }
      }
      if (overflow) break;
    }
    for (let u = 0; u < bn; u++) bIdx[bandQ[u]] = -1;

    if (bm > 0 && !overflow) {
      const bRes = solveAlphaExpansionSubgraph(bn, count, bU, bm, bA, bB, bW, bLabels, Math.min(maxSweeps, 2), false, Math.max(2000000, bn * 160));
      totalCutSteps += bRes.totalCutSteps;
      cutLimited = bRes.cutLimited;
      if (bRes.totalFlips > 0) {
        trialLabels.set(labels);
        let flips = 0;
        for (let u = 0; u < bn; u++) {
          const i = bandQ[u];
          if (trialLabels[i] !== bLabels[u]) { trialLabels[i] = bLabels[u]; flips++; }
        }
        if (flips > 0) {
          const nextE = computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, trialLabels);
          if (nextE < curE - 1e-12) {
            labels.set(trialLabels.subarray(0, n));
            curE = nextE;
            energies.push(curE);
            totalChanged += flips;
          }
        }
      }
    }
  }

  return { curE, totalChanged, totalCutSteps, cutLimited };
}

function optimizeLabelsCore(n, count, labs, pal, m, edgeA, edgeB, edgeW, weights, invAvg, strength, sigma, passes, initial, solver) {
  const s2 = sigma * sigma;
  const invS2 = 1 / s2;

  // Dedicated zero-copy fast path for count === 2 exact binary min-cut
  if (count === 2 && passes > 0 && n <= 100000 && solver !== 'icm') {
    const u0 = _optU0, u1 = _optU1;
    const p0L = pal[0], p0A = pal[1], p0B = pal[2];
    const p1L = pal[3], p1A = pal[4], p1B = pal[5];
    let labels;
    if (initial) {
      labels = new Uint8Array(initial);
      if (labels.length !== n) throw new Error('Invalid initial labels');
      for (let i = 0; i < n; i++) if (labels[i] >= 2) throw new Error('Invalid initial labels');
      if (weights) {
        const ws = invAvg * invS2;
        for (let i = 0; i < n; i++) {
          const i3 = i * 3, L = labs[i3], A = labs[i3 + 1], B = labs[i3 + 2];
          const scale = weights[i] * ws;
          const d0L = L - p0L, d0A = A - p0A, d0B = B - p0B;
          const d1L = L - p1L, d1A = A - p1A, d1B = B - p1B;
          u0[i] = scale * (d0L * d0L + d0A * d0A + d0B * d0B);
          u1[i] = scale * (d1L * d1L + d1A * d1A + d1B * d1B);
        }
      } else {
        for (let i = 0; i < n; i++) {
          const i3 = i * 3, L = labs[i3], A = labs[i3 + 1], B = labs[i3 + 2];
          const d0L = L - p0L, d0A = A - p0A, d0B = B - p0B;
          const d1L = L - p1L, d1A = A - p1A, d1B = B - p1B;
          u0[i] = invS2 * (d0L * d0L + d0A * d0A + d0B * d0B);
          u1[i] = invS2 * (d1L * d1L + d1A * d1A + d1B * d1B);
        }
      }
    } else {
      labels = new Uint8Array(n);
      if (weights) {
        const ws = invAvg * invS2;
        for (let i = 0; i < n; i++) {
          const i3 = i * 3, L = labs[i3], A = labs[i3 + 1], B = labs[i3 + 2];
          const scale = weights[i] * ws;
          const d0L = L - p0L, d0A = A - p0A, d0B = B - p0B;
          const d1L = L - p1L, d1A = A - p1A, d1B = B - p1B;
          const d0 = d0L * d0L + d0A * d0A + d0B * d0B;
          const d1 = d1L * d1L + d1A * d1A + d1B * d1B;
          u0[i] = scale * d0;
          u1[i] = scale * d1;
          labels[i] = d1 < d0 ? 1 : 0;
        }
      } else {
        for (let i = 0; i < n; i++) {
          const i3 = i * 3, L = labs[i3], A = labs[i3 + 1], B = labs[i3 + 2];
          const d0L = L - p0L, d0A = A - p0A, d0B = B - p0B;
          const d1L = L - p1L, d1A = A - p1A, d1B = B - p1B;
          const d0 = d0L * d0L + d0A * d0A + d0B * d0B;
          const d1 = d1L * d1L + d1A * d1A + d1B * d1B;
          u0[i] = invS2 * d0;
          u1[i] = invS2 * d1;
          labels[i] = d1 < d0 ? 1 : 0;
        }
      }
    }
    const initE = computeBinaryEnergy(n, u0, u1, m, edgeA, edgeB, edgeW, labels);
    const energies = [initE];
    try {
      const cut = binaryCutFlat(n, u0, u1, edgeA, edgeB, edgeW, { m, skipValidate: true });
      const nextE = computeBinaryEnergy(n, u0, u1, m, edgeA, edgeB, edgeW, cut.labels);
      let changed = 0;
      if (nextE <= initE + 1e-12) {
        const cl = cut.labels;
        for (let i = 0; i < n; i++) if (labels[i] !== cl[i]) changed++;
        labels.set(cl);
        energies.push(nextE);
      }
      return { labels, energies, changed, solver: 'binary-min-cut', cutSteps: cut.steps, cutLimited: false };
    } catch (error) {
      if (!error.message.includes('operation budget')) throw error;
    }
  }

  ensureOptUWs(n * count);
  const U = _optU, nearestLbl = _optNearest;
  if (weights) {
    const ws = invAvg * invS2;
    for (let i = 0; i < n; i++) {
      const i3 = i * 3, L = labs[i3], A = labs[i3 + 1], B = labs[i3 + 2];
      const scale = weights[i] * ws;
      const base = i * count;
      let best = 0, bestD = Infinity;
      for (let l = 0; l < count; l++) {
        const l3 = l * 3;
        const dL = L - pal[l3], dA = A - pal[l3 + 1], dB = B - pal[l3 + 2];
        const d = dL * dL + dA * dA + dB * dB;
        U[base + l] = scale * d;
        if (d < bestD) { bestD = d; best = l; }
      }
      nearestLbl[i] = best;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const i3 = i * 3, L = labs[i3], A = labs[i3 + 1], B = labs[i3 + 2];
      const base = i * count;
      let best = 0, bestD = Infinity;
      for (let l = 0; l < count; l++) {
        const l3 = l * 3;
        const dL = L - pal[l3], dA = A - pal[l3 + 1], dB = B - pal[l3 + 2];
        const d = dL * dL + dA * dA + dB * dB;
        U[base + l] = invS2 * d;
        if (d < bestD) { bestD = d; best = l; }
      }
      nearestLbl[i] = best;
    }
  }

  let labels;
  if (initial) {
    labels = new Uint8Array(initial);
    if (labels.length !== n) throw new Error('Invalid initial labels');
    for (let i = 0; i < n; i++) if (labels[i] >= count) throw new Error('Invalid initial labels');
  } else {
    labels = new Uint8Array(n);
    labels.set(nearestLbl.subarray(0, n));
  }

  let curE = computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, labels);
  const energies = [curE];
  let changed = 0;
  let cutLimited = count === 2 && passes > 0 && n <= 100000 && solver !== 'icm';

  if (passes === 0 || count === 1) {
    return { labels, energies, changed: 0, solver: 'icm', cutLimited: false };
  }

  // Build CSR adjacency into pooled buffers
  const offsets = _optOffsets, fill = _optFill, neighbor = _optNb, neighborW = _optNbW;
  offsets.fill(0, 0, n + 1);
  for (let e = 0; e < m; e++) { offsets[edgeA[e] + 1]++; offsets[edgeB[e] + 1]++; }
  for (let i = 0; i < n; i++) { const o = offsets[i]; offsets[i + 1] += o; fill[i] = o; }
  for (let e = 0; e < m; e++) {
    const a = edgeA[e], b = edgeB[e], w = edgeW[e];
    const pa = fill[a]++, pb = fill[b]++;
    neighbor[pa] = b; neighborW[pa] = w;
    neighbor[pb] = a; neighborW[pb] = w;
  }

  // Multi-label combinatorial graph optimization (count >= 3)
  if (count >= 3 && solver !== 'icm') {
    const trialLabels = _optTrial;
    const maxSweeps = Math.min(passes, 3);

    // Exact Multi-Label Kovtun/Persistency Peeling Cascade up to n <= 32768:
    // Unlocks exact alpha-expansion on 15k-32k traced meshes when peeling reduces freeN <= 15000!
    let peeled = null;
    if (n <= 32768) {
      peeled = peelMultiLabel(n, count, U, offsets, neighbor, neighborW, labels);
      if (peeled.fixedCount > 0) {
        trialLabels.set(labels);
        let fixedFlips = 0;
        const fixedLbl = peeled.fixedLbl;
        for (let i = 0; i < n; i++) {
          if (fixedLbl[i] !== 255 && trialLabels[i] !== fixedLbl[i]) {
            trialLabels[i] = fixedLbl[i];
            fixedFlips++;
          }
        }
        if (fixedFlips > 0) {
          const nextE = computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, trialLabels);
          if (nextE < curE - 1e-12) {
            labels.set(trialLabels.subarray(0, n));
            curE = nextE;
            energies.push(curE);
            changed += fixedFlips;
          }
        }
      }
      if (peeled.fixedCount === n) {
        return { labels, energies, changed, solver: 'alpha-expansion', cutSteps: 0, cutLimited: false };
      }
    }
    const freeN = peeled ? n - peeled.fixedCount : n;
    if (peeled && freeN <= 15000) {
      const { fixedLbl, PU, fixedCount } = peeled;

      // Build compact pooled freeN subgraph (or reuse full graph zero-copy when fixedCount === 0);
      // run warm-start ICM, Component-Flip, Exact Alpha-Expansion (+ Swap), and post-ICM solely on freeN!
      let fMap = null, fU, fLabels, fNearest, fm, fA, fB, fW, fOff, fNbr, fNbrW;
      if (fixedCount === 0) {
        ensureSubWs(n, 0, 0);
        fU = U; fLabels = _subLbl; fLabels.set(labels); fNearest = nearestLbl;
        fm = m; fA = edgeA; fB = edgeB; fW = edgeW;
        fOff = offsets; fNbr = neighbor; fNbrW = neighborW;
      } else {
        fMap = _peelFMap;
        ensureSubWs(freeN, m, freeN * count);
        fU = _subU; fLabels = _subLbl; fNearest = _subNearest;
        let fi = 0;
        for (let i = 0; i < n; i++) {
          if (fixedLbl[i] === 255) {
            fMap[i] = fi;
            fLabels[fi] = labels[i];
            const srcBase = i * count, dstBase = fi * count;
            let bestL = 0, bestV = Infinity;
            for (let l = 0; l < count; l++) {
              const val = PU[srcBase + l];
              fU[dstBase + l] = val;
              if (val < bestV) { bestV = val; bestL = l; }
            }
            fNearest[fi] = bestL;
            fi++;
          } else {
            fMap[i] = -1;
          }
        }
        fA = _subA; fB = _subB; fW = _subW;
        fOff = _subOff; fOff.fill(0, 0, freeN + 1);
        fm = 0;
        for (let e = 0; e < m; e++) {
          const w = edgeW[e];
          if (w <= 0) continue;
          const fa = fMap[edgeA[e]];
          if (fa < 0) continue;
          const fb = fMap[edgeB[e]];
          if (fb < 0) continue;
          fA[fm] = fa; fB[fm] = fb; fW[fm] = w; fm++;
          fOff[fa + 1]++; fOff[fb + 1]++;
        }
        const fFill = _subFill;
        for (let i = 0; i < freeN; i++) { const o = fOff[i]; fOff[i + 1] += o; fFill[i] = o; }
        fNbr = _subNbr; fNbrW = _subNbrW;
        for (let e = 0; e < fm; e++) {
          const a = fA[e], b = fB[e], w = fW[e];
          const pa = fFill[a]++, pb = fFill[b]++;
          fNbr[pa] = b; fNbrW[pa] = w;
          fNbr[pb] = a; fNbrW[pb] = w;
        }
      }

      let subE = computeEnergy(freeN, count, fU, fm, fA, fB, fW, fLabels);
      const subEnergies = [subE];
      const preIcm = runActiveICM(freeN, count, fU, fNearest, fOff, fNbr, fNbrW, fLabels, 2, fm, fA, fB, fW, subEnergies, subE);
      subE = preIcm.curE;

      const fTrial = _subTrial;
      fTrial.set(fLabels.subarray(0, freeN));
      const compFlips = runComponentFlip(freeN, count, fU, fOff, fNbr, fNbrW, fTrial, 2);
      if (compFlips > 0) {
        const nextSubE = computeEnergy(freeN, count, fU, fm, fA, fB, fW, fTrial);
        if (nextSubE < subE - 1e-12) {
          fLabels.set(fTrial.subarray(0, freeN));
          subE = nextSubE;
        }
      }

      const expRes = solveAlphaExpansionSubgraph(freeN, count, fU, fm, fA, fB, fW, fLabels, maxSweeps, true, Math.max(2000000, freeN * 160));
      cutLimited = expRes.cutLimited;

      subE = computeEnergy(freeN, count, fU, fm, fA, fB, fW, fLabels);
      runActiveICM(freeN, count, fU, fNearest, fOff, fNbr, fNbrW, fLabels, 2, fm, fA, fB, fW, subEnergies, subE);

      let flips = 0;
      if (fixedCount === 0) {
        for (let i = 0; i < n; i++) if (labels[i] !== fLabels[i]) flips++;
        if (flips > 0) {
          const nextE = computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, fLabels);
          if (nextE < curE - 1e-12) {
            labels.set(fLabels.subarray(0, n));
            curE = nextE;
            energies.push(curE);
            changed += flips;
          }
        }
      } else {
        trialLabels.set(labels);
        for (let i = 0; i < n; i++) {
          const nl = fixedLbl[i] !== 255 ? fixedLbl[i] : fLabels[fMap[i]];
          if (trialLabels[i] !== nl) { trialLabels[i] = nl; flips++; }
        }
        if (flips > 0) {
          const nextE = computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, trialLabels);
          if (nextE < curE - 1e-12) {
            labels.set(trialLabels.subarray(0, n));
            curE = nextE;
            energies.push(curE);
            changed += flips;
          }
        }
      }

      return { labels, energies, changed, solver: 'alpha-expansion', cutSteps: expRes.totalCutSteps, cutLimited };
    } else {
      const preIcm = runActiveICM(n, count, U, nearestLbl, offsets, neighbor, neighborW, labels, 2, m, edgeA, edgeB, edgeW, energies, curE);
      changed += preIcm.totalChanged;
      curE = preIcm.curE;

      trialLabels.set(labels);
      const compFlips = runComponentFlip(n, count, U, offsets, neighbor, neighborW, trialLabels, 1);
      if (compFlips > 0) {
        const nextE = computeEnergy(n, count, U, m, edgeA, edgeB, edgeW, trialLabels);
        if (nextE < curE - 1e-12) {
          labels.set(trialLabels.subarray(0, n));
          curE = nextE;
          energies.push(curE);
          changed += compFlips;
        }
      }

      const msRes = runMultiscaleExpansion(n, count, U, labs, s2, m, edgeA, edgeB, edgeW, offsets, neighbor, neighborW, labels, curE, energies, maxSweeps);
      curE = msRes.curE;
      changed += msRes.totalChanged;
      cutLimited = msRes.cutLimited;

      const postIcm = runActiveICM(n, count, U, nearestLbl, offsets, neighbor, neighborW, labels, 2, m, edgeA, edgeB, edgeW, energies, curE);
      changed += postIcm.totalChanged;
      return { labels, energies, changed, solver: 'multiscale-alpha-expansion', cutSteps: msRes.totalCutSteps, cutLimited };
    }
  }

  const icmRes = runActiveICM(n, count, U, nearestLbl, offsets, neighbor, neighborW, labels, passes, m, edgeA, edgeB, edgeW, energies, curE);
  changed += icmRes.totalChanged;
  return { labels, energies, changed, solver: 'icm', cutLimited };
}

// Zero-copy internal entry point accepting precomputed flat Oklab Float64Array + flat edge arrays!
export function optimizeLabelsFlat(n, labs, paletteRgb, m, inEdgeA, inEdgeB, inEdgeLen, { strength = 0.35, sigma = 0.075, passes = 6, weights, initial, solver = 'auto', palLabs } = {}) {
  const count = paletteRgb.length;
  if (!n || n > PAINT_LIMITS.graph || count < 1 || count > 16 || m > n * 8) throw new Error('Paint graph exceeds its budget');
  if (!Number.isFinite(strength) || strength < 0 || strength > 5 || !Number.isFinite(sigma) || sigma <= 0 || !Number.isInteger(passes) || passes < 0 || passes > 20) throw new Error('Invalid cleanup settings');

  let invAvg = 1;
  if (weights) {
    if (weights.length !== n) throw new Error('Invalid graph weights');
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const w = weights[i];
      if (!(w >= 0 && w < Infinity)) throw new Error('Invalid graph weights');
      sum += w;
    }
    const avg = sum / n;
    if (!(avg > 0 && avg < Infinity)) throw new Error('Invalid graph weights');
    invAvg = 1 / avg;
  }

  ensureOptNodeWs(n);
  ensureOptEdgeWs(m);
  let pal;
  if (palLabs instanceof Float64Array && palLabs.length === count * 3) {
    pal = palLabs;
  } else {
    pal = _optPal;
    for (let l = 0; l < count; l++) {
      const p = paletteRgb[l];
      srgbToLabInto(p[0], p[1], p[2], pal, l * 3);
    }
  }

  const invTwoS2 = 1 / (2 * sigma * sigma);
  const edgeW = _optEdgeW;
  for (let e = 0; e < m; e++) {
    const a = inEdgeA[e], b = inEdgeB[e], length = inEdgeLen[e];
    const a3 = a * 3, b3 = b * 3;
    const d0 = labs[a3] - labs[b3], d1 = labs[a3 + 1] - labs[b3 + 1], d2 = labs[a3 + 2] - labs[b3 + 2];
    const d = d0 * d0 + d1 * d1 + d2 * d2;
    const ex = d * invTwoS2;
    edgeW[e] = d === 0 ? strength * length : (ex > 50 ? 0 : strength * length * fastExpNeg(ex));
  }

  return optimizeLabelsCore(n, count, labs, pal, m, inEdgeA, inEdgeB, edgeW, weights, invAvg, strength, sigma, passes, initial, solver);
}

export function optimizeLabels(colors, paletteRgb, edges, { strength = 0.35, sigma = 0.075, passes = 6, weights, initial, solver = 'auto' } = {}) {
  const n = colors.length, count = paletteRgb.length, m = edges.length;
  if (!n || n > PAINT_LIMITS.graph || count < 1 || count > 16 || m > n * 8) {
    for (let i = 0; i < n; i++) {
      const c = colors[i];
      if (!Array.isArray(c) || c.length !== 3 || !Number.isFinite(c[0]) || c[0] < 0 || c[0] > 1 || !Number.isFinite(c[1]) || c[1] < 0 || c[1] > 1 || !Number.isFinite(c[2]) || c[2] < 0 || c[2] > 1) throw new Error('Invalid cleanup color');
    }
    for (let i = 0; i < count; i++) {
      const c = paletteRgb[i];
      if (!Array.isArray(c) || c.length !== 3 || !Number.isFinite(c[0]) || c[0] < 0 || c[0] > 1 || !Number.isFinite(c[1]) || c[1] < 0 || c[1] > 1 || !Number.isFinite(c[2]) || c[2] < 0 || c[2] > 1) throw new Error('Invalid cleanup color');
    }
    throw new Error('Paint graph exceeds its budget');
  }
  const pal = _optPal;
  for (let i = 0; i < count; i++) {
    const c = paletteRgb[i];
    if (!Array.isArray(c) || c.length !== 3) throw new Error('Invalid cleanup color');
    const c0 = c[0], c1 = c[1], c2 = c[2];
    if (c0 !== +c0 || c0 < 0 || c0 > 1 || c1 !== +c1 || c1 < 0 || c1 > 1 || c2 !== +c2 || c2 < 0 || c2 > 1) throw new Error('Invalid cleanup color');
    srgbToLabInto(c0, c1, c2, pal, i * 3);
  }
  if (!Number.isFinite(strength) || strength < 0 || strength > 5 || !Number.isFinite(sigma) || sigma <= 0 || !Number.isInteger(passes) || passes < 0 || passes > 20) throw new Error('Invalid cleanup settings');

  let invAvg = 1;
  if (weights) {
    if (weights.length !== n) throw new Error('Invalid graph weights');
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const w = weights[i];
      if (w !== +w || !(w >= 0 && w < Infinity)) throw new Error('Invalid graph weights');
      sum += w;
    }
    const avg = sum / n;
    if (!(avg > 0 && avg < Infinity)) throw new Error('Invalid graph weights');
    invAvg = 1 / avg;
  }

  ensureOptNodeWs(n);
  ensureOptEdgeWs(m);
  const labs = _optLabs;
  let prevR = -1, prevG = -1, prevB = -1, prevL = 0, prevA = 0, prevBb = 0;
  for (let i = 0; i < n; i++) {
    const c = colors[i];
    if (!Array.isArray(c) || c.length !== 3) throw new Error('Invalid cleanup color');
    const c0 = c[0], c1 = c[1], c2 = c[2];
    if (c0 !== +c0 || c0 < 0 || c0 > 1 || c1 !== +c1 || c1 < 0 || c1 > 1 || c2 !== +c2 || c2 < 0 || c2 > 1) throw new Error('Invalid cleanup color');
    const i3 = i * 3;
    if (c0 === prevR && c1 === prevG && c2 === prevB) {
      labs[i3] = prevL; labs[i3 + 1] = prevA; labs[i3 + 2] = prevBb;
    } else {
      srgbToLabInto(c0, c1, c2, labs, i3);
      prevR = c0; prevG = c1; prevB = c2;
      prevL = labs[i3]; prevA = labs[i3 + 1]; prevBb = labs[i3 + 2];
    }
  }

  const invTwoS2 = 1 / (2 * sigma * sigma);
  const edgeA = _optEdgeA, edgeB = _optEdgeB, edgeW = _optEdgeW;
  for (let e = 0; e < m; e++) {
    const edge = edges[e], a = edge[0], b = edge[1], length = edge[2] === undefined ? 1 : edge[2];
    if ((a | 0) !== a || a < 0 || a >= n || (b | 0) !== b || b < 0 || b >= n || a === b || length !== +length || !(length >= 0 && length < Infinity)) throw new Error('Invalid graph edge');
    const a3 = a * 3, b3 = b * 3;
    const d0 = labs[a3] - labs[b3], d1 = labs[a3 + 1] - labs[b3 + 1], d2 = labs[a3 + 2] - labs[b3 + 2];
    const d = d0 * d0 + d1 * d1 + d2 * d2;
    edgeA[e] = a; edgeB[e] = b;
    const ex = d * invTwoS2;
    edgeW[e] = d === 0 ? strength * length : (ex > 50 ? 0 : strength * length * fastExpNeg(ex));
  }

  return optimizeLabelsCore(n, count, labs, pal, m, edgeA, edgeB, edgeW, weights, invAvg, strength, sigma, passes, initial, solver);
}

export function gridEdges(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 500000) throw new Error('Invalid grid');
  const edges = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const i = y * width + x; if (x + 1 < width) edges.push([i, i + 1]); if (y + 1 < height) edges.push([i, i + width]); }
  return edges;
}
