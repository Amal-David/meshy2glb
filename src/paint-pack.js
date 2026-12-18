// Typed-array hand-off between the page and the paint worker. Structured-cloning
// one object per vertex is the slow, memory-hungry part of a large job; flat
// buffers are transferred instead and vertices are shared between faces again.
export function unpackPaintInput({ positions, uvs, linears, indices, faceGroups, faceMaterials, groupNames }) {
  const count = positions.length / 3, vertices = new Array(count), triangles = new Array(indices.length / 3);
  if (!Number.isInteger(count) || uvs.length !== count * 2 || linears.length !== count * 3 || !Number.isInteger(triangles.length) || faceGroups.length !== triangles.length || faceMaterials.length !== triangles.length) throw new Error('Malformed paint input');
  for (let i = 0; i < count; i++) vertices[i] = { p: [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]], uv: [uvs[i * 2], uvs[i * 2 + 1]], linear: [linears[i * 3], linears[i * 3 + 1], linears[i * 3 + 2]] };
  for (let i = 0; i < triangles.length; i++) {
    const a = indices[i * 3], b = indices[i * 3 + 1], c = indices[i * 3 + 2], group = groupNames[faceGroups[i]];
    if (a >= count || b >= count || c >= count || group === undefined) throw new Error('Malformed paint input');
    triangles[i] = { v: [vertices[a], vertices[b], vertices[c]], group, material: faceMaterials[i] };
  }
  return triangles;
}
export function packPaintResult({ triangles, palette, labels, report }) {
  const positions = new Float64Array(triangles.length * 9), faceGroups = new Uint32Array(triangles.length), names = new Map();
  for (let i = 0; i < triangles.length; i++) {
    const t = triangles[i]; let group = names.get(t.group);
    if (group === undefined) { group = names.size; names.set(t.group, group); }
    faceGroups[i] = group;
    for (let j = 0; j < 3; j++) { const p = t.v[j].p, at = i * 9 + j * 3; positions[at] = p[0]; positions[at + 1] = p[1]; positions[at + 2] = p[2]; }
  }
  return { positions, faceGroups, groupNames: [...names.keys()], labels, palette, report };
}
