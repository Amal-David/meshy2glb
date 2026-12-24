// Three.js duck-typed geometry extraction: no renderer/library dependency.
// A snapshot is a static pose; it never claims to retain a rig or animation.
export function visibleMeshes(root) {
  const result = [], seen = new Set(), stack = [[root, '0']];
  while (stack.length) {
    const [node, id] = stack.pop();
    if (!node || seen.has(node) || node.visible === false) continue;
    seen.add(node); if (seen.size > 20000) throw new Error('Scene node budget exceeded');
    if (node.isMesh && node.geometry?.attributes?.position) result.push({ node, id });
    const children = node.children ?? []; for (let i = children.length - 1; i >= 0; i--) stack.push([children[i], `${id}.${i}`]);
  }
  return result;
}
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function multiply(a, b) {
  const c = new Array(16).fill(0);
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) c[col * 4 + row] += a[k * 4 + row] * b[col * 4 + k];
  return c;
}
function mirrored(m) { return m[0]*(m[5]*m[10]-m[6]*m[9])-m[4]*(m[1]*m[10]-m[2]*m[9])+m[8]*(m[1]*m[6]-m[2]*m[5]) < 0; }
export function attribute(attr, i, size) {
  if (!attr || i < 0 || i >= attr.count) throw new Error('Missing or invalid vertex attribute');
  const methods = ['getX', 'getY', 'getZ', 'getW'];
  return Array.from({ length: size }, (_, c) => {
    if (typeof attr[methods[c]] !== 'function') throw new Error('Unsupported vertex-attribute representation');
    const value = attr[methods[c]](i); if (!Number.isFinite(value)) throw new Error('Non-finite vertex attribute'); return value;
  });
}
// each: called with every part in place of returning them all, for models that repeat a part many times.
// maxTriangles bounds memory; limitMessage lets a caller explain its own budget.
export function snapshot(root, { selected, maxTriangles = 250000, withAttributes = false, limitMessage, each } = {}) {
  root.updateWorldMatrix?.(true, true);
  const output = [], emit = each ?? (part => output.push(part)), wanted = selected && new Set(selected); let total = 0;
  for (const { node, id } of visibleMeshes(root)) {
    if (wanted && !wanted.has(id)) continue;
    const geo = node.geometry, pos = geo.attributes.position, ix = geo.index, multi = Array.isArray(node.material), materials = multi ? node.material : [node.material];
    const count = ix?.count ?? pos.count, start = Math.max(0, geo.drawRange?.start ?? 0), end = Math.min(count, start + (geo.drawRange?.count ?? Infinity));
    if (!Number.isInteger(start) || start % 3 || end % 3) throw new Error('Non-triangle draw range is unsupported');
    if (node.isInstancedMesh && node.morphTexture) throw new Error('Per-instance morph textures cannot be baked safely');
    const instances = node.isInstancedMesh ? node.count : 1;
    if (!Number.isInteger(instances) || instances < 0 || instances > 10000) throw new Error('Invalid instance count');
    const vertexCount = pos.count, vector = node.position?.clone?.(), deformed = node.isSkinnedMesh || geo.morphAttributes?.position?.length;
    const reader = node.getVertexPosition && vector, direct = typeof pos.getX === 'function' && typeof pos.getY === 'function' && typeof pos.getZ === 'function';
    const groups = multi ? geo.groups ?? [] : null, remap = Number.isInteger(vertexCount) && vertexCount >= 0 ? new Int32Array(vertexCount) : null;
    for (let instance = 0; instance < instances; instance++) {
      let m = Array.from(node.matrixWorld?.elements ?? identity);
      if (node.isInstancedMesh) {
        if (!node.instanceMatrix?.array) throw new Error('Instance transforms are unavailable');
        m = multiply(m, Array.from(node.instanceMatrix.array.slice(instance * 16, instance * 16 + 16)));
      }
      const flip = mirrored(m), positions = [], indices = [], materialIds = [], sourceIndex = [], hidden = [];
      remap?.fill(-1);
      const read = index => {
        if (!remap || !Number.isInteger(index) || index >= vertexCount || index < 0) throw new Error(remap ? 'Invalid geometry index' : 'Missing or invalid vertex attribute');
        const known = remap[index]; if (known >= 0) return known;
        if (deformed && !reader) throw new Error('Cannot bake this deformed mesh safely');
        let x, y, z;
        if (reader) { node.getVertexPosition(index, vector); x = vector.x; y = vector.y; z = vector.z; }
        else {
          if (!direct) throw new Error('Unsupported vertex-attribute representation');
          x = pos.getX(index); y = pos.getY(index); z = pos.getZ(index);
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new Error('Non-finite vertex attribute');
        }
        const wx = m[0]*x+m[4]*y+m[8]*z+m[12], wy = m[1]*x+m[5]*y+m[9]*z+m[13], wz = m[2]*x+m[6]*y+m[10]*z+m[14];
        if (!(Math.abs(wx) <= 1e15) || !(Math.abs(wy) <= 1e15) || !(Math.abs(wz) <= 1e15)) throw new Error('Invalid world-space position');
        const outIndex = positions.length / 3; positions.push(wx, wy, wz); remap[index] = outIndex;
        if (withAttributes) sourceIndex.push(index);
        return outIndex;
      };
      for (let at = start; at < end; at += 3) {
        let materialIndex = 0;
        if (groups) { const group = groups.find(g => at >= g.start && at < g.start + g.count); materialIndex = group?.materialIndex ?? 0; }
        if (materials[materialIndex]?.visible === false) { if (withAttributes) hidden.push({ material: materialIndex, corners: [0, 1, 2].map(k => ix ? ix.getX(at + k) : at + k) }); continue; }
        if (++total > maxTriangles) throw new Error(limitMessage ?? `Snapshot exceeds ${maxTriangles.toLocaleString('en-US')} triangles; select fewer meshes`);
        const a = read(ix ? ix.getX(at) : at), b = read(ix ? ix.getX(at + 1) : at + 1), c = read(ix ? ix.getX(at + 2) : at + 2);
        if (flip) indices.push(a, c, b); else indices.push(a, b, c);
        materialIds.push(materialIndex);
      }
      if (indices.length) emit({ id: `${id}:${instance}`, name: node.name || 'Mesh', positions, indices, materialIds, ...(withAttributes ? { node, materials, geometry: geo, sourceIndex, hidden, instance, instanceColor: node.instanceColor } : {}) });
    }
  }
  if (!total) throw new Error('No selected visible geometry');
  return output;
}
