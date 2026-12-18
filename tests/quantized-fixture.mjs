import { writeGlb } from '../src/glb.js';

// One triangle with int16 normalized positions, int8 normalized normals and uint16 indices.
export function quantizedGlb() {
  const bin = new Uint8Array(36);
  new Int16Array(bin.buffer, 0, 9).set([0, 0, 0, 32767, 0, 0, 0, -32767, 0]);
  new Int8Array(bin.buffer, 18, 12).set([0, 0, 126, 0, 0, 0, 126, 0, 0, 0, 90, 90]);
  new Uint16Array(bin.buffer, 30, 3).set([0, 1, 2]);
  const json = { asset: { version: '2.0' }, extensionsUsed: ['KHR_mesh_quantization'], extensionsRequired: ['KHR_mesh_quantization'], buffers: [{ byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 18 }, { buffer: 0, byteOffset: 18, byteLength: 12, byteStride: 4 }, { buffer: 0, byteOffset: 30, byteLength: 6 }],
    accessors: [{ bufferView: 0, componentType: 5122, normalized: true, count: 3, type: 'VEC3', min: [0, -32767, 0], max: [32767, 0, 0] }, { bufferView: 1, componentType: 5120, normalized: true, count: 3, type: 'VEC3' }, { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }], nodes: [{ mesh: 0, scale: [2, 2, 2] }], scenes: [{ nodes: [0] }], scene: 0 };
  return writeGlb(json, bin);
}
