// Integer identities for welded positions and undirected edges.
// Open-addressing tables replace string keys such as `${group}:${x},${y},${z}`:
// the equality they implement is the same (exact coordinates within one group),
// without allocating a string per lookup.
const scratch = new Float64Array(3), words = new Uint32Array(scratch.buffer);
const mix = (h, k) => { h = Math.imul(h ^ k, 0x9e3779b1); return h ^ (h >>> 15); };

export class VertexIndex {
  constructor(expected = 1024) {
    let size = 16; while (size < expected * 2) size *= 2;
    this.table = new Int32Array(size).fill(-1); this.mask = size - 1;
    this.keys = new Float64Array(Math.max(16, expected) * 4); this.count = 0;
  }
  // Returns a dense id, stable for the lifetime of this index.
  id(group, x, y, z) {
    // -0 and 0 are one position, as they were when positions were joined as text.
    scratch[0] = x + 0; scratch[1] = y + 0; scratch[2] = z + 0;
    let slot = mix(mix(mix(mix(mix(mix(mix(0x2545f491, group), words[0]), words[1]), words[2]), words[3]), words[4]), words[5]) & this.mask;
    const { table, keys } = this;
    for (;;) {
      const found = table[slot];
      if (found < 0) break;
      const at = found * 4;
      if (keys[at] === group && keys[at + 1] === x && keys[at + 2] === y && keys[at + 3] === z) return found;
      slot = (slot + 1) & this.mask;
    }
    const id = this.count++;
    if (id * 4 + 4 > this.keys.length) { const next = new Float64Array(this.keys.length * 2); next.set(this.keys); this.keys = next; }
    const at = id * 4; this.keys[at] = group; this.keys[at + 1] = x; this.keys[at + 2] = y; this.keys[at + 3] = z;
    table[slot] = id;
    if (this.count * 2 > table.length) this.grow();
    return id;
  }
  grow() {
    const size = this.table.length * 2, table = new Int32Array(size).fill(-1), mask = size - 1, { keys } = this;
    for (let id = 0; id < this.count; id++) {
      const at = id * 4; scratch[0] = keys[at + 1] + 0; scratch[1] = keys[at + 2] + 0; scratch[2] = keys[at + 3] + 0;
      let slot = mix(mix(mix(mix(mix(mix(mix(0x2545f491, keys[at]), words[0]), words[1]), words[2]), words[3]), words[4]), words[5]) & mask;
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
  id(a, b) {
    if (a > b) { const swap = a; a = b; b = swap; }
    let slot = mix(mix(0x2545f491, a), b) & this.mask;
    const { table, keys } = this;
    for (;;) {
      const found = table[slot];
      if (found < 0) break;
      if (keys[found * 2] === a && keys[found * 2 + 1] === b) return found;
      slot = (slot + 1) & this.mask;
    }
    const id = this.count++;
    if (id * 2 + 2 > this.keys.length) { const next = new Int32Array(this.keys.length * 2); next.set(this.keys); this.keys = next; }
    this.keys[id * 2] = a; this.keys[id * 2 + 1] = b; table[slot] = id;
    if (this.count * 2 > table.length) {
      const size = table.length * 2, grown = new Int32Array(size).fill(-1), mask = size - 1;
      for (let e = 0; e < this.count; e++) { let s = mix(mix(0x2545f491, this.keys[e * 2]), this.keys[e * 2 + 1]) & mask; while (grown[s] >= 0) s = (s + 1) & mask; grown[s] = e; }
      this.table = grown; this.mask = mask;
    }
    return id;
  }
}

// Three welded vertex ids per triangle. Vertices weld only inside one group.
export function faceVertexIds(triangles, index = new VertexIndex(triangles.length)) {
  const ids = new Int32Array(triangles.length * 3), groups = new Map();
  let lastGroup, lastId = -1;
  for (let i = 0; i < triangles.length; i++) {
    const t = triangles[i];
    if (t.group !== lastGroup || lastId < 0) {
      lastGroup = t.group; lastId = groups.get(lastGroup);
      if (lastId === undefined) { lastId = groups.size; groups.set(lastGroup, lastId); }
    }
    for (let e = 0; e < 3; e++) { const p = t.v[e].p; ids[i * 3 + e] = index.id(lastId, p[0], p[1], p[2]); }
  }
  return ids;
}
