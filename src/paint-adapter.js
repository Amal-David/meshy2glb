import * as THREE from 'three';
import { snapshot, attribute } from './snapshot.js';
import { srgbToLinear, PAINT_LIMITS } from './paint-core.js';
import { VertexIndex } from './vertex-index.js';

export function makePaintInput(root) {
  const limit = PAINT_LIMITS.input.toLocaleString('en-US');
  const meshes = snapshot(root, { withAttributes: true, maxTriangles: PAINT_LIMITS.input, limitMessage: `This model has more than ${limit} visible triangles, the paint limit. Other exports are not limited this way. To paint it, reduce the mesh first (for example Meshy remesh or Blender Decimate) and reopen it.` }), materials = [], materialMap = new Map();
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
export async function painted3mf(result, unitsPerModelUnit = 1000, slicer = 'prusa') {
  if (!Number.isFinite(unitsPerModelUnit) || unitsPerModelUnit <= 0 || unitsPerModelUnit > 1e6) throw new Error('Choose a valid millimeters-per-model-unit scale');
  const { createDocument, writeDocument, identity, getTarget } = await import('./vendor/three-mf/index.js');
  const weld = new VertexIndex(result.labels.length), vertices = [], indices = [], paint = [], p = result.positions;
  for (let i = 0; i < result.labels.length; i++) {
    const ids = [0, 0, 0];
    for (let j = 0; j < 3; j++) {
      // Never weld across separate source objects/instances.
      const at = i * 9 + j * 3, known = weld.count, id = weld.id(result.faceGroups[i], p[at], p[at + 1], p[at + 2]);
      if (id === known) vertices.push(p[at] * unitsPerModelUnit, -p[at + 2] * unitsPerModelUnit, p[at + 1] * unitsPerModelUnit);
      ids[j] = id;
    }
    if (ids[0] === ids[1] || ids[1] === ids[2] || ids[0] === ids[2]) throw new Error('Degenerate paint triangle cannot be exported');
    indices.push(ids[0], ids[1], ids[2]); paint.push({ region: result.labels[i] + 1 });
  }
  const palette = result.palette.map(c => '#' + c.map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join(''));
  const document = createDocument([{ id: 'model', name: 'Painted model', printable: true, transform: identity(), overrides: {}, parts: [{ id: 'model/paint', name: 'Painted surface', kind: 'ModelPart', mesh: { vertices, triangles: indices }, paint, transform: identity(), overrides: {} }] }], palette);
  if (!['prusa','bambu','orca'].includes(slicer)) throw new Error('Unsupported slicer target');
  const target = getTarget(slicer);
  return writeDocument(document, { mode: 'create', target: target.id }).bytes;
}
