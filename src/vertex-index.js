// Integer identities for welded positions and undirected edges.
// Structure-of-Arrays open-addressing tables replace string keys such as
// `${group}:${x},${y},${z}` without allocating strings or mixing group ids into Float64s.
const scratch = new Float64Array(3), words = new Uint32Array(scratch.buffer);

export class VertexIndex {
  constructor(expected = 1024) {
    let size = 16; while (size < expected * 2) size *= 2;
    const cap = Math.max(16, expected);
    this.table = new Int32Array(size).fill(-1);
    this.mask = size - 1;
    this.groups = new Int32Array(cap);
    this.coords = new Float64Array(cap * 3);
    this.count = 0;
  }
  // Returns a dense id, stable for the lifetime of this index.
  id(group, x, y, z) {
    // -0 and 0 are one position, as they were when positions were joined as text.
    scratch[0] = x + 0; scratch[1] = y + 0; scratch[2] = z + 0;
    let h = Math.imul(0x2545f491 ^ group, 0x9e3779b1);
    h = Math.imul(h ^ (words[0] ^ Math.imul(words[1], 0x85ebca6b)), 0x9e3779b1);
    h = Math.imul(h ^ (words[2] ^ Math.imul(words[3], 0x85ebca6b)), 0x9e3779b1);
    h = Math.imul(h ^ (words[4] ^ Math.imul(words[5], 0x85ebca6b)), 0x9e3779b1);
    const table = this.table, mask = this.mask, groups = this.groups, coords = this.coords;
    let slot = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const found = table[slot];
      if (found < 0) break;
      if (groups[found] === group) {
        const at = found * 3;
        if (coords[at] === x && coords[at + 1] === y && coords[at + 2] === z) return found;
      }
      slot = (slot + 1) & mask;
    }
    const id = this.count++;
    if (id >= groups.length) {
      const nextCap = groups.length * 2;
      const nextGroups = new Int32Array(nextCap); nextGroups.set(groups); this.groups = nextGroups;
      const nextCoords = new Float64Array(nextCap * 3); nextCoords.set(coords); this.coords = nextCoords;
    }
    this.groups[id] = group;
    const at = id * 3;
    this.coords[at] = x; this.coords[at + 1] = y; this.coords[at + 2] = z;
    table[slot] = id;
    if (this.count * 2 > table.length) this.grow();
    return id;
  }
  grow() {
    const size = this.table.length * 2, table = new Int32Array(size).fill(-1), mask = size - 1;
    const groups = this.groups, coords = this.coords, count = this.count;
    for (let id = 0; id < count; id++) {
      const at = id * 3;
      scratch[0] = coords[at] + 0; scratch[1] = coords[at + 1] + 0; scratch[2] = coords[at + 2] + 0;
      let h = Math.imul(0x2545f491 ^ groups[id], 0x9e3779b1);
      h = Math.imul(h ^ (words[0] ^ Math.imul(words[1], 0x85ebca6b)), 0x9e3779b1);
      h = Math.imul(h ^ (words[2] ^ Math.imul(words[3], 0x85ebca6b)), 0x9e3779b1);
      h = Math.imul(h ^ (words[4] ^ Math.imul(words[5], 0x85ebca6b)), 0x9e3779b1);
      let slot = (h ^ (h >>> 15)) & mask;
      while (table[slot] >= 0) slot = (slot + 1) & mask;
      table[slot] = id;
    }
    this.table = table; this.mask = mask;
  }
}

// Undirected pairs of vertex ids → dense edge ids in first-seen order.
export class EdgeIndex {
  constructor(expected = 1024) {
    let size = 16; while (size < expected * 2) size *= 2;
    this.table = new Int32Array(size).fill(-1); this.mask = size - 1;
    this.keys = new Int32Array(Math.max(16, expected) * 2); this.count = 0;
  }
  // The id of an edge added before, or -1.
  find(a, b) {
    if (a > b) { const swap = a; a = b; b = swap; }
    let h = Math.imul(0x2545f491 ^ a, 0x9e3779b1);
    h = Math.imul((h ^ (h >>> 15)) ^ b, 0x9e3779b1);
    const table = this.table, mask = this.mask, keys = this.keys;
    let slot = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const found = table[slot];
      if (found < 0) return -1;
      const k2 = found * 2;
      if (keys[k2] === a && keys[k2 + 1] === b) return found;
      slot = (slot + 1) & mask;
    }
  }
  id(a, b) {
    if (a > b) { const swap = a; a = b; b = swap; }
    let h = Math.imul(0x2545f491 ^ a, 0x9e3779b1);
    h = Math.imul((h ^ (h >>> 15)) ^ b, 0x9e3779b1);
    const table = this.table, mask = this.mask, keys = this.keys;
    let slot = (h ^ (h >>> 15)) & mask;
    for (;;) {
      const found = table[slot];
      if (found < 0) break;
      const k2 = found * 2;
      if (keys[k2] === a && keys[k2 + 1] === b) return found;
      slot = (slot + 1) & mask;
    }
    const id = this.count++;
    if (id * 2 + 2 > keys.length) {
      const next = new Int32Array(keys.length * 2); next.set(keys); this.keys = next;
    }
    this.keys[id * 2] = a; this.keys[id * 2 + 1] = b; table[slot] = id;
    if (this.count * 2 > table.length) {
      const size = table.length * 2, grown = new Int32Array(size).fill(-1), gMask = size - 1, gk = this.keys;
      for (let e = 0; e < this.count; e++) {
        let gh = Math.imul(0x2545f491 ^ gk[e * 2], 0x9e3779b1);
        gh = Math.imul((gh ^ (gh >>> 15)) ^ gk[e * 2 + 1], 0x9e3779b1);
        let s = (gh ^ (gh >>> 15)) & gMask;
        while (grown[s] >= 0) s = (s + 1) & gMask;
        grown[s] = e;
      }
      this.table = grown; this.mask = gMask;
    }
    return id;
  }
}

// Union-find lookup over a parent array, shortening paths as it goes.
export const finder = parent => i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };

// Three welded vertex ids per triangle. Vertices weld only inside one group.
export function faceVertexIds(triangles, index = new VertexIndex(triangles.length)) {
  const n = triangles.length, ids = new Int32Array(n * 3), groups = new Map();
  let lastGroup, lastId = -1;
  for (let i = 0; i < n; i++) {
    const t = triangles[i];
    if (t.group !== lastGroup || lastId < 0) {
      lastGroup = t.group; lastId = groups.get(lastGroup);
      if (lastId === undefined) { lastId = groups.size; groups.set(lastGroup, lastId); }
    }
    const v = t.v, i3 = i * 3;
    let p = v[0].p; ids[i3] = index.id(lastId, p[0], p[1], p[2]);
    p = v[1].p; ids[i3 + 1] = index.id(lastId, p[0], p[1], p[2]);
    p = v[2].p; ids[i3 + 2] = index.id(lastId, p[0], p[1], p[2]);
  }
  return ids;
}

// Joins corners of world-space meshes [{ positions }] that share a position. Loaders split
// a solid into one mesh per material, and generated seams can differ by rounding, so
// corners join across meshes and within a millionth of the model's size.
// Returns each mesh's vertex ids and the joined positions.
export function weldMeshes(meshes) {
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity]; let total = 0;
  for (const { positions } of meshes) { total += positions.length / 3; for (let i = 0; i < positions.length; i++) { const v = positions[i], k = i % 3; if (v < low[k]) low[k] = v; if (v > high[k]) high[k] = v; } }
  const near = Math.max(...high.map((v, k) => v - low[k])) * 1e-6 || Number.MIN_VALUE, size = near * 16;
  // Joined vertices are chained per grid cell; only the cells within `near` are searched.
  const cells = new VertexIndex(Math.ceil(total / 2)), heads = [], next = [], joined = [];
  const cell = (v, k, side) => Math.floor((v - low[k] + side * near) / size);
  const ids = meshes.map(({ positions: p }) => {
    const out = new Int32Array(p.length / 3);
    for (let i = 0; i < out.length; i++) {
      const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2]; let id = -1;
      const x0 = cell(x, 0, -1), x1 = cell(x, 0, 1), y0 = cell(y, 1, -1), y1 = cell(y, 1, 1), z0 = cell(z, 2, -1), z1 = cell(z, 2, 1);
      for (let cx = x0; cx <= x1 && id < 0; cx++) for (let cy = y0; cy <= y1 && id < 0; cy++) for (let cz = z0; cz <= z1 && id < 0; cz++)
        for (let v = heads[cells.id(0, cx, cy, cz)] ?? -1; v >= 0; v = next[v]) if (Math.abs(joined[v * 3] - x) <= near && Math.abs(joined[v * 3 + 1] - y) <= near && Math.abs(joined[v * 3 + 2] - z) <= near) { id = v; break; }
      if (id < 0) { id = next.length; const home = cells.id(0, cell(x, 0, 0), cell(y, 1, 0), cell(z, 2, 0)); next.push(heads[home] ?? -1); heads[home] = id; joined.push(x, y, z); }
      out[i] = id;
    }
    return out;
  });
  return { ids, positions: joined };
}
