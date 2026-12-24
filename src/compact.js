// A smaller GLB for the web and games: textures shrunk to a limit, geometry packed with
// EXT_meshopt_compression. Floats stay floats (the exponential filter), so node transforms,
// rigs and clips are left as they are. The encoder and the image step come from the caller.
import { MAX_BYTES, parseGlb, writeGlb, align4 } from './glb.js';

const SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }, ARRAYS = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const powerBelow = value => Math.floor(Math.log2(value));
// The smallest step with which a value still fits 24 bits; about what a float itself can hold.
const finest = value => powerBelow(value) - 21;
// The exponent of the step that floats of an attribute are rounded to, or null to keep them exact:
// skin weights must add up to one, and custom attributes may hold ids. Texture coordinates keep
// 1/32768 of the texture, which stays under a texel at 16K.
const stepFor = (name, position) => name === 'POSITION' ? position : /^TEXCOORD_\d+$/.test(name) ? -15 : /^(NORMAL|TANGENT|COLOR_\d+)$/.test(name) ? -11 : null;
// Positions keep 1/32768 of the model's size. Meshes placed the same way in the scene share one
// step, so that a border between two of them stays closed. Returns a step per mesh.
function positionSteps({ scenes = [], nodes = [], meshes = [], accessors }) {
  const spaces = new Map(), space = new Array(meshes.length), seen = new Set();
  const visit = (id, parent) => {
    if (seen.has(id)) return; seen.add(id); const { matrix, translation, rotation, scale, mesh, children = [] } = nodes[id], own = [matrix, translation, rotation, scale];
    const key = own.some(Boolean) ? `${parent}/${JSON.stringify(own)}` : parent; if (mesh !== undefined) space[mesh] ??= key; children.forEach(child => visit(child, key));
  };
  scenes.forEach(scene => scene.nodes?.forEach(id => visit(id, '')));
  meshes.forEach((mesh, m) => {
    const key = space[m] ??= `mesh ${m}`; if (!spaces.has(key)) spaces.set(key, { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }); const box = spaces.get(key);
    for (const { attributes } of mesh.primitives) { const { min, max } = accessors[attributes.POSITION] ?? {}; if (min && max) for (let c = 0; c < 3; c++) { box.min[c] = Math.min(box.min[c], min[c]); box.max[c] = Math.max(box.max[c], max[c]); } }
  });
  return space.map(key => { const { min, max } = spaces.get(key), size = Math.max(...max.map((v, c) => v - min[c])); return size > 0 && size < Infinity ? Math.max(powerBelow(size / 32768), finest(Math.max(...max.map(Math.abs), ...min.map(Math.abs)))) : null; });
}
// Floats as the exponential filter stores them: a signed 24-bit multiple of 2 ** step. A step too
// small for the largest value is raised.
function roundTo(data, step) {
  let most = 0; for (const v of data) { const size = Math.abs(v); if (size > most) most = size; }
  const exponent = Math.max(-100, step, most ? finest(most) : -100), unit = 2 ** exponent;
  return { unit, stored: Int32Array.from(data, v => (exponent << 24) | (Math.round(v / unit) & 0xffffff)) };
}

// shrinkImage: async (bytes, mimeType) => { bytes, mimeType }, or null to leave textures alone.
export async function compactGlb(buffer, { encoder, shrinkImage = null, geometry = true }) {
  const { json: source, bin } = parseGlb(buffer), json = structuredClone(source), views = json.bufferViews ?? [], accessors = json.accessors ?? [];
  if ((json.buffers ?? []).length > 1 || json.buffers?.[0]?.uri || views.some(view => view.extensions)) throw new Error('This GLB is packed in a way that cannot be made smaller here');
  const chunks = [], outViews = []; let total = 0, unpacked = 0;
  const place = bytes => { const offset = align4(total); chunks.push({ offset, bytes }); total = offset + bytes.length; return offset; };
  const bytesOf = view => bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
  const compressed = (packed, count, byteStride, mode, filter, target) => {
    const byteLength = count * byteStride, byteOffset = align4(unpacked); unpacked = byteOffset + byteLength;
    return outViews.push({ buffer: 1, byteOffset, byteLength, ...(mode === 'ATTRIBUTES' ? { byteStride } : {}), target, extensions: { EXT_meshopt_compression: { buffer: 0, byteOffset: place(packed), byteLength: packed.length, byteStride, count, mode, ...(filter ? { filter } : {}) } } }) - 1;
  };
  const packed = new Set();
  if (geometry) {
    await encoder.ready;
    const steps = positionSteps(json), primitives = (json.meshes ?? []).flatMap(mesh => mesh.primitives), stepOf = (json.meshes ?? []).flatMap((mesh, m) => mesh.primitives.map(() => steps[m])), users = new Map(), lists = primitives.map(primitive => [primitive.attributes, ...primitive.targets ?? []].flatMap(Object.entries));
    lists.forEach((list, i) => [...list.map(([, index]) => index), primitives[i].indices].forEach(index => { if (index !== undefined) users.set(index, (users.get(index) ?? new Set()).add(i)); }));
    // Everything else that reads an accessor, such as a clip or a skin, keeps it as it is.
    for (const index of [...(json.animations ?? []).flatMap(clip => clip.samplers.flatMap(({ input, output }) => [input, output])), ...(json.skins ?? []).map(skin => skin.inverseBindMatrices)]) users.delete(index);
    const plain = index => { const a = accessors[index]; return users.has(index) && a.bufferView !== undefined && !a.sparse && SIZE[a.type] && ARRAYS[a.componentType]; };
    // The format takes vertex data in multiples of four bytes; other attributes stay as they are.
    const aligned = index => SIZE[accessors[index].type] * ARRAYS[accessors[index].componentType].BYTES_PER_ELEMENT % 4 === 0;
    const read = index => {
      const a = accessors[index], view = views[a.bufferView], Type = ARRAYS[a.componentType], width = SIZE[a.type], bytes = width * Type.BYTES_PER_ELEMENT, stride = view.byteStride ?? bytes, start = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
      if (start + (a.count - 1) * stride + bytes > bin.length) throw new Error('Accessor is out of bounds');
      const out = new Uint8Array(a.count * bytes); for (let i = 0; i < a.count; i++) out.set(bin.subarray(start + i * stride, start + i * stride + bytes), i * bytes);
      return new Type(out.buffer);
    };
    primitives.forEach((primitive, i) => {
      const own = lists[i], indexed = primitive.indices !== undefined && plain(primitive.indices) && (primitive.mode ?? 4) === 4 && accessors[primitive.indices].count % 3 === 0; let order = null, unique = 0;
      if (indexed && !packed.has(primitive.indices)) {
        const a = accessors[primitive.indices], indices = Uint32Array.from(read(primitive.indices)), count = accessors[primitive.attributes.POSITION].count;
        if (indices.some(v => v >= count)) throw new Error('Triangle index is out of bounds');
        // Neighboring triangles next to each other pack best. Vertices shared with another primitive must stay put.
        if ([primitive.indices, ...own.map(([, index]) => index)].every(index => plain(index) && users.get(index).size === 1) && own.every(([, index]) => aligned(index))) [order, unique] = encoder.reorderMesh(indices, true, true);
        const wide = (order ? unique : count) > 65535, data = wide ? indices : Uint16Array.from(indices);
        a.componentType = wide ? 5125 : 5123; a.byteOffset = 0; delete a.min; delete a.max;
        a.bufferView = compressed(encoder.encodeGltfBuffer(new Uint8Array(data.buffer), data.length, wide ? 4 : 2, 'TRIANGLES'), data.length, wide ? 4 : 2, 'TRIANGLES', null, 34963); packed.add(primitive.indices);
      }
      for (const [name, index] of own) {
        if (packed.has(index) || !plain(index) || !aligned(index)) continue;
        const a = accessors[index], width = SIZE[a.type], step = a.componentType === 5126 ? stepFor(name, stepOf[i]) : null; let data = read(index);
        if (order) { const moved = new data.constructor(unique * width); for (let v = 0; v < order.length; v++) if (order[v] !== 0xffffffff) for (let c = 0; c < width; c++) moved[order[v] * width + c] = data[v * width + c]; data = moved; a.count = unique; }
        const stride = width * data.BYTES_PER_ELEMENT; let bytes = new Uint8Array(data.buffer);
        if (step !== null) {
          const { stored, unit } = roundTo(data, step); bytes = new Uint8Array(stored.buffer);
          // Bounds must hold for the values as they will be read back.
          if (a.min || a.max || name === 'POSITION') {
            a.min = new Array(width).fill(Infinity); a.max = new Array(width).fill(-Infinity);
            for (let k = 0; k < stored.length; k++) { const c = k % width, v = (stored[k] << 8 >> 8) * unit; if (v < a.min[c]) a.min[c] = v; if (v > a.max[c]) a.max[c] = v; }
          }
        }
        a.byteOffset = 0; a.bufferView = compressed(encoder.encodeGltfBuffer(bytes, a.count, stride, 'ATTRIBUTES'), a.count, stride, 'ATTRIBUTES', step !== null ? 'EXPONENTIAL' : null, 34962); packed.add(index);
      }
    });
  }
  // What was not packed is copied over.
  const moved = new Map(), move = index => { if (!moved.has(index)) moved.set(index, outViews.push({ ...views[index], buffer: 0, byteOffset: place(bytesOf(views[index])) }) - 1); return moved.get(index); };
  accessors.forEach((a, index) => { if (a.bufferView !== undefined && !packed.has(index)) a.bufferView = move(a.bufferView); for (const part of [a.sparse?.indices, a.sparse?.values]) if (part) part.bufferView = move(part.bufferView); });
  const images = new Map();
  for (const image of json.images ?? []) {
    if (image.bufferView === undefined) continue;
    const key = image.bufferView;
    if (!images.has(key)) { const bytes = bytesOf(views[key]), next = shrinkImage ? await shrinkImage(bytes, image.mimeType) : { bytes, mimeType: image.mimeType }; images.set(key, { mimeType: next.mimeType, view: outViews.push({ buffer: 0, byteOffset: place(next.bytes), byteLength: next.bytes.length }) - 1 }); }
    image.bufferView = images.get(key).view; image.mimeType = images.get(key).mimeType;
  }
  if (outViews.length) json.bufferViews = outViews;
  json.buffers = total ? [{ byteLength: total }] : undefined;
  if (packed.size) {
    // The second buffer only describes the unpacked layout; it holds no data.
    json.buffers.push({ byteLength: unpacked, extensions: { EXT_meshopt_compression: { fallback: true } } });
    for (const key of ['extensionsUsed', 'extensionsRequired']) json[key] = [...new Set([...json[key] ?? [], 'EXT_meshopt_compression'])];
  }
  if (total > MAX_BYTES) throw new Error('Output exceeds 256 MiB');
  const binary = new Uint8Array(total); for (const { offset, bytes } of chunks) binary.set(bytes, offset);
  return writeGlb(json, binary);
}
