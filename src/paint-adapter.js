import * as THREE from 'three';
import { snapshot, attribute } from './snapshot.js';
import { srgbToLinear, PAINT_LIMITS } from './paint-core.js';
import { weld, bounds, placement, placed, splitByColor, stlBytes, zip } from './print.js';

export function makePaintInput(root) {
  const limit = PAINT_LIMITS.input.toLocaleString('en-US');
  const meshes = snapshot(root, { withAttributes: true, maxTriangles: PAINT_LIMITS.input, limitMessage: `This model has more than ${limit} visible triangles, the paint limit. Other exports are not limited this way. To paint it, reduce its triangles first under Check and fix, which takes up to 5,000,000, or in a program such as Blender.` }), materials = [], materialMap = new Map();
  let pixels = 0;
  const mapMaterial = material => {
    if (materialMap.has(material)) return materialMap.get(material);
    if (!material || !material.color || material.isShaderMaterial) throw new Error('Painting requires authored standard/basic material colors');
    if (material.opacity < 1 || material.alphaMap) throw new Error('Transparent materials require a dedicated decal/opacity workflow');
    const item = { linear: material.color.toArray() };
    if (material.map) {
      const tex = material.map, image = tex.image;
      if (!image?.width || !image?.height || tex.isCompressedTexture) throw new Error('This texture cannot be read for paint processing');
      const width = Math.min(1024, image.width), height = Math.max(1, Math.round(image.height * width / image.width));
      if ((pixels += width * height) > 4 * 1024 * 1024) throw new Error('Paint texture budget exceeded (4 megapixels total)');
      const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height; const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (image.data) {
        if (!(image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray) || image.data.length !== image.width * image.height * 4) throw new Error('Only RGBA8 data textures are supported for painting');
        const source = document.createElement('canvas'); source.width = image.width; source.height = image.height;
        source.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height), 0, 0); ctx.drawImage(source, 0, 0, width, height);
      } else { try { ctx.drawImage(image, 0, 0, width, height); } catch { throw new Error('Texture pixels are unavailable'); } }
      let data; try { data = ctx.getImageData(0, 0, width, height).data; } catch { throw new Error('Texture host prevents pixel access. Import a local texture instead.'); }
      if (tex.matrixAutoUpdate) tex.updateMatrix();
      item.texture = { width, height, data, matrix: Array.from(tex.matrix.elements), wrapS: tex.wrapS, wrapT: tex.wrapT, flipY: tex.flipY, srgb: tex.colorSpace === THREE.SRGBColorSpace, nearest: tex.magFilter === THREE.NearestFilter };
    }
    const id = materials.length; materials.push(item); materialMap.set(material, id); return id;
  };
  const positions = [], uvs = [], linears = [], indices = [], faceGroups = [], faceMaterials = [];
  meshes.forEach((mesh, group) => {
    const attributes = mesh.geometry.attributes, vertexCount = mesh.positions.length / 3, variants = new Map();
    const instanceLinear = mesh.instanceColor ? attribute(mesh.instanceColor, mesh.instance, 3) : [1, 1, 1];
    // A source vertex is emitted once per material that uses it: UV channel and color factor are material-dependent.
    const variant = materialIndex => {
      let entry = variants.get(materialIndex); if (entry) return entry;
      const mat = mesh.materials[materialIndex], id = mapMaterial(mat); let uv = attributes.uv;
      if (mat.map) { const name = mat.map.channel ? `uv${mat.map.channel}` : 'uv'; uv = attributes[name]; if (!uv) throw new Error(`Textured mesh is missing ${name}`); }
      entry = { id, uv, colors: mat.vertexColors, slots: new Int32Array(vertexCount).fill(-1) }; variants.set(materialIndex, entry); return entry;
    };
    for (let face = 0; face < mesh.materialIds.length; face++) {
      const entry = variant(mesh.materialIds[face]);
      for (let corner = 0; corner < 3; corner++) {
        const local = mesh.indices[face * 3 + corner]; let slot = entry.slots[local];
        if (slot < 0) {
          const source = mesh.sourceIndex[local]; slot = entry.slots[local] = positions.length / 3;
          positions.push(mesh.positions[local * 3], mesh.positions[local * 3 + 1], mesh.positions[local * 3 + 2]);
          if (entry.uv) { const [u, v] = attribute(entry.uv, source, 2); uvs.push(u, v); } else uvs.push(0, 0);
          if (entry.colors && attributes.color) { const c = attribute(attributes.color, source, 3); linears.push(c[0] * instanceLinear[0], c[1] * instanceLinear[1], c[2] * instanceLinear[2]); }
          else linears.push(instanceLinear[0], instanceLinear[1], instanceLinear[2]);
        }
        indices.push(slot);
      }
      faceGroups.push(group); faceMaterials.push(entry.id);
    }
  });
  return { positions: new Float64Array(positions), uvs: new Float64Array(uvs), linears: new Float64Array(linears), indices: new Uint32Array(indices), faceGroups: new Uint32Array(faceGroups), faceMaterials: new Uint16Array(faceMaterials), groupNames: meshes.map(mesh => mesh.id), materials };
}
// Buffers the worker may take ownership of; the page keeps nothing it needs.
export function paintTransfer(input) {
  return [input.positions, input.uvs, input.linears, input.indices, input.faceGroups, input.faceMaterials, ...input.materials.map(m => m.texture?.data).filter(Boolean)].map(array => array.buffer);
}
export function paintedScene(result) {
  const group = new THREE.Group(); group.name = 'Painted static snapshot';
  const positions = new Float32Array(result.positions), colors = new Float32Array(positions.length), palette = result.palette.map(color => color.map(srgbToLinear));
  for (let i = 0; i < result.labels.length; i++) { const color = palette[result.labels[i]]; for (let j = 0; j < 3; j++) colors.set(color, i * 9 + j * 3); }
  const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(positions, 3)); geo.setAttribute('color', new THREE.BufferAttribute(colors, 3)); geo.computeVertexNormals();
  group.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 1, metalness: 0, side: THREE.DoubleSide }))); return group;
}
const hex = color => '#' + color.map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
function checkScale(unitsPerModelUnit) {
  if (!Number.isFinite(unitsPerModelUnit) || unitsPerModelUnit <= 0 || unitsPerModelUnit > 1e6) throw new Error('Choose a valid millimeters-per-model-unit scale');
}
// Bodies in millimetres, one per colour, placed on the bed. depthMm is the skin thickness.
export function colorBodies(result, unitsPerModelUnit = 1000, { bed, depthMm = 1.2 } = {}) {
  checkScale(unitsPerModelUnit);
  if (!Number.isFinite(depthMm) || depthMm <= 0 || depthMm > 1000) throw new Error('Choose a color depth between 0 and 1000 mm');
  const welded = weld(result), place = placement(bounds(welded.positions), unitsPerModelUnit, bed);
  return splitByColor(result, depthMm / unitsPerModelUnit, welded).map((body, i) => ({ ...body, color: hex(result.palette[body.label]), name: `${String(i + 1).padStart(2, '0')}-${body.base ? 'base' : 'color'}-${hex(result.palette[body.label]).slice(1)}`, vertices: placed(body.vertices, place) }));
}
export function coloredStlZip(result, unitsPerModelUnit, options) {
  return zip(colorBodies(result, unitsPerModelUnit, options).map(body => ({ name: body.name + '.stl', bytes: stlBytes(body.vertices, body.triangles) })));
}
export async function painted3mf(result, unitsPerModelUnit = 1000, slicer = 'prusa', { bed, parts = false, depthMm } = {}) {
  checkScale(unitsPerModelUnit);
  if (!['prusa','bambu','orca'].includes(slicer)) throw new Error('Unsupported slicer target');
  const { write3mf } = await import('./print-3mf.js'), palette = result.palette.map(hex);
  if (parts) return write3mf(colorBodies(result, unitsPerModelUnit, { bed, depthMm }).map(body => ({ name: body.name, vertices: body.vertices, triangles: body.triangles, defaultRegion: body.label + 1 })), palette, slicer);
  const { ids, positions } = weld(result), regions = new Uint8Array(result.labels.length);
  for (let i = 0; i < regions.length; i++) {
    if (ids[i * 3] === ids[i * 3 + 1] || ids[i * 3 + 1] === ids[i * 3 + 2] || ids[i * 3] === ids[i * 3 + 2]) throw new Error('Degenerate paint triangle cannot be exported');
    regions[i] = result.labels[i] + 1;
  }
  return write3mf([{ name: 'Painted surface', vertices: placed(positions, placement(bounds(positions), unitsPerModelUnit, bed)), triangles: ids, regions }], palette, slicer);
}
