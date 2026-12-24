// OBJ with its materials and textures: a ZIP of one .obj, one .mtl and the images as PNG.
import { snapshot } from './snapshot.js';
import { zip } from './print.js';
import { linearToSrgb } from './paint-core.js';

const encoder = new TextEncoder(), exact = value => String(Number(value.toPrecision(9))), short = value => String(Math.round(value * 1e6) / 1e6 + 0);
async function texturePng(texture) {
  const { image } = texture; if (!image?.width || !image?.height || texture.isCompressedTexture) throw new Error('A texture of this model cannot be read');
  const canvas = document.createElement('canvas'), context = canvas.getContext('2d'); canvas.width = image.width; canvas.height = image.height;
  if (image.data) context.putImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height), 0, 0); else context.drawImage(image, 0, 0);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png')); if (!blob) throw new Error('A texture of this model cannot be written');
  return new Uint8Array(await blob.arrayBuffer());
}
// texturePng is passed in so that tests can run without a canvas.
export async function objZip(root, { name = 'model', maxTriangles, limitMessage, onWarning, readTexture = texturePng } = {}) {
  name = name.replace(/\s+/g, '_'); // some readers stop at a space in mtllib
  const meshes = snapshot(root, { withAttributes: true, maxTriangles, limitMessage }), files = [], images = new Map(), materials = new Map(), taken = new Set();
  const unique = (text, fallback) => { const base = text?.replace(/[^\w.-]+/g, '_') || fallback; let next = base; for (let i = 2; taken.has(next.toLowerCase()); i++) next = `${base}_${i}`; taken.add(next.toLowerCase()); return next; };
  const image = async texture => {
    const key = texture.source ?? texture;
    if (!images.has(key)) { const file = `${unique(texture.name, 'texture')}.png`; images.set(key, file); files.push({ name: file, bytes: await readTexture(texture) }); }
    return images.get(key);
  };
  // How a texture is placed on the surface. OBJ has one set of coordinates, so the first texture of a
  // material decides, and one placed differently is left out.
  const placement = map => { if (map?.matrixAutoUpdate) map.updateMatrix(); const m = map?.matrix.elements ?? [1, 0, 0, 0, 1, 0, 0, 0, 1], down = map ? !map.flipY : false, channel = map?.channel ?? 0; return { m, down, channel, key: `${m}|${down}|${channel}` }; };
  const mainPlacement = material => placement(material?.map ?? material?.normalMap ?? material?.emissiveMap);
  const srgb = color => color.clone().convertLinearToSRGB().toArray().map(short).join(' '), mtl = [];
  const materialName = async material => {
    if (materials.has(material)) return materials.get(material);
    const id = unique(material?.name, 'material'), fits = map => !map || placement(map).key === mainPlacement(material).key, leftOut = [['normal', material?.normalMap], ['emissive', material?.emissiveMap]].filter(([, map]) => !fits(map)).map(([kind]) => kind), lines = [`newmtl ${id}`, 'illum 2']; materials.set(material, id);
    if (material?.color) lines.push(`Kd ${srgb(material.color)}`);
    if (material?.opacity < 1) lines.push(`d ${short(material.opacity)}`);
    // With a texture the number is only a factor, and alone it would say solid metal.
    for (const [key, value, texture] of [['Pr', material?.roughness, material?.roughnessMap], ['Pm', material?.metalness, material?.metalnessMap]]) if (value !== undefined && !texture) lines.push(`${key} ${short(value)}`);
    if (material?.map) lines.push(`map_Kd ${await image(material.map)}`);
    if (material?.normalMap && fits(material.normalMap)) lines.push(`norm ${await image(material.normalMap)}`);
    if (material?.emissive && material.emissive.getHex() && fits(material.emissiveMap)) lines.push(`Ke ${srgb(material.emissive)}`, ...(material.emissiveMap ? [`map_Ke ${await image(material.emissiveMap)}`] : []));
    if (leftOut.length) onWarning?.(`left out the ${leftOut.join(' and ')} texture of ${id}, which is placed differently from its main texture`);
    mtl.push(lines.join('\n')); return id;
  };
  const chunks = [`mtllib ${name}.mtl\n`]; let vertices = 0, coordinates = 0, normals = 0;
  // In batches, so that no single string grows past what the browser allows.
  const lines = (count, line) => { for (let start = 0; start < count; start += 8192) { let text = ''; for (let i = start; i < Math.min(count, start + 8192); i++) text += line(i); chunks.push(encoder.encode(text)); } };
  for (const { name: label, positions: p, indices, materialIds, sourceIndex, geometry, node, materials: own } of meshes) {
    const count = p.length / 3, { uv, normal, color } = geometry.attributes, tinted = color && own.some(material => material?.vertexColors);
    chunks.push(`o ${label.replace(/\s+/g, '_')}\n`);
    lines(count, i => { const v = sourceIndex[i]; return `v ${exact(p[i * 3])} ${exact(p[i * 3 + 1])} ${exact(p[i * 3 + 2])}${tinted ? ` ${[color.getX(v), color.getY(v), color.getZ(v)].map(value => short(linearToSrgb(value))).join(' ')}` : ''}\n`; });
    // Coordinates as a material's texture places them, written once for all that place it alike. OBJ counts V from the bottom.
    const placed = new Map(), coordinatesFor = material => {
      const { m, down, channel, key } = mainPlacement(material), set = channel ? geometry.attributes[`uv${channel}`] : uv; if (!set) return null;
      if (!placed.has(key)) { placed.set(key, coordinates); coordinates += count; lines(count, i => { const u = set.getX(sourceIndex[i]), v = set.getY(sourceIndex[i]), y = m[1] * u + m[4] * v + m[7]; return `vt ${short(m[0] * u + m[3] * v + m[6])} ${short(down ? 1 - y : y)}\n`; }); }
      return placed.get(key);
    };
    // Baking a rig or a morph moves the surface; its stored normals would no longer fit.
    const shaded = normal && !node.isSkinnedMesh && !geometry.morphAttributes.position?.length && !node.isInstancedMesh;
    if (shaded) { const vector = node.position.clone(), matrix = node.normalMatrix.clone().getNormalMatrix(node.matrixWorld); lines(count, i => { vector.fromBufferAttribute(normal, sourceIndex[i]).applyMatrix3(matrix).normalize(); return `vn ${short(vector.x)} ${short(vector.y)} ${short(vector.z)}\n`; }); }
    const corner = (i, uvs) => `${i + vertices + 1}${uvs !== null || shaded ? '/' : ''}${uvs !== null ? i + uvs + 1 : ''}${shaded ? `/${i + normals + 1}` : ''}`, faces = new Map();
    materialIds.forEach((id, t) => { if (!faces.has(id)) faces.set(id, []); faces.get(id).push(t); });
    for (const [id, list] of faces) { const uvs = coordinatesFor(own[id]); chunks.push(`usemtl ${await materialName(own[id])}\n`); lines(list.length, i => `f ${[0, 1, 2].map(k => corner(indices[list[i] * 3 + k], uvs)).join(' ')}\n`); }
    vertices += count; if (shaded) normals += count;
  }
  const parts = chunks.map(chunk => typeof chunk === 'string' ? encoder.encode(chunk) : chunk), obj = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { obj.set(part, at); at += part.length; }
  return zip([{ name: `${name}.obj`, bytes: obj }, { name: `${name}.mtl`, bytes: encoder.encode(mtl.join('\n\n') + '\n') }, ...files]);
}
