import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { MeshoptEncoder } from '../../src/vendor/meshoptimizer/meshopt_encoder.js';
import { MeshoptDecoder } from '../meshopt_decoder.module.js';
import { compactGlb } from '../../src/compact.js';
import { decompressGlb } from '../../src/decompress.js';
import { checkMesh } from '../../src/mesh-check.js';
import { snapshot } from '../../src/snapshot.js';
import { objZip } from '../../src/obj-zip.js';
import { unzipSync } from '../../src/vendor/three-mf/chunk-5WIV2BUJ.js';
import { exportModel, printExtent } from '../../src/export.js';
import { bounds } from '../../src/print.js';
import { geometryGlb, parseGlb, writeGlb } from '../../src/glb.js';

const near = (a, b, tolerance) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not ${b}`), encoder = MeshoptEncoder;
const values = (glb, index) => { const { json, bin } = parseGlb(glb), a = json.accessors[index], v = json.bufferViews[a.bufferView], width = { SCALAR: 1, VEC3: 3, VEC4: 4 }[a.type], Type = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[a.componentType]; const start = (v.byteOffset ?? 0) + (a.byteOffset ?? 0); return new Type(bin.slice(start, start + a.count * width * Type.BYTES_PER_ELEMENT).buffer); };
const ball = () => { const { attributes, index } = new THREE.SphereGeometry(3, 80, 60); return { positions: attributes.position.array, indices: index.array }; };

test('a smaller GLB is a fraction of the size, stays closed and keeps every triangle in place', async () => {
  const plain = geometryGlb([ball()]), packed = await compactGlb(plain, { encoder }), { json } = parseGlb(packed);
  assert.ok(packed.byteLength < plain.byteLength / 4, `${plain.byteLength} → ${packed.byteLength}`); assert.deepEqual(json.extensionsRequired, ['EXT_meshopt_compression']);
  const back = await decompressGlb(packed, MeshoptDecoder), { POSITION } = json.meshes[0].primitives[0].attributes, positions = values(back, POSITION), indices = values(back, json.meshes[0].primitives[0].indices);
  const before = checkMesh([ball()]), after = checkMesh([{ positions, indices }]); assert.equal(after.closed, true); near(after.volume, before.volume, before.volume * 1e-3);
  for (let i = 0; i < positions.length; i += 3) near(Math.hypot(positions[i], positions[i + 1], positions[i + 2]), 3, 3e-4);
  const { min, max } = json.accessors[POSITION]; for (let c = 0; c < 3; c++) { const column = positions.filter((_, i) => i % 3 === c); assert.equal(min[c], Math.min(...column)); assert.equal(max[c], Math.max(...column)); }
});

test('packing leaves clips, shared vertices, bone data and unknown fields as they are', async () => {
  // Two primitives read the same vertices; a clip reads an accessor of its own.
  const { json, bin } = parseGlb(geometryGlb([ball()])), extra = new Uint8Array(new Float32Array([0, 1, 0, 0, 0, 5, 0, 0]).buffer), count = json.accessors[0].count, joints = new Uint8Array(count * 4).map((_, i) => i % 4), half = json.accessors[1].count / 2 - json.accessors[1].count / 2 % 3;
  const binary = new Uint8Array(bin.length + extra.length + joints.length); binary.set(bin); binary.set(extra, bin.length); binary.set(joints, bin.length + extra.length);
  json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: 8 }, { buffer: 0, byteOffset: bin.length + 8, byteLength: 24 }, { buffer: 0, byteOffset: bin.length + 32, byteLength: joints.length });
  json.accessors.push({ bufferView: 2, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] }, { bufferView: 3, componentType: 5126, count: 2, type: 'VEC3' }, { bufferView: 4, componentType: 5121, count, type: 'VEC4' });
  json.accessors.push({ ...json.accessors[1], byteOffset: half * 4, count: json.accessors[1].count - half }); json.accessors[1].count = half;
  const [primitive] = json.meshes[0].primitives; primitive.attributes.JOINTS_0 = 4; json.meshes[0].primitives.push({ ...primitive, indices: 5 }); json.animations = [{ samplers: [{ input: 2, output: 3 }], channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }] }]; json.buffers[0].byteLength = binary.length; json.extras = { kept: true };
  const plain = writeGlb(json, binary), back = await decompressGlb(await compactGlb(plain, { encoder }), MeshoptDecoder), result = parseGlb(back).json;
  assert.deepEqual([...values(back, 2)], [0, 1]); assert.deepEqual([...values(back, 3)], [0, 0, 0, 5, 0, 0]); assert.deepEqual(values(back, 4), joints); assert.deepEqual(result.extras, { kept: true });
  const both = [1, 5].flatMap(index => [...values(back, index)]);
  assert.equal(checkMesh([{ positions: values(back, 0), indices: both }]).closed, true);
});

test('images are replaced once each, and geometry can be left unpacked', async () => {
  const { json, bin } = parseGlb(geometryGlb([ball()])), binary = new Uint8Array(bin.length + 100); binary.set(bin); json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: 100 }); json.buffers[0].byteLength = binary.length;
  json.images = [{ bufferView: 2, mimeType: 'image/png' }, { bufferView: 2, mimeType: 'image/png' }]; let calls = 0;
  const { json: result, bin: out } = parseGlb(await compactGlb(writeGlb(json, binary), { encoder, geometry: false, shrinkImage: async bytes => { calls++; assert.equal(bytes.length, 100); return { bytes: new Uint8Array([7, 8, 9]), mimeType: 'image/jpeg' }; } }));
  assert.equal(calls, 1); assert.equal(result.extensionsUsed, undefined); assert.equal(result.buffers.length, 1);
  for (const { bufferView, mimeType } of result.images) { const { byteOffset, byteLength } = result.bufferViews[bufferView]; assert.equal(mimeType, 'image/jpeg'); assert.deepEqual([...out.subarray(byteOffset, byteOffset + byteLength)], [7, 8, 9]); }
});

test('OBJ with textures names its files consistently and turns glTF texture coordinates upright', async () => {
  const material = (name, texture) => new THREE.MeshStandardMaterial({ name, map: texture, color: new THREE.Color().setRGB(0.5, 0.5, 0.5, THREE.SRGBColorSpace) }), gltf = new THREE.Texture(), other = new THREE.Texture(); gltf.flipY = false; gltf.name = other.name = 'my skin'; other.repeat.set(2, 2);
  const root = new THREE.Group(); root.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material('Same', gltf)), new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material('Same', other))); root.children[1].position.x = 5; root.children[1].scale.x = -1;
  const files = unzipSync(await objZip(root, { name: 'two parts', readTexture: async () => new Uint8Array([1]) })), text = name => new TextDecoder().decode(files[name]);
  assert.deepEqual(Object.keys(files).sort(), ['my_skin.png', 'my_skin_2.png', 'two_parts.mtl', 'two_parts.obj']);
  const obj = text('two_parts.obj'), mtl = text('two_parts.mtl'); assert.match(obj, /^mtllib two_parts\.mtl$/m); assert.deepEqual(obj.match(/^usemtl .*/gm), ['usemtl Same', 'usemtl Same_2']); assert.match(mtl, /newmtl Same_2\n[^]*Kd 0\.5\d* 0\.5\d* 0\.5\d*\n[^]*map_Kd my_skin_2\.png/);
  const uvs = obj.match(/^vt .*/gm); assert.deepEqual(uvs.slice(0, 4), ['vt 0 0', 'vt 0 1', 'vt 1 0', 'vt 1 1']); assert.deepEqual(uvs.slice(4), ['vt 0 2', 'vt 0 0', 'vt 2 2', 'vt 2 0']);
  // Faces of the mirrored part are turned back, so both face +Z, and point at their own vertices.
  const vertices = obj.match(/^v .*/gm).map(line => line.split(' ').slice(1).map(Number)), faces = obj.match(/^f .*/gm).map(line => line.split(' ').slice(1).map(corner => vertices[corner.split('/')[0] - 1])); assert.equal(faces.length, 4);
  for (const [a, b, c] of faces) assert.ok((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 0); assert.ok(faces.slice(2).flat().every(([x]) => x > 4));
});

test('a color in three bytes stays with its vertex', async () => {
  const { json, bin } = parseGlb(geometryGlb([ball()])), { count } = json.accessors[0], colors = new Uint8Array(count * 4), p = values(geometryGlb([ball()]), 0), shade = (x, y, z) => [x, y, z].map(v => Math.round((v + 3) * 40));
  for (let v = 0; v < count; v++) colors.set(shade(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]), v * 4);
  const binary = new Uint8Array(bin.length + colors.length); binary.set(bin); binary.set(colors, bin.length); json.buffers[0].byteLength = binary.length;
  json.bufferViews.push({ buffer: 0, byteOffset: bin.length, byteLength: colors.length, byteStride: 4 }); json.meshes[0].primitives[0].attributes.COLOR_0 = json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: 5121, normalized: true, count, type: 'VEC3' }) - 1;
  const back = await decompressGlb(await compactGlb(writeGlb(json, binary), { encoder }), MeshoptDecoder), out = parseGlb(back), { POSITION, COLOR_0 } = out.json.meshes[0].primitives[0].attributes, moved = values(back, POSITION), view = out.json.bufferViews[out.json.accessors[COLOR_0].bufferView];
  assert.equal(out.json.accessors[COLOR_0].count, out.json.accessors[POSITION].count);
  for (let v = 0; v < count; v++) shade(moved[v * 3], moved[v * 3 + 1], moved[v * 3 + 2]).forEach((value, c) => near(out.bin[view.byteOffset + v * 4 + c], value, 1));
});

test('a smaller GLB keeps its precision far from the origin and its borders between materials closed', async () => {
  const { positions, indices } = ball(), far = positions.map((v, i) => i % 3 ? v : v + 1000), packed = await compactGlb(geometryGlb([{ positions: far, indices }]), { encoder }), back = values(await decompressGlb(packed, MeshoptDecoder), parseGlb(packed).json.meshes[0].primitives[0].attributes.POSITION);
  for (let i = 0; i < back.length; i += 3) near(Math.hypot(back[i] - 1000, back[i + 1], back[i + 2]), 3, 5e-4);
  // The cap and the rest of the ball are meshes of their own, of different size.
  const cut = 80 * 6 * 5, own = list => { const ids = [...new Set(list)], at = new Map(ids.map((id, i) => [id, i])); return { positions: ids.flatMap(id => [...positions.subarray(id * 3, id * 3 + 3)]), indices: [...list].map(id => at.get(id)) }; };
  const split = await compactGlb(geometryGlb([own(indices.slice(0, cut)), own(indices.slice(cut))]), { encoder }), opened = await decompressGlb(split, MeshoptDecoder), { meshes } = parseGlb(opened).json;
  assert.equal(checkMesh(meshes.flatMap(mesh => mesh.primitives).map(primitive => ({ positions: values(opened, primitive.attributes.POSITION), indices: values(opened, primitive.indices) }))).closed, true);
});

test('OBJ places the texture of each material by itself and leaves out factors of textures it cannot hold', async () => {
  const tiled = new THREE.Texture(); tiled.repeat.set(3, 3); const box = new THREE.BoxGeometry(1, 1, 1), plain = new THREE.MeshStandardMaterial({ name: 'plain', map: new THREE.Texture(), metalnessMap: new THREE.Texture(), metalness: 1 }), other = new THREE.MeshStandardMaterial({ name: 'tiled', map: tiled, metalness: 0.25 });
  const files = unzipSync(await objZip(new THREE.Mesh(box, [plain, other, other, other, other, other]), { readTexture: async () => new Uint8Array([1]) })), [obj, mtl] = ['model.obj', 'model.mtl'].map(name => new TextDecoder().decode(files[name]));
  const uvs = obj.match(/^vt .*/gm).map(line => line.split(' ').slice(1).map(Number)), reach = name => Math.max(...obj.split(`usemtl ${name}\n`)[1].split(/usemtl|^o /m)[0].match(/^f .*/gm).flatMap(line => line.split(' ').slice(1).map(corner => uvs[corner.split('/')[1] - 1][0])));
  assert.equal(reach('plain'), 1); assert.equal(reach('tiled'), 3); assert.deepEqual(mtl.match(/^Pm .*/gm), ['Pm 0.25']);
});

test('STL is in millimeters, Z up and on the bed, with instances written and mirrored parts facing out', async () => {
  const root = new THREE.Group(), many = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial(), 2), mirrored = new THREE.Mesh(new THREE.BoxGeometry(1, 4, 1), new THREE.MeshBasicMaterial());
  many.setMatrixAt(0, new THREE.Matrix4().makeTranslation(3, 0, 0)); many.setMatrixAt(1, new THREE.Matrix4().makeTranslation(6, 0, 0)); mirrored.scale.x = -1; root.add(many, mirrored);
  const corners = async options => { const bytes = await exportModel({ object: root }, { format: 'stl', ...options }), view = new DataView(bytes.buffer), count = view.getUint32(80, true); return Float64Array.from({ length: count * 9 }, (_, i) => view.getFloat32(84 + Math.floor(i / 9) * 50 + 12 + i % 9 * 4, true)); };
  const print = await corners({ printReady: true, scale: 10, bed: [100, 100, 100] }); assert.equal(print.length / 9, 36); const { min, max } = bounds(print); assert.deepEqual([min, max], [[15, 45, 0], [85, 55, 40]]);
  const { closed, volume } = checkMesh([{ positions: print, indices: Uint32Array.from({ length: print.length / 3 }, (_, i) => i) }]); assert.equal(closed, true); near(volume, 6000, 1e-6);
  assert.deepEqual(bounds(await corners({})).max, [6.5, 2, 0.5]); await assert.rejects(exportModel({ object: root }, { format: 'stl', printReady: true, scale: 0 }), /millimeters-per-model-unit/);
});

test('OBJ turns the coordinates of a glow texture upright when it is the only texture', async () => {
  const glow = new THREE.Texture(); glow.flipY = false; const material = new THREE.MeshStandardMaterial({ emissive: 0xffffff, emissiveMap: glow });
  const files = unzipSync(await objZip(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material), { readTexture: async () => new Uint8Array([1]) })), [obj, mtl] = ['model.obj', 'model.mtl'].map(name => new TextDecoder().decode(files[name]));
  assert.match(mtl, /^map_Ke texture\.png$/m); assert.deepEqual(obj.match(/^vt .*/gm), ['vt 0 0', 'vt 0 1', 'vt 1 0', 'vt 1 1']);
});

test('OBJ leaves out a texture placed differently from the color texture, with its factor', async () => {
  const at = channel => { const texture = new THREE.Texture(); texture.channel = channel; return texture; }, material = new THREE.MeshStandardMaterial({ map: at(0), normalMap: at(1), emissive: 0xffffff, emissiveMap: at(1), name: 'Skin' }), warnings = [];
  const files = unzipSync(await objZip(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material), { onWarning: text => warnings.push(text), readTexture: async () => new Uint8Array([1]) })), mtl = new TextDecoder().decode(files['model.mtl']);
  assert.match(mtl, /^map_Kd/m); assert.doesNotMatch(mtl, /^(norm|Ke|map_Ke) /m); assert.equal(Object.keys(files).length, 3); assert.deepEqual(warnings, ['left out the normal and emissive texture of Skin, which is placed differently from its main texture']);
});

test('neighbors in a smaller GLB share one step even where only one of them reaches the next power of two', async () => {
  const x = Math.fround(1023.9998168945312), part = xs => ({ positions: xs.flatMap(v => [v, 0, 0, v, 1, 0]), indices: [0, 1, 2, 1, 3, 2] });
  const packed = await compactGlb(geometryGlb([part([1023.5, x]), part([x, 1024.5])]), { encoder }), back = await decompressGlb(packed, MeshoptDecoder), [left, right] = parseGlb(back).json.meshes.flatMap(mesh => mesh.primitives).map(({ attributes }) => values(back, attributes.POSITION).filter((_, i) => i % 3 === 0));
  assert.equal(Math.max(...left), Math.min(...right));
});

test('the print size counts only what is printed', () => {
  const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 100, 0]), 3)).setIndex([0, 1, 2]), hidden = new THREE.Mesh(new THREE.BoxGeometry(50, 50, 50)); hidden.visible = false;
  assert.deepEqual(printExtent(new THREE.Group().add(new THREE.Mesh(geometry), hidden)), [1, 1, 0]);
});

test('the print size of a part repeated many times is taken copy by copy', () => {
  const many = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial(), 3); [0, 4, 9].forEach((x, i) => many.setMatrixAt(i, new THREE.Matrix4().makeTranslation(x, i, 0)));
  assert.deepEqual(printExtent(many), [10, 3, 1]); let parts = 0; assert.deepEqual(snapshot(many, { each: () => parts++ }), []); assert.equal(parts, 3); assert.throws(() => printExtent(new THREE.Group()), /No selected visible geometry/);
});
