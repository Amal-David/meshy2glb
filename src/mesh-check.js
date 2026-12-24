// Mesh health before printing. The edge and piece counts are ported from `report`,
// `shells_of` and `find` in Bob's src/mesh.rt (MIT, see docs/THIRD_PARTY.md).
import { VertexIndex, EdgeIndex } from './vertex-index.js';

// meshes: [{ positions, indices }] in one shared space, as snapshot() returns them.
// Corners at the same position join even across meshes: loaders split a solid into
// one mesh per material, and an STL holds nothing but positions.
// Counts are exact; badEdges and looseFaces stop at drawLimit so drawing them stays possible.
export function checkMesh(meshes, drawLimit = 500000) {
  const total = meshes.reduce((sum, mesh) => sum + mesh.indices.length / 3, 0);
  const vertices = new VertexIndex(Math.ceil(total / 2)), edges = new EdgeIndex(Math.ceil(total * 1.5));
  const ids = new Int32Array(total * 3), edgeOf = new Int32Array(total * 3); let faces = 0;
  for (const { positions: p, indices } of meshes) {
    const known = new Int32Array(p.length / 3).fill(-1);
    const vertex = i => known[i] < 0 ? known[i] = vertices.id(0, p[i * 3], p[i * 3 + 1], p[i * 3 + 2]) : known[i];
    for (let i = 0; i < indices.length; i += 3) {
      const a = vertex(indices[i]), b = vertex(indices[i + 1]), c = vertex(indices[i + 2]);
      if (a === b || b === c || c === a) continue;
      const at = faces++ * 3; ids[at] = a; ids[at + 1] = b; ids[at + 2] = c;
      edgeOf[at] = edges.id(a, b); edgeOf[at + 1] = edges.id(b, c); edgeOf[at + 2] = edges.id(c, a);
    }
  }
  const parent = Int32Array.from({ length: vertices.count }, (_, i) => i);
  const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  // Per edge: how many faces run along it, and how many of those from its lower vertex id.
  const uses = new Uint32Array(edges.count), forward = new Uint32Array(edges.count);
  for (let i = 0; i < faces * 3; i++) {
    const a = ids[i], b = ids[i % 3 === 2 ? i - 2 : i + 1];
    uses[edgeOf[i]]++; if (a < b) forward[edgeOf[i]]++;
    parent[find(a)] = find(b);
  }
  const point = (out, at, id) => { for (let k = 0; k < 3; k++) out[at + k] = vertices.keys[id * 4 + 1 + k]; };

  let openEdges = 0, sharedEdges = 0, flippedEdges = 0; const bad = [];
  for (let e = 0; e < edges.count; e++) {
    if (uses[e] === 1) openEdges++; else if (uses[e] > 2) sharedEdges++; else if (forward[e] !== 1) flippedEdges++; else continue;
    if (bad.length < drawLimit) bad.push(e);
  }
  const badEdges = new Float32Array(bad.length * 6);
  bad.forEach((e, i) => { point(badEdges, i * 6, edges.keys[e * 2]); point(badEdges, i * 6 + 3, edges.keys[e * 2 + 1]); });

  const pieceFaces = new Map();
  for (let t = 0; t < faces; t++) { const root = find(ids[t * 3]); pieceFaces.set(root, (pieceFaces.get(root) ?? 0) + 1); }
  let main = -1; for (const [root, count] of pieceFaces) if (main < 0 || count > pieceFaces.get(main)) main = root;
  const loose = faces - (pieceFaces.get(main) ?? 0), looseFaces = new Float32Array(Math.min(loose, drawLimit) * 9);
  for (let t = 0, at = 0; at < looseFaces.length; t++) if (find(ids[t * 3]) !== main) for (let k = 0; k < 3; k++, at += 3) point(looseFaces, at, ids[t * 3 + k]);

  // An open or inconsistently wound surface has no defined inside. Each piece is measured from
  // its first corner, which keeps precision far from the origin; a negative one faces inward.
  const { keys } = vertices, solid = new Map();
  const badCount = openEdges + sharedEdges + flippedEdges, closed = faces > 0 && !badCount;
  if (closed) for (let i = 0; i < faces * 3; i += 3) {
    const root = find(ids[i]); let piece = solid.get(root); if (!piece) solid.set(root, piece = { from: ids[i] * 4 + 1, volume: 0 });
    const a = ids[i] * 4 + 1, b = ids[i + 1] * 4 + 1, c = ids[i + 2] * 4 + 1, [ox, oy, oz] = [keys[piece.from], keys[piece.from + 1], keys[piece.from + 2]];
    const ax = keys[a] - ox, ay = keys[a + 1] - oy, az = keys[a + 2] - oz, bx = keys[b] - ox, by = keys[b + 1] - oy, bz = keys[b + 2] - oz, cx = keys[c] - ox, cy = keys[c + 1] - oy, cz = keys[c + 2] - oz;
    piece.volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  let volume = closed ? 0 : null, inward = 0;
  for (const piece of solid.values()) { if (piece.volume < 0) inward++; volume += piece.volume; }
  // An inward piece can be a hollow or a mistake, so the total would be a guess.
  if (inward) volume = null;
  return { closed, openEdges, sharedEdges, flippedEdges, pieces: pieceFaces.size, inward, volume, badEdges, looseFaces, partial: badCount > drawLimit || loose > drawLimit };
}

export function describeMesh({ closed, openEdges, sharedEdges, flippedEdges, pieces, inward }) {
  const count = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`, parts = count(pieces, 'piece', 'separate pieces');
  if (closed && !inward) return `Mesh check: closed, ${parts}.`;
  if (closed && inward === pieces) return `Mesh check: closed, ${parts}, but the faces point inward. A slicer may read it as inside out.`;
  if (closed) return `Mesh check: closed, ${parts}. ${count(inward, 'piece faces', 'pieces face')} inward: a hollow inside the model, or a part turned inside out.`;
  const found = [openEdges && count(openEdges, 'open edge', 'open edges'), sharedEdges && `${count(sharedEdges, 'edge', 'edges')} shared by three or more faces`, flippedEdges && count(flippedEdges, 'flipped edge', 'flipped edges'), parts].filter(Boolean);
  return `Mesh check: not closed. ${found.join(', ')}. A slicer may repair this or leave gaps, so check the sliced preview.`;
}
