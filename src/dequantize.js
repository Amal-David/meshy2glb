import { MAX_BYTES, parseGlb, writeGlb, align4 } from './glb.js';

// KHR_mesh_quantization stores positions, normals, tangents and UVs as small
// integers. Slicers and many older importers only read the core float layout and
// report such a file as having no geometry. This rewrites those accessors as
// plain FLOAT data; values, node transforms, materials, textures, skins and
// animation are left exactly as they were.
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const READ = { 5120: ['getInt8', 1, 127], 5121: ['getUint8', 1, 255], 5122: ['getInt16', 2, 32767], 5123: ['getUint16', 2, 65535], 5125: ['getUint32', 4, 1] };
const geometric = name => name === 'POSITION' || name === 'NORMAL' || name === 'TANGENT' || /^TEXCOORD_\d+$/.test(name);

export function dequantizeGlb(buffer) {
  const { json, bin } = parseGlb(buffer), accessors = json.accessors ?? [], views = json.bufferViews ?? [];
  const targets = new Map();
  const note = (attributes, morph) => { for (const [name, index] of Object.entries(attributes ?? {})) if (geometric(name) && accessors[index] && accessors[index].componentType !== 5126) targets.set(index, { name, morph }); };
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives ?? []) { note(primitive.attributes, false); for (const target of primitive.targets ?? []) note(target, true); }
  if (!targets.size) return buffer;
  // External or still-compressed data cannot be rewritten here; leave the file as it is.
  if ((json.buffers ?? []).length !== 1 || json.buffers[0].uri || views.some(v => (v.buffer ?? 0) !== 0 || v.extensions?.EXT_meshopt_compression)) return buffer;
  for (const index of targets.keys()) { const a = accessors[index]; if (a.sparse || a.bufferView == null || !READ[a.componentType] || !COMPONENTS[a.type]) return buffer; }

  const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength), converted = new Map();
  for (const [index, { name, morph }] of targets) {
    const a = accessors[index], view = views[a.bufferView], [method, bytes, scale] = READ[a.componentType], size = COMPONENTS[a.type];
    const stride = view?.byteStride ?? bytes * size, start = (view?.byteOffset ?? 0) + (a.byteOffset ?? 0);
    if (!view || !Number.isSafeInteger(a.count) || a.count <= 0 || !Number.isSafeInteger(start) || start < 0 || stride < bytes * size || start + (a.count - 1) * stride + bytes * size > bin.length) throw new Error('Quantized accessor is out of bounds');
    const out = new Float32Array(a.count * size), signed = a.componentType === 5120 || a.componentType === 5122;
    for (let i = 0; i < a.count; i++) for (let c = 0; c < size; c++) {
      const raw = data[method](start + i * stride + c * bytes, true);
      out[i * size + c] = a.normalized ? (signed ? Math.max(raw / scale, -1) : raw / scale) : raw;
    }
    // Integer-encoded unit vectors are only approximately unit length. Morph deltas are not directions.
    if (!morph && (name === 'NORMAL' || name === 'TANGENT')) for (let i = 0; i < a.count; i++) {
      const at = i * size, length = Math.hypot(out[at], out[at + 1], out[at + 2]);
      if (length > 0) { out[at] /= length; out[at + 1] /= length; out[at + 2] /= length; }
      if (name === 'TANGENT' && size === 4) out[at + 3] = out[at + 3] < 0 ? -1 : 1;
    }
    converted.set(index, out);
  }

  // A view is dropped only when every accessor that used it has been rewritten.
  const uses = new Array(views.length).fill(0), rewritten = new Array(views.length).fill(0);
  accessors.forEach((a, index) => {
    if (a.bufferView != null) { uses[a.bufferView]++; if (converted.has(index)) rewritten[a.bufferView]++; }
    for (const part of [a.sparse?.indices, a.sparse?.values]) if (part?.bufferView != null) uses[part.bufferView]++;
  });
  for (const image of json.images ?? []) if (image.bufferView != null) uses[image.bufferView]++;
  const chunks = [], outViews = []; let total = 0;
  const place = bytes => { const offset = align4(total); chunks.push({ offset, bytes }); total = offset + bytes.length; if (total > MAX_BYTES) throw new Error('Decoded model exceeds 256 MiB'); return offset; };
  views.forEach((view, index) => {
    const offset = view.byteOffset ?? 0;
    if (offset + view.byteLength > bin.length) throw new Error('Buffer view is out of bounds');
    // Indices stay stable: an emptied view becomes a one-byte placeholder nothing refers to.
    if (uses[index] && uses[index] === rewritten[index]) outViews.push({ buffer: 0, byteOffset: 0, byteLength: 1 });
    else outViews.push({ ...view, buffer: 0, byteOffset: place(bin.subarray(offset, offset + view.byteLength)) });
  });
  if (!total) place(new Uint8Array(4));
  const outAccessors = accessors.map((a, index) => {
    const out = converted.get(index); if (!out) return a;
    const size = COMPONENTS[a.type], next = { ...a, bufferView: outViews.length, byteOffset: 0, componentType: 5126 };
    delete next.normalized;
    if (a.min || a.max || targets.get(index).name === 'POSITION') {
      const min = new Array(size).fill(Infinity), max = new Array(size).fill(-Infinity);
      for (let i = 0; i < out.length; i++) { const c = i % size, v = out[i]; if (v < min[c]) min[c] = v; if (v > max[c]) max[c] = v; }
      next.min = min; next.max = max;
    }
    outViews.push({ buffer: 0, byteOffset: place(new Uint8Array(out.buffer)), byteLength: out.byteLength, ...(targets.get(index).morph ? {} : { target: 34962 }) });
    return next;
  });
  const output = { ...json, accessors: outAccessors, bufferViews: outViews, buffers: [{ ...json.buffers[0], byteLength: total }] };
  for (const key of ['extensionsUsed', 'extensionsRequired']) {
    const kept = (json[key] ?? []).filter(e => e !== 'KHR_mesh_quantization');
    if (kept.length) output[key] = kept; else delete output[key];
  }
  const binary = new Uint8Array(total); for (const { offset, bytes } of chunks) binary.set(bytes, offset);
  return writeGlb(output, binary);
}
// True when a GLB needs decoding before a strict importer can read its geometry.
export function needsPlainGeometry(json) {
  return (json?.extensionsUsed ?? []).some(e => e === 'KHR_mesh_quantization' || e === 'EXT_meshopt_compression');
}
