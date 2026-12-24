// Which way up to print: the turn with the least overhang, or a chosen face on the bed.
// Model space is Y up. A "down" is the unit direction of the model that ends up facing the bed.
import { bedLevel, needsSupport } from './print-check.js';

const CLUSTERS = 40;
function facesOf(meshes) {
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
// The directions most of the surface faces, then the axes and the diagonals between them.
function candidates({ normals, areas, count }) {
  const cells = new Map();
  for (let t = 0; t < count; t++) {
    if (!areas[t]) continue;
    const key = [0, 1, 2].reduce((k, c) => k * 41 + Math.round(normals[t * 3 + c] * 20) + 20, 0); let cell = cells.get(key);
    if (!cell) cells.set(key, cell = [0, 0, 0, 0]);
    for (let c = 0; c < 3; c++) cell[c] += normals[t * 3 + c] * areas[t]; cell[3] += areas[t];
  }
  const list = [...cells.values()].sort((a, b) => b[3] - a[3]).slice(0, CLUSTERS);
  for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) if (x || y || z) list.push([x, y, z]);
  return list.flatMap(([x, y, z]) => { const length = Math.hypot(x, y, z); return length ? [[x / length, y / length, z / length]] : []; });
}
// With this direction down: overhang and bed contact in square model units, the height, and
// `foot`, the downward surface in the lowest 2%, which is what a small flat base would stand on.
function measure({ corners, normals, areas, count }, [x, y, z], scale) {
  const up = i => -(corners[i] * x + corners[i + 1] * y + corners[i + 2] * z); let low = Infinity, high = -Infinity, overhang = 0, contact = 0, foot = 0;
  for (let i = 0; i < corners.length; i += 3) { const h = up(i); if (h < low) low = h; if (h > high) high = h; }
  const bed = bedLevel(low, scale), step = Math.max(bed, low + (high - low) * 0.02);
  for (let t = 0; t < count; t++) {
    const rise = -(normals[t * 3] * x + normals[t * 3 + 1] * y + normals[t * 3 + 2] * z); if (rise > -0.7) continue;
    const top = Math.max(up(t * 9), up(t * 9 + 3), up(t * 9 + 6));
    if (needsSupport(rise, top, bed)) overhang += areas[t]; else if (top <= bed) contact -= areas[t] * rise;
    if (top <= step) foot -= areas[t] * rise;
  }
  return { overhang, contact, foot, height: high - low };
}
// Areas in the result are in cm² at the print size. turned: false when the current pose is as good.
export function bestDown(meshes, { scale }) {
  if (!(scale > 0)) throw new Error('Choose a print size above zero');
  const faces = facesOf(meshes), total = faces.areas.reduce((sum, a) => sum + a, 0), unit = scale * scale / 100;
  // A model that balances on a point falls over, however little of it overhangs: up to a
  // thirtieth of the surface, every bit of foot counts for a lot, and beyond that for a little.
  const steady = total / 30, score = ({ overhang, foot, height }) => overhang - Math.min(foot, steady) * 6 - foot / 2 + height * Math.sqrt(total) / 50;
  const now = measure(faces, [0, -1, 0], scale); let best = now, down = [0, -1, 0];
  for (const direction of candidates(faces)) {
    const found = measure(faces, direction, scale);
    if (found.overhang <= now.overhang && score(found) < score(best)) { best = found; down = direction; }
  }
  // A turn that gains next to nothing is not worth losing the current pose.
  const turned = score(now) - score(best) > total / 200; if (!turned) { best = now; down = [0, -1, 0]; }
  return { down, turned, before: now.overhang * unit, after: best.overhang * unit, contact: best.contact * unit };
}
// The average direction of the surface around a picked point, so one uneven triangle does not decide.
export function faceDown(meshes, { point, normal }) {
  const { corners, normals, areas, count } = facesOf(meshes), low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < corners.length; i++) { const v = corners[i], k = i % 3; if (v < low[k]) low[k] = v; if (v > high[k]) high[k] = v; }
  const reach = Math.hypot(...high.map((v, k) => v - low[k])) * 0.02, sum = [0, 0, 0];
  for (let t = 0; t < count; t++) {
    const o = t * 9, n = t * 3; if (normals[n] * normal[0] + normals[n + 1] * normal[1] + normals[n + 2] * normal[2] < 0.94) continue;
    if (Math.hypot(...point.map((v, k) => (corners[o + k] + corners[o + 3 + k] + corners[o + 6 + k]) / 3 - v)) < reach) for (let k = 0; k < 3; k++) sum[k] += normals[n + k] * areas[t];
  }
  const length = Math.hypot(...sum); return { down: length ? sum.map(v => v / length) : normal };
}
