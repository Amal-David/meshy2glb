import * as THREE from 'three';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { geometryGlb, parseGlb } from './glb.js';
import { snapshot, visibleMeshes } from './snapshot.js';
import { painted3mf, coloredStlZip } from './paint-adapter.js';
import { bounds, checkScale, placed, placement, stlBytes } from './print.js';
import { weldMeshes } from './vertex-index.js';
import { objZip } from './obj-zip.js';
import { workerJob } from './jobs.js';

export const formatNotes = {
  glb: 'A plain GLB is returned byte for byte. Meshopt-compressed or quantized sources, including .meshy, are decoded to standard float geometry so slicers and older importers can read them. Regenerated GLBs preserve supported scene data and clips, not every custom extension.',
  'glb-small': 'For the web and games. Textures above the chosen size shrink and become JPEG; those with fully transparent parts stay as they are; packed geometry uses EXT_meshopt_compression, which three.js, Babylon.js and this app read, but Blender and slicers may not. Turn packing off for those.',
  gltf: 'Self-contained glTF with standard float geometry, supported clips and embedded resources. Unknown extensions may not survive regeneration.',
  obj: 'Geometry and UVs only. This exporter does not produce an MTL or texture package; choose OBJ with textures for that. Animations are omitted.',
  'obj-zip': 'ZIP with the OBJ, an MTL file and the textures as PNG. Keeps color, normal and emissive textures, except one placed differently from the color texture; no rigs or animation. Unpack it before opening.',
  stl: 'Geometry only; no colors, textures or animation. STL does not record units, so print-ready output is written in millimeters at the size below. The most widely accepted format for slicers.',
  ply: 'Static geometry, normals and supported vertex colors; no image textures or animation.',
  usdz: 'Static export. Basic/Phong materials are approximated as PBR. This build rejects unsupported groups, rigs and vertex colors rather than silently dropping them.',
  '3mf-plain': 'Geometry only, in one color. Unlike STL it records millimeters, so the size below is what the slicer opens. No textures or animation.',
  '3mf': 'Painted static snapshot, up to 16 filament regions and 1,000,000 triangles. Prusa 2 / Bambu paint encoding, sized in millimeters and placed on the bed. Assign filament slots in the slicer. Not mesh repair.',
  '3mf-parts': 'One object with a separate body per color, each assigned its own filament, for slicers or workflows that do not use paint data. The first body is the whole model in the most-used color; the others are closed skins of the chosen depth that override it. Thin features can make skins overlap. Not mesh repair.',
  'stl-parts': 'ZIP with one STL per color, in millimeters and already aligned. Load them together as one multi-part object (for example Luban or Cura), keep the numbered order, and give each file its extruder. Bodies are built as in the per-color 3MF.'
};
// Displayed-geometry snapshots are plain arrays of floats; this bounds their memory.
export const GEOMETRY_LIMIT = 5000000;
// GLTFExporter writes attributes in the type they are stored in, so a quantized source
// (integer positions, normals or UVs) would be regenerated as a file that slicers and
// older importers read as empty. Swap in float copies for the export, then put the
// originals back.
function plainGeometry(root) {
  const swapped = [], made = new Map();
  const float = (attribute, unit) => {
    const size = attribute.itemSize, array = new Float32Array(attribute.count * size), get = ['getX', 'getY', 'getZ', 'getW'];
    for (let i = 0; i < attribute.count; i++) for (let c = 0; c < size; c++) array[i * size + c] = attribute[get[c]](i);
    if (unit) for (let i = 0; i < array.length; i += size) { const length = Math.hypot(array[i], array[i + 1], array[i + 2]); if (length > 0) { array[i] /= length; array[i + 1] /= length; array[i + 2] /= length; } }
    return new THREE.BufferAttribute(array, size);
  };
  const quantized = (name, attribute) => (name === 'position' || name === 'normal' || name === 'tangent' || /^uv\d*$/.test(name)) && !(attribute.array instanceof Float32Array && !attribute.isInterleavedBufferAttribute) && attribute.itemSize <= 4;
  root.traverse(node => {
    const source = node.geometry;
    if (!source?.isBufferGeometry || !Object.entries(source.attributes).some(([name, attribute]) => quantized(name, attribute))) return;
    let geometry = made.get(source);
    if (!geometry) {
      geometry = new THREE.BufferGeometry(); geometry.name = source.name; geometry.userData = source.userData; geometry.index = source.index;
      geometry.morphTargetsRelative = source.morphTargetsRelative; geometry.drawRange = { ...source.drawRange }; geometry.groups = source.groups.map(g => ({ ...g }));
      for (const [name, attribute] of Object.entries(source.attributes)) geometry.attributes[name] = quantized(name, attribute) ? float(attribute, name === 'normal' || name === 'tangent') : attribute;
      for (const [name, list] of Object.entries(source.morphAttributes)) geometry.morphAttributes[name] = list.map(attribute => quantized(name, attribute) ? float(attribute, false) : attribute);
      made.set(source, geometry);
    }
    swapped.push([node, source]); node.geometry = geometry;
  });
  return () => { for (const [node, source] of swapped) node.geometry = source; for (const geometry of made.values()) geometry.dispose(); };
}
export function download(data, name, type = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export const PAINT_ONLY = new Set(['3mf', '3mf-parts', 'stl-parts']);
// Formats sized in millimeters.
export const SIZED = new Set(['stl', '3mf-plain', ...PAINT_ONLY]);
export const fileExtension = format => ({ 'glb-small': 'glb', 'obj-zip': 'zip', '3mf-plain': '3mf', '3mf-parts': '3mf', 'stl-parts': 'zip' })[format] ?? format;
// Written the PrusaSlicer way, which without paint is standard 3MF that every slicer reads.
async function plain3mf(root, scale, bed) {
  checkScale(scale);
  const meshes = snapshot(root, { maxTriangles: GEOMETRY_LIMIT, limitMessage: `3MF export takes up to ${GEOMETRY_LIMIT.toLocaleString('en-US')} triangles` }), { ids, positions } = weldMeshes(meshes), triangles = [];
  meshes.forEach(({ indices }, mesh) => { for (let i = 0; i < indices.length; i += 3) { const [a, b, c] = [0, 1, 2].map(k => ids[mesh][indices[i + k]]); if (a !== b && b !== c && c !== a) triangles.push(a, b, c); } });
  const { write3mf } = await import('./print-3mf.js');
  return write3mf([{ name: 'Model', vertices: placed(positions, placement(bounds(positions), scale, bed)), triangles }], ['#cccccc'], 'prusa', 'Model');
}
// Size in model units of what the print formats write: visible faces only, without unused vertices.
export function printExtent(root) {
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  snapshot(root, { maxTriangles: Infinity, each: ({ positions }) => { const { min, max } = bounds(positions); for (let k = 0; k < 3; k++) { low[k] = Math.min(low[k], min[k]); high[k] = Math.max(high[k], max[k]); } } });
  return high.map((v, k) => v - low[k]);
}
// scale: millimeters per unit, or false for the model's own units and axes. Three.js's exporter
// leaves out instances and turns mirrored parts inside out.
function plainStl(root, scale, bed) {
  if (scale !== false) checkScale(scale);
  const meshes = snapshot(root, { maxTriangles: Infinity }), positions = new Float64Array(meshes.reduce((sum, mesh) => sum + mesh.positions.length, 0)), triangles = new Uint32Array(meshes.reduce((sum, mesh) => sum + mesh.indices.length, 0)); let vertex = 0, write = 0;
  for (const mesh of meshes) { positions.set(mesh.positions, vertex * 3); for (const i of mesh.indices) triangles[write++] = i + vertex; vertex += mesh.positions.length / 3; }
  return stlBytes(scale === false ? positions : placed(positions, placement(bounds(positions), scale, bed)), triangles);
}
export async function exportModel(asset, { format = 'glb', mode = 'original', painted, paintedRoot, geometryRoot, scale = 1000, slicer = 'prusa', bed, depthMm, printReady = false, name, maxTexture = 2048, packGeometry = true, onWarning, signal } = {}) {
  if (!asset?.object) throw new Error('No model loaded');
  if (mode === 'geometry') {
    if (format !== 'glb') throw new Error('Geometry snapshot exports GLB. Reopen that GLB to convert to other formats.');
    const limit = GEOMETRY_LIMIT.toLocaleString('en-US');
    return geometryGlb(snapshot(geometryRoot ?? asset.object, { maxTriangles: GEOMETRY_LIMIT, limitMessage: `The displayed geometry has more than ${limit} triangles, the snapshot limit. Export the original asset instead.` }), GEOMETRY_LIMIT);
  }
  if (mode === 'painted' && (!painted || !paintedRoot)) throw new Error('Generate a painted snapshot first');
  if (PAINT_ONLY.has(format)) {
    if (mode !== 'painted') throw new Error('This format requires the painted snapshot');
    if (format === 'stl-parts') return coloredStlZip(painted, scale, { bed, depthMm });
    return painted3mf(painted, scale, slicer, { bed, parts: format === '3mf-parts', depthMm });
  }
  const root = mode === 'painted' ? paintedRoot : asset.object;
  const clips = mode === 'painted' ? [] : asset.animations;
  root.updateWorldMatrix(true, true);
  if (format === 'glb' && mode === 'original' && asset.sourceBuffer) { parseGlb(asset.sourceBuffer); return asset.sourceBuffer; }
  if (format === 'glb-small') {
    const buffer = await exportModel(asset, { format: 'glb', mode, painted, paintedRoot }).then(glb => glb === asset.sourceBuffer ? glb.slice(0) : glb);
    return workerJob('./compact-worker.js', { buffer, maxTexture, geometry: packGeometry }, { signal, transfer: [buffer] });
  }
  if (format === 'obj-zip') return objZip(root, { name, onWarning, maxTriangles: GEOMETRY_LIMIT, limitMessage: `This export takes up to ${GEOMETRY_LIMIT.toLocaleString('en-US')} triangles` });
  if (format === '3mf-plain') return plain3mf(root, scale, bed);
  if (format === 'glb' || format === 'gltf') {
    const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
    const restore = plainGeometry(root);
    try {
      const out = await new GLTFExporter().parseAsync(root, { binary: format === 'glb', onlyVisible: false, animations: clips ?? [] });
      if (format === 'glb') { parseGlb(out); return out; }
      return JSON.stringify(out, null, 2);
    } finally { restore(); }
  }
  if (format === 'obj') { const { OBJExporter } = await import('three/addons/exporters/OBJExporter.js'); return new OBJExporter().parse(root); }
  if (format === 'stl') return plainStl(root, printReady && scale, bed);
  if (format === 'ply') { const { PLYExporter } = await import('three/addons/exporters/PLYExporter.js'); return new Promise((resolve, reject) => { try { new PLYExporter().parse(root, resolve, { binary: false }); } catch (e) { reject(e); } }); }
  if (format === 'usdz') {
    const nodes = visibleMeshes(root); if (!nodes.length) throw new Error('No visible mesh for USDZ');
    for (const { node } of nodes) {
      if (Array.isArray(node.material) || node.isSkinnedMesh || node.isInstancedMesh || node.geometry.morphAttributes?.position?.length || node.material?.vertexColors) throw new Error('This USDZ path cannot faithfully export multi-material, rigged, instanced or vertex-colored meshes. Use GLB instead.');
      if (!node.material?.color || node.material.isShaderMaterial) throw new Error('Unsupported material for USDZ; use GLB');
    }
    const copied = clone(root), owned = [];
    copied.traverse(o => {
      if (!o.isMesh) return;
      const source = o.material;
      const material = source.isMeshStandardMaterial ? source.clone() : new THREE.MeshStandardMaterial({
        color: source.color, map: source.map, normalMap: source.normalMap,
        alphaMap: source.alphaMap, transparent: source.transparent, opacity: source.opacity,
        alphaTest: source.alphaTest, side: source.side, roughness: 0.8, metalness: 0
      });
      material.wireframe = false; o.material = material; owned.push(material);
    });
    try { const { USDZExporter } = await import('three/addons/exporters/USDZExporter.js'); return await new USDZExporter().parseAsync(copied, { maxTextureSize: 4096 }); }
    finally { owned.forEach(m => m.dispose()); }
  }
  throw new Error('Unsupported export format');
}
