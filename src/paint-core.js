import { binaryCut } from './binary-cut.js';
// Independent perceptual quantization + contrast-aware Potts cleanup.
// See docs/ALGORITHM.md for the objective, guarantees, benchmark scope and limits.
// One place for the paint budgets. Input is what a model may contain; output is the
// refined, conforming mesh handed to the slicer writer.
export const PAINT_LIMITS = { input: 500000, output: 1000000, graph: 4000000 };
export const srgbToLinear = x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
export const linearToSrgb = x => Math.max(0, Math.min(1, x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055));
export function rgbToLab(rgb) {
  const [r, g, b] = rgb.map(srgbToLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export function labToRgb([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(linearToSrgb);
}
export const distance2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
export function nearest(color, palette) {
  let best = 0, cost = Infinity;
  for (let i = 0; i < palette.length; i++) { const d = distance2(color, palette[i]); if (d < cost) { cost = d; best = i; } }
  return best;
}
export function fitPalette(colors, weights, count = 4) {
  if (!colors.length || colors.length > 100000 || !Number.isInteger(count) || count < 2 || count > 16) throw new Error('Palette needs samples and 2–16 colors');
  if (weights.length !== colors.length || weights.some(w => !Number.isFinite(w) || w < 0) || !weights.some(w => w > 0)) throw new Error('Invalid sample areas');
  for (const rgb of colors) if (rgb.length !== 3 || rgb.some(v => !Number.isFinite(v) || v < 0 || v > 1)) throw new Error('Invalid source color');
  let largest = 0; weights.forEach((w, i) => { if (w > weights[largest]) largest = i; });
  const labs = colors.map(rgbToLab), palette = [labs[largest].slice()];
  // Deterministic weighted farthest-first initialization (not random k-means++).
  const bestDistances = new Float64Array(labs.length).fill(Infinity);
  while (palette.length < count) {
    let best = -1, score = -1;
    labs.forEach((p, i) => { bestDistances[i] = Math.min(bestDistances[i], distance2(p, palette.at(-1))); const s = bestDistances[i] * weights[i]; if (s > score) { score = s; best = i; } });
    if (score <= 1e-14) break; palette.push(labs[best].slice());
  }
  for (let it = 0; it < 24; it++) {
    const sums = palette.map(() => [0, 0, 0, 0]);
    labs.forEach((p, i) => { const s = sums[nearest(p, palette)], w = weights[i]; for (let c = 0; c < 3; c++) s[c] += p[c] * w; s[3] += w; });
    let move = 0;
    sums.forEach((s, i) => { if (s[3]) { const next = s.slice(0, 3).map(x => x / s[3]); move += distance2(next, palette[i]); palette[i] = next; } });
    if (move < 1e-12) break;
  }
  return palette.map(labToRgb);
}
const validColor = rgb => Array.isArray(rgb) && rgb.length === 3 && Number.isFinite(rgb[0]) && rgb[0] >= 0 && rgb[0] <= 1 && Number.isFinite(rgb[1]) && rgb[1] >= 0 && rgb[1] <= 1 && Number.isFinite(rgb[2]) && rgb[2] >= 0 && rgb[2] <= 1;
export function optimizeLabels(colors, paletteRgb, edges, { strength = 0.35, sigma = 0.075, passes = 6, weights, initial, solver = 'auto' } = {}) {
  for (let i = 0; i < colors.length; i++) if (!validColor(colors[i])) throw new Error('Invalid cleanup color');
  for (const rgb of paletteRgb) if (!validColor(rgb)) throw new Error('Invalid cleanup color');
  const n = colors.length, count = paletteRgb.length, palette = paletteRgb.map(rgbToLab);
  if (!n || n > PAINT_LIMITS.graph || count < 1 || count > 16 || edges.length > n * 8) throw new Error('Paint graph exceeds its budget');
  if (!Number.isFinite(strength) || strength < 0 || strength > 5 || !Number.isFinite(sigma) || sigma <= 0 || !Number.isInteger(passes) || passes < 0 || passes > 20) throw new Error('Invalid cleanup settings');
  if (weights && weights.length !== n) throw new Error('Invalid graph weights');
  let sum = 0; for (let i = 0; i < n; i++) sum += weights ? weights[i] : 1;
  const avg = sum / n;
  if (!Number.isFinite(avg) || avg <= 0) throw new Error('Invalid graph weights');
  // Flat Oklab colors, node weights and a CSR adjacency: no per-node objects.
  const labs = new Float64Array(n * 3), nodeWeights = new Float64Array(n), pal = new Float64Array(count * 3);
  for (let i = 0; i < n; i++) {
    const w = weights ? weights[i] : 1; if (!(w >= 0) || !Number.isFinite(w)) throw new Error('Invalid graph weights');
    nodeWeights[i] = w / avg; const lab = rgbToLab(colors[i]); labs[i * 3] = lab[0]; labs[i * 3 + 1] = lab[1]; labs[i * 3 + 2] = lab[2];
  }
  palette.forEach((p, i) => pal.set(p, i * 3));
  const m = edges.length, edgeA = new Int32Array(m), edgeB = new Int32Array(m), edgeW = new Float64Array(m), offsets = new Int32Array(n + 1);
  for (let e = 0; e < m; e++) {
    const edge = edges[e], a = edge[0], b = edge[1], length = edge[2] === undefined ? 1 : edge[2];
    if (!Number.isInteger(a) || a < 0 || a >= n || !Number.isInteger(b) || b < 0 || b >= n || a === b || !Number.isFinite(length) || length < 0) throw new Error('Invalid graph edge');
    const d = (labs[a * 3] - labs[b * 3]) ** 2 + (labs[a * 3 + 1] - labs[b * 3 + 1]) ** 2 + (labs[a * 3 + 2] - labs[b * 3 + 2]) ** 2;
    edgeA[e] = a; edgeB[e] = b; edgeW[e] = strength * length * Math.exp(-d / (2 * sigma * sigma)); offsets[a + 1]++; offsets[b + 1]++;
  }
  for (let i = 0; i < n; i++) offsets[i + 1] += offsets[i];
  const fill = offsets.slice(0, n), neighbor = new Int32Array(m * 2), neighborW = new Float64Array(m * 2);
  for (let e = 0; e < m; e++) {
    const a = edgeA[e], b = edgeB[e]; neighbor[fill[a]] = b; neighborW[fill[a]++] = edgeW[e]; neighbor[fill[b]] = a; neighborW[fill[b]++] = edgeW[e];
  }
  const nearestLabel = i => {
    let best = 0, cost = Infinity;
    for (let l = 0; l < count; l++) { const d = (labs[i * 3] - pal[l * 3]) ** 2 + (labs[i * 3 + 1] - pal[l * 3 + 1]) ** 2 + (labs[i * 3 + 2] - pal[l * 3 + 2]) ** 2; if (d < cost) { cost = d; best = l; } }
    return best;
  };
  let labels;
  if (initial) labels = new Uint8Array(initial); else { labels = new Uint8Array(n); for (let i = 0; i < n; i++) labels[i] = nearestLabel(i); }
  if (labels.length !== n || labels.some(v => v >= count)) throw new Error('Invalid initial labels');
  const s2 = sigma * sigma;
  const unary = (i, l) => nodeWeights[i] * ((labs[i * 3] - pal[l * 3]) ** 2 + (labs[i * 3 + 1] - pal[l * 3 + 1]) ** 2 + (labs[i * 3 + 2] - pal[l * 3 + 2]) ** 2) / s2;
  const energy = () => {
    let e = 0; for (let i = 0; i < n; i++) e += unary(i, labels[i]);
    for (let j = 0; j < m; j++) if (labels[edgeA[j]] !== labels[edgeB[j]]) e += edgeW[j]; return e;
  };
  const energies = [energy()]; let changed = 0, cutLimited = false;
  if (passes > 0 && count === 2 && n <= 12000 && solver !== 'icm') {
    try {
      const cut = binaryCut(Array.from({ length: n }, (_, i) => [unary(i, 0), unary(i, 1)]), Array.from({ length: m }, (_, e) => [edgeA[e], edgeB[e], edgeW[e]]));
      for (let i = 0; i < n; i++) if (labels[i] !== cut.labels[i]) changed++;
      labels.set(cut.labels); energies.push(energy());
      return { labels, energies, changed, solver: 'binary-min-cut', cutSteps: cut.steps };
    } catch (error) { if (!error.message.includes('operation budget')) throw error; cutLimited = true; }
  }
  // Sequential ICM: every accepted update strictly lowers this same global energy.
  // Candidates are the current label, the nearest palette color and the neighbors' labels.
  const candidates = new Uint8Array(count);
  for (let pass = 0; pass < passes; pass++) {
    let changes = 0;
    for (let j = 0; j < n; j++) {
      const i = pass % 2 ? n - 1 - j : j, from = offsets[i], to = offsets[i + 1], current = labels[i];
      let seen = 1 << current, total = 1; candidates[0] = current;
      const near = nearestLabel(i); if (!(seen & (1 << near))) { seen |= 1 << near; candidates[total++] = near; }
      for (let k = from; k < to; k++) { const l = labels[neighbor[k]]; if (!(seen & (1 << l))) { seen |= 1 << l; candidates[total++] = l; } }
      if (total === 1) continue;
      let best = current, value = 0;
      for (let c = 0; c < total; c++) {
        const label = candidates[c]; let pair = 0;
        for (let k = from; k < to; k++) pair += labels[neighbor[k]] === label ? 0 : neighborW[k];
        const cost = unary(i, label) + pair;
        if (c === 0) value = cost; else if (cost < value - 1e-12) { best = label; value = cost; }
      }
      if (best !== current) { labels[i] = best; changes++; }
    }
    changed += changes; energies.push(energy()); if (!changes) break;
  }
  return { labels, energies, changed, solver: 'icm', cutLimited };
}
export function gridEdges(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 500000) throw new Error('Invalid grid');
  const edges = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const i = y * width + x; if (x + 1 < width) edges.push([i, i + 1]); if (y + 1 < height) edges.push([i, i + width]); }
  return edges;
}
