import { readFile } from 'node:fs/promises';
import { parseGlb, writeGlb, align4 } from '../src/glb.js';

// 16 × 16 pixels: red above, blue below left, green below right. Made for these tests with
// basis_universal, as ETC1S and as UASTC.
export const KTX2 = {
  etc1s: 'q0tUWCAyMLsNChoKAAAAAAEAAAAQAAAAEAAAAAAAAAAAAAAAAQAAAAEAAAABAAAAaAAAACwAAACUAAAAJAAAALgAAAAAAAAAhgAAAAAAAAA+AQAAAAAAAAIAAAAAAAAAAAAAAAAAAAAsAAAAAAAAAAIAKACjAQIAAwMAAAgAAAAAAAAAAAA/AAAAAAAAAAAA/////x8AAABLVFh3cml0ZXIAQmFzaXMgVW5pdmVyc2FsIDIuNTAAAAMAAQAtAAAABQAAACwAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAYwIQAAQAAABDkiagCmBIAAAAAAEAGqBSAGQAAAAAAAKQJABMAAAAAAAAIGBesqqqqAhTARAAAAAAAAOKBADABAAAAAACAIARMBAAAAAAAIG0cgIkAAAAAAACkABAA4QE=',
  uastc: 'q0tUWCAyMLsNChoKAAAAAAEAAAAQAAAAEAAAAAAAAAAAAAAAAQAAAAEAAAACAAAAaAAAACwAAACUAAAAJAAAAAAAAAAAAAAAAAAAAAAAAAC4AAAAAAAAADEAAAAAAAAAAAEAAAAAAAAsAAAAAAAAAAIAKACmAQIAAwMAABAAAAAAAAAAAAB/AAAAAAAAAAAA/////x8AAABLVFh3cml0ZXIAQmFzaXMgVW5pdmVyc2FsIDIuNTAAACi1L/1gAAA9AQC4l9vD4z/ahADXw4P7PyJkAwPZ498MKwAFAByCBMBiwMJtZgov4AI='
};
function glb(json, chunks) {
  let total = 0; const views = chunks.map(bytes => { const byteOffset = align4(total); total = byteOffset + bytes.length; return { buffer: 0, byteOffset, byteLength: bytes.length }; }), binary = new Uint8Array(total);
  chunks.forEach((bytes, i) => binary.set(bytes, views[i].byteOffset));
  return writeGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: 'Part' }], bufferViews: views, buffers: [{ byteLength: total }], ...json }, binary);
}
const raw = array => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
// An upright unit square whose texture is an image of the given type.
export function texturedQuad(image, mimeType, ktx2 = false) {
  const positions = new Float32Array([0,0,0, 1,0,0, 1,1,0, 0,1,0]), uvs = new Float32Array([0,1, 1,1, 1,0, 0,0]), indices = new Uint16Array([0,1,2, 0,2,3]);
  return glb({
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }], materials: [{ name: 'Paint', pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } }],
    textures: [ktx2 ? { extensions: { KHR_texture_basisu: { source: 0 } } } : { source: 0 }], images: [{ bufferView: 3, mimeType, name: 'colors' }], ...(ktx2 ? { extensionsUsed: ['KHR_texture_basisu'], extensionsRequired: ['KHR_texture_basisu'] } : {}),
    accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [0,0,0], max: [1,1,0] }, { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' }, { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' }]
  }, [raw(positions), raw(uvs), raw(indices), image]);
}
// Packs the first primitive of a plain GLB with the Draco encoder that ships with Three.js.
export async function dracoGlb(plain) {
  const module = { exports: {} }; new Function('module', 'exports', await readFile(new URL('../node_modules/three/examples/jsm/libs/draco/gltf/draco_encoder.js', import.meta.url), 'utf8'))(module, module.exports);
  const draco = module.exports(), { json, bin } = parseGlb(plain), primitive = json.meshes[0].primitives[0];
  const read = (index, Type, width) => { const a = json.accessors[index], v = json.bufferViews[a.bufferView]; return new Type(bin.slice(v.byteOffset, v.byteOffset + a.count * width * Type.BYTES_PER_ELEMENT).buffer); };
  const positions = read(primitive.attributes.POSITION, Float32Array, 3), indices = Uint32Array.from(read(primitive.indices, Uint32Array, 1)), encoder = new draco.Encoder(), builder = new draco.MeshBuilder(), mesh = new draco.Mesh(), out = new draco.DracoInt8Array();
  const id = builder.AddFloatAttributeToMesh(mesh, draco.POSITION, positions.length / 3, 3, positions); builder.AddFacesToMesh(mesh, indices.length / 3, indices); encoder.SetEncodingMethod(draco.MESH_EDGEBREAKER_ENCODING);
  const length = encoder.EncodeMeshToDracoBuffer(mesh, out), bytes = Uint8Array.from({ length }, (_, i) => out.GetValue(i));
  const { min, max, count } = json.accessors[primitive.attributes.POSITION];
  return glb({
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: id } } } }] }], extensionsUsed: ['KHR_draco_mesh_compression'], extensionsRequired: ['KHR_draco_mesh_compression'],
    accessors: [{ componentType: 5126, count, type: 'VEC3', min, max }, { componentType: 5125, count: indices.length, type: 'SCALAR' }]
  }, [bytes]);
}
