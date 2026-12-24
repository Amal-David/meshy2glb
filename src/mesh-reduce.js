// Triangle reduction with meshoptimizer's simplifier. It only picks among the vertices
// that exist, so texture coordinates, normals, colors and rigs stay attached.
import { MeshoptSimplifier } from './vendor/meshoptimizer/meshopt_simplifier.js';
import { VertexIndex } from './vertex-index.js';

// Vertices alike in every attribute become one; anything else is a seam to keep.
function weldAlike({ positions, attributes, stride }) {
  const count = positions.length / 3, levels = 1 + Math.ceil(stride / 3), index = new VertexIndex(count * levels), first = new Map(), out = new Uint32Array(count);
  for (let v = 0; v < count; v++) {
    let id = index.id(0, positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
    for (let level = 1; level < levels; level++) { const at = v * stride + (level - 1) * 3, end = v * stride + stride; id = index.id(id * levels + level, attributes[at], at + 1 < end ? attributes[at + 1] : 0, at + 2 < end ? attributes[at + 2] : 0); }
    if (!first.has(id)) first.set(id, v);
    out[v] = first.get(id);
  }
  return out;
}

// parts: [{ positions, indices, materialIds, attributes, stride, weights }]. Returns new
// { indices, materialIds } per part, pointing at the same vertices.
export async function reduceMeshes(parts, target) {
  if (!Number.isInteger(target) || target < 4) throw new Error('Choose a target of at least 4 triangles');
  await MeshoptSimplifier.ready;
  const total = parts.reduce((sum, part) => sum + part.materialIds.length, 0);
  if (target >= total) throw new Error(`The model already has ${total.toLocaleString('en-US')} triangles; choose a lower target`);
  const chunks = parts.flatMap(part => [...new Set(part.materialIds)].map(material => ({ part, material })));
  // Materials and meshes are reduced one by one, so the borders they share must not move.
  const flags = chunks.length > 1 ? ['LockBorder', 'Sparse'] : [];
  return parts.map(part => {
    const positions = Float32Array.from(part.positions), alike = weldAlike(part), indices = [], materialIds = [];
    for (const { material } of chunks.filter(chunk => chunk.part === part)) {
      const faces = []; part.materialIds.forEach((id, t) => { if (id === material) for (let k = 0; k < 3; k++) faces.push(alike[part.indices[t * 3 + k]]); });
      const goal = Math.max(1, Math.floor(faces.length / 3 * target / total)) * 3;
      const run = (input, extra) => MeshoptSimplifier.simplifyWithAttributes(input, positions, 3, part.attributes, part.stride, part.weights, null, goal, 1, [...flags, ...extra])[0];
      let result = run(Uint32Array.from(faces), []);
      // Seams and damaged edges can hold the count up; then let it cross seams.
      if (result.length > goal * 1.01) result = run(result, ['Permissive']);
      for (const v of result) indices.push(v);
      for (let i = 0; i < result.length; i += 3) materialIds.push(material);
    }
    return { indices: Uint32Array.from(indices), materialIds: Uint16Array.from(materialIds) };
  });
}
