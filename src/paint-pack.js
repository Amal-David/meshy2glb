// Typed-array hand-off between the page and the paint worker. Structured-cloning
// one object per vertex is the slow, memory-hungry part of a large job; flat
// buffers are transferred instead and vertices are shared between faces again.
export function unpackPaintInput({ positions, uvs, linears, indices, faceGroups, faceMaterials, groupNames }) {
  const count = positions.length / 3, triCount = indices.length / 3;
  if (!Number.isInteger(count) || uvs.length !== count * 2 || linears.length !== count * 3 || !Number.isInteger(triCount) || faceGroups.length !== triCount || faceMaterials.length !== triCount) throw new Error('Malformed paint input');
  const vertices = new Array(count);
  for (let i = 0, p3 = 0, u2 = 0; i < count; i++, p3 += 3, u2 += 2) {
    vertices[i] = {
      p: [positions[p3], positions[p3 + 1], positions[p3 + 2]],
      uv: [uvs[u2], uvs[u2 + 1]],
      linear: [linears[p3], linears[p3 + 1], linears[p3 + 2]]
    };
  }
  const triangles = new Array(triCount), gLen = groupNames.length;
  for (let i = 0, i3 = 0; i < triCount; i++, i3 += 3) {
    const a = indices[i3], b = indices[i3 + 1], c = indices[i3 + 2], gIdx = faceGroups[i];
    if (a < 0 || b < 0 || c < 0 || gIdx < 0 || a >= count || b >= count || c >= count || gIdx >= gLen) throw new Error('Malformed paint input');
    const group = groupNames[gIdx];
    if (group === undefined) throw new Error('Malformed paint input');
    triangles[i] = { v: [vertices[a], vertices[b], vertices[c]], group, material: faceMaterials[i] };
  }
  return triangles;
}

export function packPaintResult({ triangles, palette, labels, report }) {
  const n = triangles.length;
  const positions = new Float64Array(n * 9), faceGroups = new Uint32Array(n), names = new Map();
  let lastName, lastId = -1;
  for (let i = 0, at = 0; i < n; i++, at += 9) {
    const t = triangles[i], gName = t.group;
    let group;
    if (gName === lastName && lastId >= 0) {
      group = lastId;
    } else {
      group = names.get(gName);
      if (group === undefined) { group = names.size; names.set(gName, group); }
      lastName = gName; lastId = group;
    }
    faceGroups[i] = group;
    const tv = t.v, p0 = tv[0].p, p1 = tv[1].p, p2 = tv[2].p;
    positions[at] = p0[0]; positions[at + 1] = p0[1]; positions[at + 2] = p0[2];
    positions[at + 3] = p1[0]; positions[at + 4] = p1[1]; positions[at + 5] = p1[2];
    positions[at + 6] = p2[0]; positions[at + 7] = p2[1]; positions[at + 8] = p2[2];
  }
  return { positions, faceGroups, groupNames: [...names.keys()], labels, palette, report };
}
