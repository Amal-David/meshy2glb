// Applies new triangles from the mesh worker to a copy of a Three.js model. Faces only
// ever point at vertices the model already had, so every attribute carries over.
import * as THREE from 'three';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { snapshot, visibleMeshes } from './snapshot.js';
import { GEOMETRY_LIMIT } from './export.js';

const limitMessage = `This model has more than ${GEOMETRY_LIMIT.toLocaleString('en-US')} triangles`;
// World-space { positions, indices } for the checks, which change nothing.
export const meshParts = root => snapshot(root, { maxTriangles: GEOMETRY_LIMIT, limitMessage }).map(({ positions, indices }) => ({ positions: new Float64Array(positions), indices: new Uint32Array(indices) }));

const allAttributes = geometry => [...Object.entries(geometry.attributes), ...Object.values(geometry.morphAttributes).flat().map(attribute => ['morph', attribute])];
// How far a change in an attribute counts against a change in shape.
const WEIGHTS = [[/^normal$/, 0.5], [/^(uv\d*|color)$/, 1], [/./, 0]];
// Faces with one normal for all corners, as an STL has. Those normals would make every edge
// a seam, so they are left out here and computed again afterwards.
function isFaceted({ index, attributes: { normal } }) {
  if (index || !normal) return false;
  for (let i = 0; i < normal.count; i++) for (let c = 0; c < 3; c++) if (normal.getComponent(i, c) !== normal.getComponent(i - i % 3, c)) return false;
  return true;
}

function withAttributes({ positions, indices, materialIds, sourceIndex, geometry }) {
  const faceted = isFaceted(geometry);
  const used = allAttributes(geometry).filter(([name]) => name !== 'position' && !(name === 'normal' && faceted));
  const weights = used.flatMap(([name, attribute]) => new Array(attribute.itemSize).fill(WEIGHTS.find(([pattern]) => pattern.test(name))[1])), stride = weights.length, attributes = new Float32Array(sourceIndex.length * stride);
  let offset = 0; for (const [, attribute] of used) { for (let c = 0; c < attribute.itemSize; c++) for (let v = 0; v < sourceIndex.length; v++) attributes[v * stride + offset + c] = attribute.getComponent(sourceIndex[v], c); offset += attribute.itemSize; }
  return { positions: new Float64Array(positions), indices: new Uint32Array(indices), materialIds: new Uint16Array(materialIds), attributes, stride, weights };
}

// Returns { parts } to send to the worker and apply(results), which gives the edited copy.
export function editModel(root) {
  const copy = clone(root), sources = [];
  // Clips can address nodes by uuid, which clone() renews.
  root.traverse(node => sources.push(node)); let at = 0; copy.traverse(node => { node.uuid = sources[at++].uuid; });
  const entries = snapshot(copy, { withAttributes: true, maxTriangles: GEOMETRY_LIMIT, limitMessage });
  if (visibleMeshes(copy).some(({ node }) => node.isInstancedMesh)) throw new Error('This model repeats a mesh by instancing, which cannot be edited here');
  return {
    parts: entries.map(withAttributes),
    apply(results) {
      entries.forEach((entry, i) => rebuild(entry, results[i]));
      return copy;
    }
  };
}

// Clips without the tracks whose node an edit removed. A clip left with none would make an invalid GLB.
export function liveClips(root, clips = []) {
  // What PropertyBinding.findNode() accepts, collected once: it searches the whole model for every track.
  const known = new Set([undefined, '', '.']); root.traverse(({ name, uuid }) => known.add(name).add(uuid)); root.skeleton?.bones.forEach(({ name }) => known.add(name));
  return clips.flatMap(clip => {
    const tracks = clip.tracks.filter(({ name }) => known.has(THREE.PropertyBinding.parseTrackName(name).nodeName));
    return tracks.length === clip.tracks.length ? clip : tracks.length ? new THREE.AnimationClip(clip.name, clip.duration, tracks, clip.blendMode) : [];
  });
}

function rebuild({ node, sourceIndex, hidden }, { indices, materialIds, turned }) {
  if (!indices.length && !hidden.length && !node.children.length) { node.removeFromParent(); return; }
  // snapshot() turns the faces of mirrored nodes; turn them back.
  const order = node.matrixWorld.determinant() < 0 ? [0, 2, 1] : [0, 1, 2], faces = Array.from(materialIds, (material, t) => ({ material, corners: order.map(k => sourceIndex[indices[t * 3 + k]]), turned: turned?.[t] })).concat(hidden);
  const multi = Array.isArray(node.material); if (multi) faces.sort((a, b) => a.material - b.material);
  const source = node.geometry, geometry = new THREE.BufferGeometry(), { position, normal } = source.attributes, remap = new Map(), kept = [], reversed = [], index = new Uint32Array(faces.length * 3); let write = 0;
  const [a, b, c, n] = [0, 1, 2, 3].map(() => new THREE.Vector3());
  for (const { corners, turned } of faces) {
    if (turned && normal) { a.fromBufferAttribute(position, corners[0]); b.fromBufferAttribute(position, corners[1]).sub(a); c.fromBufferAttribute(position, corners[2]).sub(a); b.cross(c); }
    for (const v of corners) {
      // A turned face needs its normals reversed too, unless they pointed the right way already.
      const back = Boolean(turned && normal && n.fromBufferAttribute(normal, v).dot(b) < 0), key = v * 2 + back; let id = remap.get(key);
      if (id === undefined) { id = kept.length; remap.set(key, id); kept.push(v); reversed.push(back); }
      index[write++] = id;
    }
  }
  if (multi) for (let start = 0, i = 1; i <= faces.length; i++) if (i === faces.length || faces[i].material !== faces[start].material) { geometry.addGroup(start * 3, (i - start) * 3, faces[start].material); start = i; }
  const pick = attribute => {
    const { array, stride = attribute.itemSize } = attribute.isInterleavedBufferAttribute ? attribute.data : attribute, offset = attribute.offset ?? 0, size = attribute.itemSize, out = new array.constructor(kept.length * size);
    kept.forEach((v, i) => { for (let c = 0; c < size; c++) out[i * size + c] = array[v * stride + offset + c]; });
    return new THREE.BufferAttribute(out, size, attribute.normalized);
  };
  for (const [name, attribute] of Object.entries(source.attributes)) geometry.setAttribute(name, pick(attribute));
  for (const [name, list] of Object.entries(source.morphAttributes)) geometry.morphAttributes[name] = list.map(pick);
  // Read and written as numbers, because the lowest stored integer has no opposite.
  for (const target of normal ? [geometry.attributes.normal, ...geometry.morphAttributes.normal ?? []] : []) reversed.forEach((back, i) => { if (back) for (let c = 0; c < 3; c++) target.setComponent(i, c, -target.getComponent(i, c)); });
  geometry.morphTargetsRelative = source.morphTargetsRelative; geometry.setIndex(new THREE.BufferAttribute(index, 1));
  if (isFaceted(source)) { node.geometry = geometry.toNonIndexed(); node.geometry.computeVertexNormals(); } else node.geometry = geometry;
  node.geometry.name = source.name; node.geometry.userData = source.userData;
}
