// Print preparation: printer presets, millimetre sizing, bed placement and
// one-body-per-colour output. No three.js, so it runs in tests and workers alike.
import { VertexIndex, EdgeIndex } from './vertex-index.js';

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
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) for (let c = 0; c < 3; c++) { const v = positions[i + c]; if (v < min[c]) min[c] = v; if (v > max[c]) max[c] = v; }
  return { min, max, extent: positions.length ? [max[0] - min[0], max[1] - min[1], max[2] - min[2]] : [0, 0, 0] };
}
// Model units → millimetres: Z up, resting on the bed, centred on the bed when its
// size is known and on the origin otherwise. Returns a function writing into `out`.
export function placement(box, scale, bed) {
  const cx = bed ? bed[0] / 2 : 0, cy = bed ? bed[1] / 2 : 0;
  const ox = cx - (box.min[0] + box.max[0]) / 2 * scale, oy = cy + (box.min[2] + box.max[2]) / 2 * scale, oz = -box.min[1] * scale;
  return (x, y, z, out, at) => { out[at] = x * scale + ox; out[at + 1] = -z * scale + oy; out[at + 2] = y * scale + oz; };
}
export function placed(positions, place) {
  const out = new Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) place(positions[i], positions[i + 1], positions[i + 2], out, i);
  return out;
}

// Joins the corners of a paint result that share a position. Separate source
// objects and instances are never joined.
export function weld(result) {
  const count = result.labels.length, index = new VertexIndex(count), ids = new Int32Array(count * 3), p = result.positions, positions = [];
  for (let i = 0; i < count; i++) for (let j = 0; j < 3; j++) {
    const at = i * 9 + j * 3, known = index.count, id = index.id(result.faceGroups[i], p[at], p[at + 1], p[at + 2]);
    if (id === known) positions.push(p[at], p[at + 1], p[at + 2]);
    ids[i * 3 + j] = id;
  }
  return { ids, positions };
}

// One printable body per colour, for slicers that do not read paint data.
// The first body is the whole model in the colour covering the most area. Every
// other colour becomes a closed skin `depth` model units thick: its painted faces,
// the same faces pushed inward along the vertex normals, and walls around its
// outline. Skins lie inside the first body, so a slicer that lets later parts
// override earlier ones prints each colour where it was painted.
export function splitByColor(result, depth, welded = weld(result)) {
  if (!(depth > 0) || !Number.isFinite(depth)) throw new Error('Choose a color depth above zero');
  const { ids, positions: P } = welded, labels = result.labels, T = labels.length, V = P.length / 3;
  const normals = new Float64Array(V * 3), area = new Float64Array(result.palette.length);
  for (let t = 0; t < T; t++) {
    const a = ids[t * 3] * 3, b = ids[t * 3 + 1] * 3, c = ids[t * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const v of [a, b, c]) { normals[v] += nx; normals[v + 1] += ny; normals[v + 2] += nz; }
    area[labels[t]] += Math.hypot(nx, ny, nz) / 2;
  }
  let base = 0; for (let c = 1; c < area.length; c++) if (area[c] > area[base]) base = c;
  const inner = new Float64Array(V * 3);
  for (let v = 0; v < V * 3; v += 3) {
    const length = Math.hypot(normals[v], normals[v + 1], normals[v + 2]), k = length > 0 ? depth / length : 0;
    inner[v] = P[v] - normals[v] * k; inner[v + 1] = P[v + 1] - normals[v + 1] * k; inner[v + 2] = P[v + 2] - normals[v + 2] * k;
  }
  // An edge is inside a colour only when exactly two faces meet there and both carry it.
  const edges = new EdgeIndex(T * 2), edgeOf = new Int32Array(T * 3);
  for (let t = 0; t < T; t++) for (let e = 0; e < 3; e++) edgeOf[t * 3 + e] = edges.id(ids[t * 3 + e], ids[t * 3 + (e + 1) % 3]);
  const uses = new Uint8Array(edges.count), first = new Int32Array(edges.count).fill(-1), second = new Int32Array(edges.count).fill(-1);
  for (let t = 0; t < T; t++) for (let e = 0; e < 3; e++) {
    const edge = edgeOf[t * 3 + e];
    if (uses[edge] === 0) first[edge] = t; else if (uses[edge] === 1) second[edge] = t;
    if (uses[edge] < 3) uses[edge]++;
  }
  // Corners of one colour that meet at a vertex share a body vertex only when they are
  // connected through that colour's faces. Where two patches merely touch at a point,
  // each keeps its own copy, so their walls do not fuse into a non-manifold edge.
  const fan = new Int32Array(T * 3); for (let i = 0; i < fan.length; i++) fan[i] = i;
  const find = i => { while (fan[i] !== i) { fan[i] = fan[fan[i]]; i = fan[i]; } return i; };
  const inside = (t, e) => { const edge = edgeOf[t * 3 + e], other = uses[edge] === 2 ? (first[edge] === t ? second[edge] : first[edge]) : -1; return other >= 0 && other !== t && labels[other] === labels[t] ? other : -1; };
  for (let t = 0; t < T; t++) for (let e = 0; e < 3; e++) {
    const other = inside(t, e); if (other < t) continue;
    for (const corner of [e, (e + 1) % 3]) for (let k = 0; k < 3; k++) if (ids[other * 3 + k] === ids[t * 3 + corner]) { const a = find(t * 3 + corner), b = find(other * 3 + k); if (a !== b) fan[a] = b; }
  }
  const bodies = [{ label: base, base: true, vertices: P, triangles: Array.from(ids) }], slot = new Int32Array(T * 3).fill(-1), o = [0, 0, 0];
  for (let color = 0; color < area.length; color++) {
    if (color === base || !(area[color] > 0)) continue;
    const vertices = [], triangles = [];
    for (let t = 0; t < T; t++) {
      if (labels[t] !== color) continue;
      // Outer and inner copies are stored as a pair: inner index = outer index + 1.
      for (let e = 0; e < 3; e++) {
        const root = find(t * 3 + e), v = ids[t * 3 + e] * 3;
        if (slot[root] < 0) { slot[root] = vertices.length / 3; vertices.push(P[v], P[v + 1], P[v + 2], inner[v], inner[v + 1], inner[v + 2]); }
        o[e] = slot[root];
      }
      triangles.push(o[0], o[1], o[2], o[0] + 1, o[2] + 1, o[1] + 1);
      for (let e = 0; e < 3; e++) {
        if (inside(t, e) >= 0) continue;
        const n = (e + 1) % 3;
        triangles.push(o[n], o[e], o[e] + 1, o[n], o[e] + 1, o[n] + 1);
      }
    }
    bodies.push({ label: color, base: false, vertices, triangles });
  }
  return bodies;
}

export function stlBytes(vertices, triangles) {
  const count = triangles.length / 3, bytes = new Uint8Array(84 + count * 50), view = new DataView(bytes.buffer);
  view.setUint32(80, count, true);
  for (let t = 0, at = 84; t < count; t++, at += 50) {
    const a = triangles[t * 3] * 3, b = triangles[t * 3 + 1] * 3, c = triangles[t * 3 + 2] * 3;
    const ux = vertices[b] - vertices[a], uy = vertices[b + 1] - vertices[a + 1], uz = vertices[b + 2] - vertices[a + 2], vx = vertices[c] - vertices[a], vy = vertices[c + 1] - vertices[a + 1], vz = vertices[c + 2] - vertices[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const length = Math.hypot(nx, ny, nz) || 1;
    view.setFloat32(at, nx / length, true); view.setFloat32(at + 4, ny / length, true); view.setFloat32(at + 8, nz / length, true);
    [a, b, c].forEach((v, i) => { for (let k = 0; k < 3; k++) view.setFloat32(at + 12 + i * 12 + k * 4, vertices[v + k], true); });
  }
  return bytes;
}
// Rewrites a binary STL (model units, Y up) in millimetres, Z up and on the bed.
export function printStl(data, scale, bed) {
  if (!Number.isFinite(scale) || scale <= 0 || scale > 1e6) throw new Error('Choose a valid millimeters-per-model-unit scale');
  const source = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const bytes = source.slice(), view = new DataView(bytes.buffer), count = bytes.length >= 84 ? view.getUint32(80, true) : -1;
  if (count < 0 || bytes.length !== 84 + count * 50) throw new Error('Print-ready STL needs a binary STL');
  const corners = new Float32Array(count * 9);
  for (let t = 0; t < count; t++) for (let k = 0; k < 9; k++) corners[t * 9 + k] = view.getFloat32(84 + t * 50 + 12 + k * 4, true);
  const place = placement(bounds(corners), scale, bed), out = [0, 0, 0];
  for (let t = 0, at = 84; t < count; t++, at += 50) {
    const nx = view.getFloat32(at, true), ny = view.getFloat32(at + 4, true), nz = view.getFloat32(at + 8, true);
    view.setFloat32(at, nx, true); view.setFloat32(at + 4, -nz, true); view.setFloat32(at + 8, ny, true);
    for (let i = 0; i < 3; i++) { place(corners[t * 9 + i * 3], corners[t * 9 + i * 3 + 1], corners[t * 9 + i * 3 + 2], out, 0); for (let k = 0; k < 3; k++) view.setFloat32(at + 12 + i * 12 + k * 4, out[k], true); }
  }
  return bytes;
}

let crcTable;
function crc32(bytes) {
  if (!crcTable) { crcTable = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c; } }
  let crc = 0xffffffff; for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
// Stored (uncompressed) ZIP archive of { name, bytes } entries.
export function zip(files) {
  const encoder = new TextEncoder(), entries = files.map(file => ({ name: encoder.encode(file.name), bytes: file.bytes, crc: crc32(file.bytes) }));
  const size = entries.reduce((sum, e) => sum + 30 + e.name.length + e.bytes.length + 46 + e.name.length, 22);
  if (size > 0xffffffff || entries.length > 0xffff) throw new Error('The archive is too large; export fewer colors or a smaller model');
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
