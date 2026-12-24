// Gives a closed model a flat underside: faces are split where they cross a level plane just
// above the lowest point, and everything under it is pushed up onto it. The surface keeps its
// connections, so it stays closed without a separate lid. Model space is Y up.
import { weldMeshes, finder } from './vertex-index.js';
import { checkMesh } from './mesh-check.js';

// meshes: [{ positions, indices, materialIds }] in world space, closed. height: model units.
// Returns each mesh's new faces and the vertices `added` after its own ones: the point t of the
// way from a to b, moved to the plane. down: it belongs to the underside.
export function flattenBase(meshes, { height }) {
  let low = Infinity, high = -Infinity; for (const { positions } of meshes) for (let i = 1; i < positions.length; i += 3) { const y = positions[i]; if (y < low) low = y; if (y > high) high = y; }
  if (!(height > 0)) throw new Error('Choose a height above zero for the flat base');
  if (height >= (high - low) / 2) throw new Error('That would cut away half of the model or more. Choose a smaller height, or a larger print size under Export.');
  const pieces = findPieces(meshes);
  // Rounding right at the plane can spoil a cut; a slightly higher one then works.
  for (let attempt = 0; attempt < 6; attempt++) {
    const plane = low + height * (1 + attempt * 0.013), cut = cutAt(meshes, plane, pieces);
    if (cut.contact > 0 && checkMesh(cut.meshes, 0).closed) return { parts: cut.parts, plane, contact: cut.contact };
  }
  throw new Error('The base could not be cut without opening the mesh. Try another height.');
}

function findPieces(meshes) {
  const welded = weldMeshes(meshes), parent = Int32Array.from({ length: welded.positions.length / 3 }, (_, i) => i), find = finder(parent);
  meshes.forEach(({ indices }, m) => { const ids = welded.ids[m]; for (let i = 0; i < indices.length; i += 3) for (const k of [1, 2]) { const a = find(ids[indices[i]]), b = find(ids[indices[i + k]]); if (a !== b) parent[a] = b; } });
  return { welded, find };
}
function cutAt(meshes, plane, { welded, find }) {
  // Pieces that lie wholly under the plane are dropped.
  const above = new Uint8Array(welded.positions.length / 3);
  for (let v = 0; v < above.length; v++) if (welded.positions[v * 3 + 1] >= plane) above[find(v)] = 1;
  const parts = meshes.map(({ positions: p, indices, materialIds }, m) => {
    const count = p.length / 3, out = [], materials = [], bottom = [], a = [], b = [], t = [], down = [], known = [new Map(), new Map()], ids = welded.ids[m];
    const add = (from, to, part, under) => {
      const key = from * count + to; let id = known[under].get(key);
      if (id === undefined) { id = count + a.length; known[under].set(key, id); a.push(from); b.push(to); t.push(part); down.push(under); }
      return id;
    };
    const under = v => p[v * 3 + 1] < plane;
    // From the lower end, wherever the edge is met, so both of its faces get the same point.
    const crossing = (v, w, side) => { const [from, to] = under(v) ? [v, w] : [w, v], y = p[from * 3 + 1]; return add(from, to, (plane - y) / (p[to * 3 + 1] - y), side); };
    const face = (x, y, z, material, side) => { out.push(x, y, z); materials.push(material); bottom.push(side); };
    for (let f = 0; f < materialIds.length; f++) {
      const v = [indices[f * 3], indices[f * 3 + 1], indices[f * 3 + 2]], sides = v.map(under), below = sides[0] + sides[1] + sides[2], material = materialIds[f];
      if (!above[find(ids[v[0]])]) continue;
      if (!below) { face(...v, material, 0); continue; }
      const flat = w => add(w, w, 0, 1);
      if (below === 3) { face(...v.map(flat), material, 1); continue; }
      // Turn the face so that the corner alone on its side comes first.
      const lone = sides.indexOf(below === 1), [x, y, z] = [v[lone], v[(lone + 1) % 3], v[(lone + 2) % 3]];
      if (below === 1) {
        face(flat(x), crossing(x, y, 1), crossing(x, z, 1), material, 1);
        const xy = crossing(x, y, 0), xz = crossing(x, z, 0); face(xy, y, z, material, 0); face(xy, z, xz, material, 0);
      } else {
        face(x, crossing(x, y, 0), crossing(x, z, 0), material, 0);
        const xy = crossing(x, y, 1), xz = crossing(x, z, 1); face(xy, flat(y), flat(z), material, 1); face(xy, flat(z), xz, material, 1);
      }
    }
    const positions = new Float64Array(p.length + a.length * 3); positions.set(p);
    a.forEach((from, i) => { const at = p.length + i * 3; for (const k of [0, 2]) positions[at + k] = p[from * 3 + k] + (p[b[i] * 3 + k] - p[from * 3 + k]) * t[i]; positions[at + 1] = plane; });
    return { positions, indices: out, materialIds: materials, bottom, added: { a: Uint32Array.from(a), b: Uint32Array.from(b), t: Float64Array.from(t), down: Uint8Array.from(down) } };
  });
  // Pushing up a wall leaves faces without area, and a fin leaves two faces back to back; both go.
  const joined = weldMeshes(parts), pairs = new Map(); let contact = 0;
  const dropped = parts.map(({ indices, bottom }, m) => {
    const ids = joined.ids[m], drop = new Uint8Array(bottom.length);
    for (let f = 0; f < drop.length; f++) {
      const [x, y, z] = [0, 1, 2].map(k => ids[indices[f * 3 + k]]); if (x === y || y === z || z === x) { drop[f] = 1; continue; }
      if (!bottom[f]) continue;
      const least = Math.min(x, y, z), [q, r] = x === least ? [y, z] : y === least ? [z, x] : [x, y], back = pairs.get(`${least},${r},${q}`);
      if (back?.length) { const [other, g] = back.pop(); drop[f] = 1; other[g] = 1; }
      else { const key = `${least},${q},${r}`; if (!pairs.has(key)) pairs.set(key, []); pairs.get(key).push([drop, f]); }
    }
    return drop;
  });
  const results = parts.map(({ positions, indices, materialIds, bottom, added }, m) => {
    const kept = [], materials = [];
    for (let f = 0; f < materialIds.length; f++) {
      if (dropped[m][f]) continue;
      const [x, y, z] = [indices[f * 3], indices[f * 3 + 1], indices[f * 3 + 2]]; kept.push(x, y, z); materials.push(materialIds[f]);
      if (bottom[f]) contact += ((positions[y * 3] - positions[x * 3]) * (positions[z * 3 + 2] - positions[x * 3 + 2]) - (positions[y * 3 + 2] - positions[x * 3 + 2]) * (positions[z * 3] - positions[x * 3])) / 2;
    }
    return { positions, indices: Uint32Array.from(kept), materialIds: Uint16Array.from(materials), added };
  });
  return { contact, meshes: results, parts: results.map(({ indices, materialIds, added }) => ({ indices, materialIds, added })) };
}
