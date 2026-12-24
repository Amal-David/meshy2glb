// Applies new triangles from the mesh worker to a copy of a Three.js model. Faces only
// ever point at vertices the model already had, so every attribute carries over.
import * as THREE from 'three';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { snapshot, visibleMeshes } from './snapshot.js';
import { GEOMETRY_LIMIT } from './export.js';

const limitMessage = `more than ${GEOMETRY_LIMIT.toLocaleString('en-US')} triangles`;
// World-space { positions, indices } for the checks, which change nothing.
export const meshParts = root => snapshot(root, { maxTriangles: GEOMETRY_LIMIT, limitMessage }).map(({ positions, indices }) => ({ positions: new Float64Array(positions), indices: new Uint32Array(indices) }));

const allAttributes = geometry => [...Object.entries(geometry.attributes), ...Object.values(geometry.morphAttributes).flat().map(attribute => ['morph', attribute])];
// How far a change in an attribute counts against a change in shape.
const WEIGHTS = [[/^normal$/, 0.5], [/^(uv\d*|color)$/, 1], [/./, 0]];
// Loaders give unindexed triangles flat or repeated normals. Those would make every edge
// a seam, so they are left out here and computed again afterwards.
const ownNormals = geometry => geometry.index !== null;

function withAttributes({ positions, indices, materialIds, sourceIndex, geometry }) {
  const used = allAttributes(geometry).filter(([name]) => name !== 'position' && (name !== 'normal' || ownNormals(geometry)));
  const weights = used.flatMap(([name, attribute]) => new Array(attribute.itemSize).fill(WEIGHTS.find(([pattern]) => pattern.test(name))[1])), stride = weights.length, attributes = new Float32Array(sourceIndex.length * stride);
  let offset = 0; for (const [, attribute] of used) { for (let c = 0; c < attribute.itemSize; c++) for (let v = 0; v < sourceIndex.length; v++) attributes[v * stride + offset + c] = attribute.getComponent(sourceIndex[v], c); offset += attribute.itemSize; }
  return { positions: new Float64Array(positions), indices: new Uint32Array(indices), materialIds: new Uint16Array(materialIds), attributes, stride, weights };
}

// Returns { parts } to send to the worker and apply(results), which gives the edited copy.
export function editModel(root) {
  const copy = clone(root), sources = [], nodes = new Map();
  // Clips can address nodes by uuid, which clone() renews.
  root.traverse(node => sources.push(node)); let at = 0; copy.traverse(node => { node.uuid = sources[at++].uuid; });
  const entries = snapshot(copy, { withAttributes: true, maxTriangles: GEOMETRY_LIMIT, limitMessage });
  for (const { node, id } of visibleMeshes(copy)) { if (node.isInstancedMesh) throw new Error('This model repeats a mesh by instancing, which cannot be edited here'); nodes.set(`${id}:0`, node); }
  return {
    parts: entries.map(withAttributes),
    apply(results) {
      entries.forEach((entry, i) => rebuild(nodes.get(entry.id), entry, results[i]));
      return copy;
    }
  };
}

function rebuild(node, { sourceIndex }, { indices, materialIds }) {
  if (!indices.length && !node.children.length) { node.removeFromParent(); return; }
  const source = node.geometry, geometry = new THREE.BufferGeometry(), remap = new Map(), kept = [], order = Array.from(materialIds, (_, t) => t);
  if (Array.isArray(node.material)) order.sort((a, b) => materialIds[a] - materialIds[b]);
  // snapshot() turns the faces of mirrored nodes; turn them back.
  const corners = node.matrixWorld.determinant() < 0 ? [0, 2, 1] : [0, 1, 2], index = new Uint32Array(indices.length); let write = 0;
  for (const t of order) for (const corner of corners) { const v = sourceIndex[indices[t * 3 + corner]]; let id = remap.get(v); if (id === undefined) { id = kept.length; remap.set(v, id); kept.push(v); } index[write++] = id; }
  if (Array.isArray(node.material)) for (let start = 0, i = 1; i <= order.length; i++) if (i === order.length || materialIds[order[i]] !== materialIds[order[start]]) { geometry.addGroup(start * 3, (i - start) * 3, materialIds[order[start]]); start = i; }
  const pick = attribute => {
    const { array, stride = attribute.itemSize } = attribute.isInterleavedBufferAttribute ? attribute.data : attribute, offset = attribute.offset ?? 0, size = attribute.itemSize, out = new array.constructor(kept.length * size);
    kept.forEach((v, i) => { for (let c = 0; c < size; c++) out[i * size + c] = array[v * stride + offset + c]; });
    return new THREE.BufferAttribute(out, size, attribute.normalized);
  };
  for (const [name, attribute] of Object.entries(source.attributes)) geometry.setAttribute(name, pick(attribute));
  for (const [name, list] of Object.entries(source.morphAttributes)) geometry.morphAttributes[name] = list.map(pick);
  geometry.morphTargetsRelative = source.morphTargetsRelative; geometry.name = source.name; geometry.userData = source.userData;
  geometry.setIndex(new THREE.BufferAttribute(index, 1));
  if (!ownNormals(source) && source.attributes.normal) geometry.computeVertexNormals();
  node.geometry = geometry;
}
